// {§contract-representations} {§acp-action-binding} {§client-family-commands} {§client-schedule-command}
// Runtime-neutral schedule wire types, quote-preserving slash-argument tokenizer,
// schedule command parser, Problem extractor, and row/inspect/receipt formatters.

import {
    Problems,
    isRecord,
    type ProblemDetails,
    type ScheduleRunResult,
    type ScheduleStatus,
    type ScheduledStepReceipt,
    type ScheduledToolCall,
} from "@plurnk/plurnk-contracts";
import { formatListPageFooter, parseFamilyDiscoverArgs, parseFamilyListArgs } from "./CollectionCommand.ts";

export type { ScheduleRunResult, ScheduleStatus, ScheduledStepReceipt, ScheduledToolCall };

export const SCHEDULE_USAGE = `usage: /schedule [list|show|inspect|discover|add|replace|run|review|done|fail|reopen|enable|disable|opt-in|remove] [options]

subcommands:
  list [query] [--state <s>] [--posture opt-in] [--status <open|review|done|fail>] [--exhausted|--no-exhausted] [--origin <o>] [--offset <n>] [--limit <n>]
                                           List or filter workspace schedules, obligations, and macros (default).
  show <alias> | inspect <alias>           Inspect one schedule, obligation, or macro definition in full.
  discover [<rule>] [--cursor <c>] [--limit <n>]
                                           Show workspace clock or preview occurrences of <rule>.
  add <alias> <session> <rule> <prompt...> Add a prompt schedule (cron, RRULE, VALUE=DATE, +duration, ISO, manual, or once).
  add <alias> [--manual|--once|--rule <r>] [--ephemeral|--no-ephemeral] [--opt-in|--active|--posture <active|opt-in>] [--on <uri|json>] --target <session> [--persona <p>] [--catchup|--no-catchup] --prompt <text>
  add <alias> [--manual|--once|--rule <r>] [--ephemeral|--no-ephemeral] [--opt-in|--active|--posture <active|opt-in>] [--on <uri|json>] --step <server>.<tool> ['<json>'] [--aside <label>] [--step ...]
  add <alias> [--manual|--once|--rule <r>] [--ephemeral|--no-ephemeral] [--opt-in|--active|--posture <active|opt-in>] [--on <uri|json>] --run '<json-steps>'
  add <alias> [--manual|--once|--rule <r>] [--ephemeral|--no-ephemeral] [--opt-in|--active|--posture <active|opt-in>] --title <text> [--description <text>] [--owner <uri>] [--assignee <uri>] [--sticky|--no-sticky] [--on <uri|json>]
  replace ...                              Replace an existing schedule, obligation, or macro using any add form.
  run <alias>                              Execute a schedule or macro now and display step receipts.
  review <alias> | done <alias> | fail <alias> | reopen <alias>
                                           Transition an obligation's status (review, done, fail, or open).
  enable <alias> | disable [--opt-in|--posture <disabled|opt-in>] <alias> | opt-in <alias>
                                           Enable, disable, or mark a schedule opt-in.
  remove <alias>                           Remove a workspace schedule.
`;

export const SCHEDULE_ADD_FLAGS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "--manual", description: "Reusable on-demand trigger (default)" },
    { value: "--once", description: "Single-shot unscheduled obligation" },
    { value: "--rule", description: "Cron, RRULE, VALUE=DATE, +duration, or ISO timestamp" },
    { value: "--on", description: "Event trigger URI or JSON transition hook map" },
    { value: "--title", description: "Declarative RFC 8984 obligation title" },
    { value: "--description", description: "Declarative obligation description" },
    { value: "--owner", description: "Obligation owner URI (acp://<id> or session://<name>)" },
    { value: "--assignee", description: "Obligation assignee URI (acp://<id> or session://<name>)" },
    { value: "--sticky", description: "Carry open obligations forward across occurrences" },
    { value: "--no-sticky", description: "Do not carry open obligations across occurrences" },
    { value: "--ephemeral", description: "Auto-remove once permanently exhausted and settled done" },
    { value: "--no-ephemeral", description: "Retain definition after exhaustion (default)" },
    { value: "--step", description: "Add macro step: <server>.<tool> ['<json>']" },
    { value: "--run", description: "JSON array of macro tool-call steps" },
    { value: "--aside", description: "Short label for the preceding --step" },
    { value: "--target", description: "Target session://<name>" },
    { value: "--prompt", description: "Prompt text delivered to target session" },
    { value: "--persona", description: "Optional persona for auto-created session" },
    { value: "--catchup", description: "Fire missed window once on daemon wake" },
    { value: "--no-catchup", description: "Skip missed occurrences after downtime" },
    { value: "--opt-in", description: "Define in opt-in posture without arming automatically" },
    { value: "--active", description: "Define in active posture" },
    { value: "--posture", description: "Definition posture (active or opt-in)" },
]);

class FamilyCommandUsageError extends Error {
    readonly problem: ProblemDetails;

    constructor(title: string, detail: string, recovery?: string) {
        super(detail);
        this.name = "FamilyCommandUsageError";
        this.problem = Problems.create(
            "client",
            "usage",
            400,
            detail,
            recovery !== undefined ? { recovery } : {},
            { title },
        );
    }
}

const usageError = (title: string, detail: string, recovery?: string): Error =>
    new FamilyCommandUsageError(title, detail, recovery);

/**
 * {§acp-action-binding} Shell-style tokenizer for interactive slash-command arguments so quoted rules
 * (`"0 9 * * 1-5"`) and JSON step payloads (`'{"text":"echo hi"}'`) stay intact.
 */
export const tokenizeSlashArgs = (raw: string): string[] => {
    const tokens: string[] = [];
    let current = "";
    let inToken = false;
    let quote: "'" | '"' | null = null;

    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quote !== null) {
            if (quote === '"' && ch === "\\" && i + 1 < raw.length) {
                const next = raw[i + 1];
                if (next === '"' || next === "\\" || next === "$" || next === "`") {
                    current += next;
                    i += 1;
                    continue;
                }
            }
            if (ch === quote) {
                quote = null;
                continue;
            }
            current += ch;
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            inToken = true;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length && /\s/u.test(raw[i + 1])) {
            current += raw[i + 1];
            inToken = true;
            i += 1;
            continue;
        }
        if (/\s/u.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = "";
                inToken = false;
            }
            continue;
        }
        current += ch;
        inToken = true;
    }

    if (quote !== null) {
        throw usageError(
            "Unterminated quote",
            `Unclosed ${quote === "'" ? "single" : "double"} quote in command arguments.`,
        );
    }
    if (inToken) {
        tokens.push(current);
    }
    return tokens;
};

const normalizeActorOrSessionUri = (raw: string): string => {
    const trimmed = raw.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) return trimmed;
    return `acp://${trimmed}`;
};

const parseOnValue = (values: readonly string[]): unknown => {
    if (values.length === 1) {
        const single = values[0].trim();
        if (single.startsWith("{") || single.startsWith("[")) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(single);
            } catch (err) {
                throw usageError(
                    "Invalid --on JSON",
                    `--on JSON could not be parsed: ${err instanceof Error ? err.message : String(err)}`,
                );
            }
            return parsed;
        }
        return single;
    }
    return values.map((v) => v.trim()).filter((v) => v.length > 0);
};

const validateToolCall = (raw: unknown, index: number): ScheduledToolCall => {
    if (!isRecord(raw)) {
        throw usageError(
            "Invalid macro step",
            `Step #${String(index)} must be a JSON object with 'server' and 'tool'.`,
            `--run '[{"server":"plurnk","tool":"sh","arguments":{"text":"echo hi"}}]'`,
        );
    }
    const server = typeof raw.server === "string" ? raw.server.trim() : "";
    const tool = typeof raw.tool === "string" ? raw.tool.trim() : "";
    if (server.length === 0 || tool.length === 0) {
        throw usageError(
            "Invalid macro step",
            `Step #${String(index)} requires non-empty 'server' and 'tool' strings.`,
            `--run '[{"server":"plurnk","tool":"sh","arguments":{"text":"echo hi"}}]'`,
        );
    }
    let stepArgs: Record<string, unknown> | undefined;
    if (raw.arguments !== undefined) {
        if (!isRecord(raw.arguments)) {
            throw usageError(
                "Invalid step arguments",
                `Step #${String(index)} (${server}.${tool}) 'arguments' must be a JSON object.`,
            );
        }
        stepArgs = raw.arguments;
    }
    let aside: string | undefined;
    if (raw.aside !== undefined) {
        if (typeof raw.aside !== "string" || raw.aside.trim().length === 0) {
            throw usageError(
                "Invalid step aside",
                `Step #${String(index)} (${server}.${tool}) 'aside' must be a non-empty string.`,
            );
        }
        aside = raw.aside.trim();
    }
    return {
        server,
        tool,
        ...(stepArgs !== undefined && Object.keys(stepArgs).length > 0 ? { arguments: stepArgs } : {}),
        ...(aside !== undefined ? { aside } : {}),
    };
};

const parseRunJson = (raw: string): readonly ScheduledToolCall[] => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        throw usageError(
            "Invalid --run JSON",
            `--run requires a JSON array of { server, tool, arguments?, aside? } steps: ${err instanceof Error ? err.message : String(err)}`,
            `--run '[{"server":"plurnk","tool":"sh","arguments":{"text":"echo hi"}}]'`,
        );
    }
    const list = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : null;
    if (list === null || list.length === 0) {
        throw usageError(
            "Invalid --run steps",
            "--run must be a non-empty JSON array of { server, tool, arguments?, aside? } objects.",
            `--run '[{"server":"plurnk","tool":"sh","arguments":{"text":"echo hi"}}]'`,
        );
    }
    return list.map((item, idx) => validateToolCall(item, idx));
};

const parseStepSpec = (spec: string): { readonly server: string; readonly tool: string } => {
    const dot = spec.indexOf(".");
    if (dot <= 0 || dot === spec.length - 1) {
        throw usageError(
            "Invalid --step target",
            `--step expects <server>.<tool> (got ${JSON.stringify(spec)}).`,
            `--step plurnk.sh '{"text":"echo hi"}'`,
        );
    }
    const server = spec.slice(0, dot).trim();
    const tool = spec.slice(dot + 1).trim();
    if (server.length === 0 || tool.length === 0) {
        throw usageError(
            "Invalid --step target",
            `--step expects non-empty <server>.<tool> (got ${JSON.stringify(spec)}).`,
            `--step plurnk.sh '{"text":"echo hi"}'`,
        );
    }
    return { server, tool };
};

const requireFlagValue = (flag: string, value: string | undefined): string => {
    if (value === undefined) {
        throw usageError("Missing option value", `${flag} requires a value.`);
    }
    return value;
};

export const SCHEDULE_LIST_STATUSES = Object.freeze(["open", "review", "done", "fail"] as const);

export const SCHEDULE_LIST_EXTRA_FLAGS: readonly { readonly value: string; readonly description: string }[] = Object.freeze([
    { value: "--status", description: "Filter by obligation status (open, review, done, fail)" },
    { value: "--exhausted", description: "Only show exhausted schedules and obligations" },
    { value: "--no-exhausted", description: "Exclude exhausted schedules and obligations" },
]);

const parseScheduleListArgs = (rest: readonly string[]): Record<string, unknown> => {
    let statusFlag: string | undefined;
    let exhaustedFlag: boolean | undefined;
    const forwarded: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
        const tok = rest[i] ?? "";
        if (tok === "--status") {
            statusFlag = requireFlagValue("--status", rest[i + 1]);
            i += 1;
        } else if (tok.startsWith("--status=")) {
            statusFlag = tok.slice("--status=".length);
        } else if (tok === "--exhausted") {
            exhaustedFlag = true;
        } else if (tok === "--no-exhausted") {
            exhaustedFlag = false;
        } else {
            forwarded.push(tok);
        }
    }
    if (statusFlag !== undefined && !(SCHEDULE_LIST_STATUSES as readonly string[]).includes(statusFlag)) {
        throw usageError("Invalid --status", `--status must be one of: ${SCHEDULE_LIST_STATUSES.join(", ")}.`);
    }
    return {
        ...parseFamilyListArgs(forwarded),
        ...(statusFlag !== undefined ? { status: statusFlag } : {}),
        ...(exhaustedFlag !== undefined ? { exhausted: exhaustedFlag } : {}),
    };
};

export interface ParsedScheduleFamilyCommand {
    readonly scopePrefix: "workspace";
    readonly sub: string;
    readonly rest: readonly string[];
    readonly actionName: string;
    readonly params: Record<string, unknown>;
}

/**
 * {§acp-action-binding} Canonical `schedule` subcommand parser shared by `parseFamilyCommand`, ACP, CLI, and Web.
 */
export const parseScheduleFamilyArgs = (
    rawSub: string,
    rest: readonly string[],
): ParsedScheduleFamilyCommand => {
    const scopePrefix = "workspace" as const;
    const sub = rawSub.toLowerCase();

    if (sub === "list") {
        return {
            scopePrefix,
            sub: "list",
            rest,
            actionName: `${scopePrefix}.schedule.list`,
            params: parseScheduleListArgs(rest),
        };
    }

    if (sub === "show" || sub === "inspect") {
        const alias = (rest[0] ?? "").trim();
        if (alias.length === 0) {
            throw usageError("Missing schedule alias", `usage: /schedule ${sub} <alias>`);
        }
        return {
            scopePrefix,
            sub: "inspect",
            rest: [alias, ...rest.slice(1)],
            actionName: `${scopePrefix}.schedule.list`,
            params: {},
        };
    }

    if (sub === "discover") {
        return {
            scopePrefix,
            sub: "discover",
            rest,
            actionName: `${scopePrefix}.schedule.discover`,
            params: parseFamilyDiscoverArgs("schedule", rest),
        };
    }

    if (sub === "enable" || sub === "disable" || sub === "opt-in" || sub === "remove") {
        let disablePosture: "disabled" | "opt-in" | undefined = sub === "opt-in" ? "opt-in" : undefined;
        const pos: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--opt-in" && sub === "disable") {
                if (disablePosture === "disabled") {
                    throw usageError("Conflicting posture flags", "Cannot combine --opt-in and --posture disabled.");
                }
                disablePosture = "opt-in";
            } else if ((tok === "--posture" || tok.startsWith("--posture=")) && sub === "disable") {
                const rawVal = tok === "--posture" ? requireFlagValue("--posture", rest[++i]) : tok.slice("--posture=".length);
                const norm = rawVal.trim().toLowerCase();
                if (norm !== "disabled" && norm !== "opt-in") {
                    throw usageError("Invalid --posture", `Invalid --posture '${rawVal}' on disable; expected 'disabled' or 'opt-in'.`);
                }
                if (disablePosture !== undefined && disablePosture !== norm) {
                    throw usageError("Conflicting posture flags", "Cannot combine --opt-in and --posture disabled.");
                }
                disablePosture = norm;
            } else {
                pos.push(tok);
            }
        }
        const alias = (pos[0] ?? "").trim();
        if (alias.length === 0) {
            throw usageError("Missing schedule alias", `usage: /schedule ${sub} <alias>`);
        }
        const effectiveVerb = sub === "opt-in" ? "disable" : sub;
        return {
            scopePrefix,
            sub: effectiveVerb,
            rest,
            actionName: `${scopePrefix}.schedule.${effectiveVerb}`,
            params: disablePosture !== undefined ? { alias, posture: disablePosture } : { alias },
        };
    }

    if (sub === "run") {
        const alias = (rest[0] ?? "").trim();
        if (alias.length === 0) {
            throw usageError("Missing schedule alias", "usage: /schedule run <alias>");
        }
        return {
            scopePrefix: "workspace",
            sub: "run",
            rest,
            actionName: "workspace.schedule.run",
            params: { alias },
        };
    }

    if (sub === "done" || sub === "review" || sub === "submit" || sub === "fail" || sub === "reopen" || sub === "open") {
        const alias = (rest[0] ?? "").trim();
        if (alias.length === 0) {
            throw usageError("Missing schedule alias", `usage: /schedule ${sub} <alias>`);
        }
        const nextStatus: ScheduleStatus =
            sub === "done"
                ? "done"
                : sub === "review" || sub === "submit"
                  ? "review"
                  : sub === "fail"
                    ? "fail"
                    : "open";
        return {
            scopePrefix: "workspace",
            sub: "status",
            rest,
            actionName: "workspace.schedule.status",
            params: { alias, status: nextStatus },
        };
    }

    if (sub === "add" || sub === "replace") {
        const normalizeTarget = (raw: string): string =>
            raw.startsWith("session://") ? raw : `session://${raw}`;
        let timingKind: "manual" | "once" | "rule" | undefined;
        let ruleFlag: string | undefined;
        let runFlag: string | undefined;
        let targetFlag: string | undefined;
        let promptFlag: string | undefined;
        let personaFlag: string | undefined;
        let catchupFlag: boolean | undefined;
        let titleFlag: string | undefined;
        let descriptionFlag: string | undefined;
        let ownerFlag: string | undefined;
        let assigneeFlag: string | undefined;
        let stickyFlag: boolean | undefined;
        let ephemeralFlag: boolean | undefined;
        let postureFlag: "active" | "opt-in" | undefined;
        const onValues: string[] = [];
        const steps: Array<{ server: string; tool: string; arguments?: Record<string, unknown>; aside?: string }> = [];
        const posArgs: string[] = [];

        const setTiming = (kind: "manual" | "once" | "rule", value: string): void => {
            if (timingKind !== undefined) {
                throw usageError("Conflicting timing flags", "Specify at most one of --manual, --once, or --rule.");
            }
            timingKind = kind;
            ruleFlag = value;
        };

        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i];
            if (tok === "--manual") {
                setTiming("manual", "manual");
            } else if (tok === "--once") {
                setTiming("once", "once");
            } else if (tok === "--rule") {
                setTiming("rule", requireFlagValue("--rule", rest[i + 1]));
                i += 1;
            } else if (tok.startsWith("--rule=")) {
                setTiming("rule", tok.slice("--rule=".length));
            } else if (tok === "--run") {
                runFlag = requireFlagValue("--run", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--run=")) {
                runFlag = tok.slice("--run=".length);
            } else if (tok === "--step" || tok.startsWith("--step=")) {
                const rawSpec = tok === "--step"
                    ? requireFlagValue("--step", rest[i + 1])
                    : tok.slice("--step=".length);
                if (tok === "--step") i += 1;
                const { server, tool } = parseStepSpec(rawSpec);
                const next = rest[i + 1];
                let stepArgs: Record<string, unknown> | undefined;
                if (next !== undefined && !next.startsWith("--") && next.trim().startsWith("{")) {
                    let parsedArgs: unknown;
                    try {
                        parsedArgs = JSON.parse(next);
                    } catch (err) {
                        throw usageError(
                            "Invalid --step arguments JSON",
                            `Step ${server}.${tool} arguments must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
                        );
                    }
                    if (!isRecord(parsedArgs)) {
                        throw usageError(
                            "Invalid --step arguments JSON",
                            `Step ${server}.${tool} arguments must be a JSON object.`,
                        );
                    }
                    stepArgs = parsedArgs;
                    i += 1;
                }
                steps.push({
                    server,
                    tool,
                    ...(stepArgs !== undefined && Object.keys(stepArgs).length > 0 ? { arguments: stepArgs } : {}),
                });
            } else if (tok === "--aside" || tok.startsWith("--aside=")) {
                const asideVal = tok === "--aside"
                    ? requireFlagValue("--aside", rest[i + 1])
                    : tok.slice("--aside=".length);
                if (tok === "--aside") i += 1;
                const lastStep = steps.at(-1);
                if (lastStep === undefined) {
                    throw usageError("Unexpected --aside", "--aside must follow a --step <server>.<tool> flag.");
                }
                lastStep.aside = asideVal;
            } else if (tok === "--target") {
                targetFlag = requireFlagValue("--target", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--target=")) {
                targetFlag = tok.slice("--target=".length);
            } else if (tok === "--prompt") {
                promptFlag = requireFlagValue("--prompt", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--prompt=")) {
                promptFlag = tok.slice("--prompt=".length);
            } else if (tok === "--persona") {
                personaFlag = requireFlagValue("--persona", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--persona=")) {
                personaFlag = tok.slice("--persona=".length);
            } else if (tok === "--catchup") {
                catchupFlag = true;
            } else if (tok === "--no-catchup") {
                catchupFlag = false;
            } else if (tok === "--title") {
                titleFlag = requireFlagValue("--title", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--title=")) {
                titleFlag = tok.slice("--title=".length);
            } else if (tok === "--description") {
                descriptionFlag = requireFlagValue("--description", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--description=")) {
                descriptionFlag = tok.slice("--description=".length);
            } else if (tok === "--owner") {
                ownerFlag = requireFlagValue("--owner", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--owner=")) {
                ownerFlag = tok.slice("--owner=".length);
            } else if (tok === "--assignee") {
                assigneeFlag = requireFlagValue("--assignee", rest[i + 1]);
                i += 1;
            } else if (tok.startsWith("--assignee=")) {
                assigneeFlag = tok.slice("--assignee=".length);
            } else if (tok === "--sticky") {
                stickyFlag = true;
            } else if (tok === "--no-sticky") {
                stickyFlag = false;
            } else if (tok === "--ephemeral") {
                ephemeralFlag = true;
            } else if (tok === "--no-ephemeral") {
                ephemeralFlag = false;
            } else if (tok === "--opt-in" || tok === "--active") {
                const nextPosture = tok === "--opt-in" ? "opt-in" : "active";
                if (postureFlag !== undefined && postureFlag !== nextPosture) {
                    throw usageError("Conflicting posture flags", "Cannot combine --opt-in and --active (conflicting posture flags).");
                }
                postureFlag = nextPosture;
            } else if (tok === "--posture" || tok.startsWith("--posture=")) {
                const rawVal = tok === "--posture" ? requireFlagValue("--posture", rest[i + 1]) : tok.slice("--posture=".length);
                if (tok === "--posture") i += 1;
                const norm = rawVal.trim().toLowerCase();
                if (norm !== "active" && norm !== "opt-in") {
                    throw usageError("Invalid --posture", `Invalid --posture '${rawVal}'; expected 'active' or 'opt-in'.`);
                }
                if (postureFlag !== undefined && postureFlag !== norm) {
                    throw usageError("Conflicting posture flags", "Cannot combine --opt-in and --active (conflicting posture flags).");
                }
                postureFlag = norm;
            } else if (tok === "--on") {
                onValues.push(requireFlagValue("--on", rest[i + 1]));
                i += 1;
            } else if (tok.startsWith("--on=")) {
                onValues.push(tok.slice("--on=".length));
            } else {
                posArgs.push(tok);
            }
        }

        const alias = (posArgs[0] ?? "").trim();
        if (alias.length === 0) {
            throw usageError(
                "Missing schedule alias",
                `usage: /schedule ${sub} <alias> [--manual|--once|--rule <rule>] (--target <session> --prompt <text> | --step <server>.<tool> ['<json>'])`,
            );
        }

        if (runFlag !== undefined && steps.length > 0) {
            throw usageError(
                "Conflicting macro flags",
                "Use either --run '<json-steps>' or repeatable --step flags, not both.",
            );
        }

        const declarativeExtras: Record<string, unknown> = {
            ...(titleFlag !== undefined && titleFlag.trim().length > 0 ? { title: titleFlag.trim() } : {}),
            ...(descriptionFlag !== undefined && descriptionFlag.trim().length > 0 ? { description: descriptionFlag.trim() } : {}),
            ...(ownerFlag !== undefined && ownerFlag.trim().length > 0 ? { owner: normalizeActorOrSessionUri(ownerFlag) } : {}),
            ...(assigneeFlag !== undefined && assigneeFlag.trim().length > 0 ? { assignee: normalizeActorOrSessionUri(assigneeFlag) } : {}),
            ...(stickyFlag !== undefined ? { sticky: stickyFlag } : {}),
            ...(ephemeralFlag !== undefined ? { ephemeral: ephemeralFlag } : {}),
            ...(postureFlag !== undefined ? { posture: postureFlag } : {}),
            ...(onValues.length > 0 ? { on: parseOnValue(onValues) } : {}),
        };

        const isMacro = runFlag !== undefined || steps.length > 0;
        if (isMacro) {
            if (promptFlag !== undefined || personaFlag !== undefined) {
                throw usageError(
                    "Conflicting schedule kind",
                    "Scripted macros (--run / --step) cannot be combined with --prompt or --persona.",
                );
            }
            const runSteps = runFlag !== undefined ? parseRunJson(runFlag) : steps;
            const rawRule = ruleFlag ?? posArgs[1];
            return {
                scopePrefix,
                sub,
                rest,
                actionName: `${scopePrefix}.schedule.${sub}`,
                params: {
                    alias,
                    ...(rawRule !== undefined && rawRule.length > 0 ? { rule: rawRule } : {}),
                    run: runSteps,
                    ...(targetFlag !== undefined && targetFlag.length > 0
                        ? { target: normalizeTarget(targetFlag) }
                        : {}),
                    ...(catchupFlag !== undefined ? { catchup: catchupFlag } : {}),
                    ...declarativeExtras,
                },
            };
        }

        const isDeclarativeField = (k: string): boolean => k !== "on" && k !== "ephemeral" && k !== "posture";
        const hasDeclarativeTask =
            Object.keys(declarativeExtras).some(isDeclarativeField)
            && targetFlag === undefined
            && promptFlag === undefined
            && posArgs.length <= 2;

        if (hasDeclarativeTask) {
            const rawRule = ruleFlag ?? posArgs[1];
            return {
                scopePrefix,
                sub,
                rest,
                actionName: `${scopePrefix}.schedule.${sub}`,
                params: {
                    alias,
                    ...(rawRule !== undefined && rawRule.trim().length > 0 ? { rule: rawRule.trim() } : {}),
                    ...(catchupFlag !== undefined ? { catchup: catchupFlag } : {}),
                    ...declarativeExtras,
                },
            };
        }

        let sessionArg = targetFlag;
        let rawRule = ruleFlag;
        let promptText = promptFlag;
        let cursor = 1;
        if (sessionArg === undefined && cursor < posArgs.length) {
            sessionArg = posArgs[cursor];
            cursor += 1;
        }
        if (rawRule === undefined && cursor < posArgs.length) {
            rawRule = posArgs[cursor];
            cursor += 1;
        }
        if (promptText === undefined && cursor < posArgs.length) {
            promptText = posArgs.slice(cursor).join(" ");
        }

        if (!sessionArg || sessionArg.trim().length === 0 || !promptText || promptText.trim().length === 0) {
            throw usageError(
                "Incomplete schedule definition",
                `usage: /schedule ${sub} <alias> <session> <rule> <prompt...> (or --target <session> --prompt <text>, --step <server>.<tool>, or --title <text>)`,
            );
        }

        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.schedule.${sub}`,
            params: {
                alias,
                ...(rawRule !== undefined && rawRule.trim().length > 0 ? { rule: rawRule.trim() } : {}),
                target: normalizeTarget(sessionArg.trim()),
                prompt: promptText.trim(),
                ...(personaFlag !== undefined && personaFlag.length > 0 ? { persona: personaFlag } : {}),
                ...(catchupFlag !== undefined ? { catchup: catchupFlag } : {}),
                ...declarativeExtras,
            },
        };
    }

    throw usageError(
        "Unknown schedule subcommand",
        `Unknown schedule subcommand '${sub}'. Use list, show, inspect, discover, add, replace, run, review, done, fail, reopen, enable, disable, or remove.`,
    );
};

const summarizeStepChain = (steps: readonly unknown[]): string => {
    const names = steps.filter(isRecord).map((step) => {
        const srv = typeof step.server === "string" ? step.server : "?";
        const tool = typeof step.tool === "string" ? step.tool : "?";
        return `${srv}.${tool}`;
    });
    if (names.length === 0) return "0 steps";
    const chain = names.length <= 3 ? names.join(" → ") : `${names.slice(0, 3).join(" → ")} +${String(names.length - 3)}`;
    return `${String(names.length)} ${names.length === 1 ? "step" : "steps"}: ${chain}`;
};

const summarizeScheduleAction = (def: Readonly<Record<string, unknown>>): string => {
    if (Array.isArray(def.run)) {
        return summarizeStepChain(def.run);
    }
    const target = typeof def.target === "string" ? def.target : "";
    const persona = typeof def.persona === "string" && def.persona.length > 0 ? ` (${def.persona})` : "";
    const prompt = typeof def.prompt === "string" ? def.prompt.trim().replace(/\s+/gu, " ") : "";
    if (target.length > 0 || prompt.length > 0) {
        const clipped = prompt.length > 60 ? `${prompt.slice(0, 59)}…` : prompt;
        return [target.length > 0 ? `${target}${persona}` : "", clipped].filter((p) => p.length > 0).join(" · ");
    }
    const title = typeof def.title === "string" ? def.title.trim().replace(/\s+/gu, " ") : "";
    const assignee = typeof def.assignee === "string" ? def.assignee : "";
    const owner = typeof def.owner === "string" ? def.owner : "";
    const actors = [assignee.length > 0 ? `assignee=${assignee}` : "", owner.length > 0 ? `owner=${owner}` : ""]
        .filter((p) => p.length > 0)
        .join(" ");
    const clippedTitle = title.length > 60 ? `${title.slice(0, 59)}…` : title;
    return [clippedTitle, actors].filter((p) => p.length > 0).join(" · ");
};

const compactRuleLabel = (
    def: Readonly<Record<string, unknown>>,
    detail: Readonly<Record<string, unknown>>,
): string => {
    const rule = typeof detail.rule === "string"
        ? detail.rule
        : typeof def.rule === "string"
          ? def.rule
          : "manual";
    const compactRule = rule.includes("\n")
        ? (typeof detail.text === "string" && detail.text.length > 0 ? detail.text : rule.split(/\r?\n/u).join("; "))
        : rule;
    const next = typeof detail.next === "string" && detail.next.length > 0 ? ` (next ${detail.next})` : "";
    return `${compactRule}${next}`;
};

/** {§acp-action-binding} Formats schedule definition rows for `list`, `add`, `replace`, `enable`, and `disable`. */
export const formatScheduleRows = (result: Readonly<Record<string, unknown>>): string => {
    const definitions = Array.isArray(result.definitions) ? result.definitions : [];
    const footer = formatListPageFooter(result);
    if (definitions.length === 0) {
        return footer !== null ? `schedule: none\n${footer}\n` : "schedule: none\n";
    }
    const lines: string[] = [];
    for (const rawItem of definitions) {
        if (!isRecord(rawItem)) {
            lines.push(String(rawItem));
            continue;
        }
        const alias = typeof rawItem.alias === "string" ? rawItem.alias : "";
        const state = typeof rawItem.state === "string" ? rawItem.state : "active";
        const displayState = state === "disabled" && rawItem.posture === "opt-in" ? "opt-in" : state;
        const def = isRecord(rawItem.definition) ? rawItem.definition : {};
        const detail = isRecord(rawItem.detail) ? rawItem.detail : {};
        const isMacro = Array.isArray(def.run) || detail.kind === "run";
        const isPrompt = typeof def.prompt === "string" || detail.kind === "prompt";
        const kindLabel = isMacro ? "macro" : isPrompt ? "prompt" : "task";
        const statusLabel = typeof detail.status === "string"
            ? `status=${detail.status}`
            : state === "unavailable"
              ? "status=fail"
              : "";
        const ruleSummary = compactRuleLabel(def, detail);
        const actionSummary = summarizeScheduleAction(def);
        const rawProblem = state === "unavailable" && isRecord(rawItem.problem) ? rawItem.problem : null;
        const probHead = typeof rawProblem?.detail === "string" && rawProblem.detail.trim().length > 0
            ? rawProblem.detail.trim()
            : typeof rawProblem?.title === "string"
              ? rawProblem.title.trim()
              : "";
        const probDiag = typeof rawProblem?.diagnostic === "string" ? rawProblem.diagnostic.replace(/\s+/gu, " ").trim() : "";
        const distinctDiag = probDiag.length > 0
            && probDiag.toLowerCase() !== (typeof rawProblem?.title === "string" ? rawProblem.title.trim().toLowerCase() : "")
            && !probHead.toLowerCase().includes(probDiag.toLowerCase())
            ? ` (${probDiag})`
            : "";
        const problemNote = probHead.length > 0 ? `— ${probHead}${distinctDiag}` : "";
        const prov = isRecord(rawItem.provenance) ? rawItem.provenance : {};
        const source = typeof prov.source === "string" && prov.source.length > 0 ? `source=${prov.source}` : "";
        const parts = [alias, displayState, kindLabel, statusLabel, ruleSummary, actionSummary, problemNote, source]
            .filter((p) => p.length > 0);
        lines.push(parts.join("  "));
    }
    if (footer !== null) {
        lines.push(footer);
    }
    return `${lines.join("\n")}\n`;
};

/** {§acp-action-binding} Formats a full single-alias schedule inspection view (`/schedule show|inspect <alias>`). */
export const formatScheduleInspect = (entry: Readonly<Record<string, unknown>>): string => {
    const alias = typeof entry.alias === "string" ? entry.alias : "";
    const state = typeof entry.state === "string" ? entry.state : "active";
    const displayState = state === "disabled" && entry.posture === "opt-in" ? "opt-in" : state;
    const origin = typeof entry.origin === "string" ? entry.origin : "workspace";
    const def = isRecord(entry.definition) ? entry.definition : {};
    const detail = isRecord(entry.detail) ? entry.detail : {};
    const prov = isRecord(entry.provenance) ? entry.provenance : {};
    const isMacro = Array.isArray(def.run) || detail.kind === "run";
    const isPrompt = typeof def.prompt === "string" || detail.kind === "prompt";
    const status = typeof detail.status === "string" ? detail.status : state === "unavailable" ? "fail" : "open";
    const rule = typeof detail.rule === "string" ? detail.rule : typeof def.rule === "string" ? def.rule : "manual";
    const ruleText = typeof detail.text === "string" && detail.text.length > 0 ? ` (${detail.text})` : "";

    const lines: string[] = [
        `alias:     ${alias}`,
        `kind:      ${isMacro ? "macro (run)" : isPrompt ? "prompt" : "task"}`,
        `state:     ${displayState} (status=${status}, origin=${origin})`,
        `rule:      ${rule.replace(/\r?\n/gu, " / ")}${ruleText}`,
    ];
    if (typeof def.title === "string" && def.title.length > 0) {
        lines.push(`title:     ${def.title}`);
    }
    if (typeof def.description === "string" && def.description.length > 0) {
        lines.push(`desc:      ${def.description}`);
    }
    if (typeof def.owner === "string" && def.owner.length > 0) {
        lines.push(`owner:     ${def.owner}`);
    }
    if (typeof def.assignee === "string" && def.assignee.length > 0) {
        lines.push(`assignee:  ${def.assignee}`);
    }
    if (typeof def.sticky === "boolean") {
        lines.push(`sticky:    ${String(def.sticky)}`);
    }
    if (typeof def.ephemeral === "boolean") {
        lines.push(`ephemeral: ${String(def.ephemeral)}`);
    }
    if (def.on !== undefined) {
        lines.push(`on:        ${typeof def.on === "string" ? def.on : JSON.stringify(def.on)}`);
    }
    if (typeof detail.occurrence === "string" && detail.occurrence.length > 0) {
        lines.push(`occur:     ${detail.occurrence}`);
    }
    if (typeof detail.reviewAt === "string" && detail.reviewAt.length > 0) {
        lines.push(`reviewAt:  ${detail.reviewAt}`);
    }
    if (typeof detail.next === "string" && detail.next.length > 0) {
        lines.push(`next:      ${detail.next}`);
    }
    if (typeof detail.zone === "string" && detail.zone.length > 0) {
        lines.push(`zone:      ${detail.zone}`);
    }
    if (typeof detail.catchup === "boolean" && rule !== "manual" && rule !== "once") {
        lines.push(`catchup:   ${String(detail.catchup)}`);
    }
    if (typeof detail.lastFiredAt === "string" && detail.lastFiredAt.length > 0) {
        lines.push(`lastFired: ${detail.lastFiredAt}`);
    }
    if (typeof detail.doneAt === "string" && detail.doneAt.length > 0) {
        lines.push(`doneAt:    ${detail.doneAt}`);
    }
    if (typeof detail.loopId === "number") {
        lines.push(`loopId:    ${String(detail.loopId)}`);
    }
    if (typeof prov.source === "string" && prov.source.length > 0) {
        lines.push(`source:    ${prov.source}`);
    }
    if (isRecord(entry.problem)) {
        const head = typeof entry.problem.detail === "string" && entry.problem.detail.trim().length > 0
            ? entry.problem.detail.trim()
            : typeof entry.problem.title === "string"
              ? entry.problem.title.trim()
              : "";
        if (head.length > 0) {
            lines.push(`problem:   ${head}`);
        }
        const diag = typeof entry.problem.diagnostic === "string" ? entry.problem.diagnostic.trim() : "";
        const titleLower = typeof entry.problem.title === "string" ? entry.problem.title.trim().toLowerCase() : "";
        if (diag.length > 0 && diag.toLowerCase() !== titleLower && !head.toLowerCase().includes(diag.toLowerCase())) {
            lines.push(`diagnostic: ${diag}`);
        }
        const rec = typeof entry.problem.recovery === "string" ? entry.problem.recovery.trim() : "";
        if (rec.length > 0) {
            lines.push(`recovery:  ${rec}`);
        }
    }

    if (isMacro && Array.isArray(def.run)) {
        if (typeof def.target === "string" && def.target.length > 0) {
            lines.push(`target:    ${def.target}`);
        }
        lines.push(`steps (${String(def.run.length)}):`);
        for (let i = 0; i < def.run.length; i += 1) {
            const rawStep = def.run[i];
            if (!isRecord(rawStep)) continue;
            const srv = typeof rawStep.server === "string" ? rawStep.server : "?";
            const tool = typeof rawStep.tool === "string" ? rawStep.tool : "?";
            const argsStr = isRecord(rawStep.arguments) && Object.keys(rawStep.arguments).length > 0
                ? `  ${JSON.stringify(rawStep.arguments)}`
                : "";
            const asideStr = typeof rawStep.aside === "string" && rawStep.aside.length > 0
                ? `  (${rawStep.aside})`
                : "";
            lines.push(`  #${String(i)}  ${srv}.${tool}${argsStr}${asideStr}`);
        }
    } else {
        if (typeof def.target === "string" && def.target.length > 0) {
            lines.push(`target:    ${def.target}`);
        }
        if (typeof def.persona === "string" && def.persona.length > 0) {
            lines.push(`persona:   ${def.persona}`);
        }
        if (typeof def.prompt === "string" && def.prompt.length > 0) {
            lines.push(`prompt:    ${def.prompt}`);
        }
    }
    return `${lines.join("\n")}\n`;
};

interface ParsedReceipt {
    readonly index: number;
    readonly server: string;
    readonly tool: string;
    readonly status: number;
    readonly uri?: string;
    readonly preview?: string;
    readonly problem?: Readonly<Record<string, unknown>>;
}

const parseStepReceipts = (raw: unknown): readonly ParsedReceipt[] => {
    if (!Array.isArray(raw)) return [];
    const out: ParsedReceipt[] = [];
    for (const item of raw) {
        if (!isRecord(item)) continue;
        if (typeof item.server !== "string" || typeof item.tool !== "string" || typeof item.status !== "number") continue;
        out.push({
            index: typeof item.index === "number" ? item.index : out.length,
            server: item.server,
            tool: item.tool,
            status: item.status,
            ...(typeof item.uri === "string" ? { uri: item.uri } : {}),
            ...(typeof item.preview === "string" ? { preview: item.preview } : {}),
            ...(isRecord(item.problem) ? { problem: item.problem } : {}),
        });
    }
    return out;
};

/** {§acp-action-binding} Formats compact per-step macro receipts (`results[]`) for CLI, ACP, and Web. */
export const formatScheduleStepReceipts = (rawResults: unknown): string[] => {
    const receipts = parseStepReceipts(rawResults);
    const lines: string[] = [];
    for (const step of receipts) {
        const uriPart = step.uri !== undefined && step.uri.length > 0 ? `  ${step.uri}` : "";
        const rawPreview = step.preview?.trim() ?? "";
        const previewLines = rawPreview.length > 0 ? rawPreview.split(/\r?\n/u) : [];
        const inlinePreview = previewLines.length === 1 ? `  — ${previewLines[0]}` : "";
        lines.push(`  #${String(step.index)}  ${step.server}.${step.tool}  ${String(step.status)}${uriPart}${inlinePreview}`);
        if (previewLines.length > 1) {
            for (const pLine of previewLines) {
                lines.push(`      ${pLine}`);
            }
        }
        if (step.problem !== undefined) {
            const detail = typeof step.problem.detail === "string" && step.problem.detail.trim().length > 0
                ? step.problem.detail.trim()
                : typeof step.problem.title === "string"
                  ? step.problem.title.trim()
                  : "";
            const diag = typeof step.problem.diagnostic === "string" ? step.problem.diagnostic.trim() : "";
            const titleLower = typeof step.problem.title === "string" ? step.problem.title.trim().toLowerCase() : "";
            const distinctDiag = diag.length > 0 && diag.toLowerCase() !== titleLower && !detail.toLowerCase().includes(diag.toLowerCase())
                ? ` — ${diag}`
                : "";
            if (detail.length > 0) {
                lines.push(`      ! ${detail}${distinctDiag}`);
            }
            const recovery = typeof step.problem.recovery === "string" ? step.problem.recovery.trim() : "";
            if (recovery.length > 0) {
                lines.push(`        Recovery: ${recovery}`);
            }
        }
    }
    return lines;
};

export const formatScheduleRunResult = (
    fallbackAlias: string,
    result: Readonly<Record<string, unknown>>,
): string => {
    const alias = typeof result.alias === "string" && result.alias.length > 0 ? result.alias : fallbackAlias;
    const status = typeof result.status === "string" ? result.status : "open";
    const receipts = parseStepReceipts(result.results);
    const meta: string[] = [];
    if (receipts.length > 0) {
        meta.push(`${String(receipts.length)} ${receipts.length === 1 ? "step" : "steps"}`);
    }
    if (typeof result.loopId === "number") {
        meta.push(`loop ${String(result.loopId)}`);
    }
    if (typeof result.doneAt === "string" && result.doneAt.length > 0) {
        meta.push(`done ${result.doneAt}`);
    } else if (typeof result.lastFiredAt === "string" && result.lastFiredAt.length > 0) {
        meta.push(`fired ${result.lastFiredAt}`);
    }
    const header = meta.length > 0 ? `${alias}  ${status}  (${meta.join(" · ")})` : `${alias}  ${status}`;
    const stepLines = formatScheduleStepReceipts(receipts);
    return stepLines.length > 0 ? `${header}\n${stepLines.join("\n")}` : header;
};

export const formatScheduleStatusResult = (
    fallbackAlias: string,
    result: Readonly<Record<string, unknown>>,
): string => {
    const alias = typeof result.alias === "string" && result.alias.length > 0 ? result.alias : fallbackAlias;
    const status = typeof result.status === "string" ? result.status : "open";
    const notes: string[] = [];
    if (typeof result.occurrence === "string" && result.occurrence.length > 0) {
        notes.push(result.occurrence);
    }
    if (typeof result.doneAt === "string" && result.doneAt.length > 0) {
        notes.push(`done ${result.doneAt}`);
    } else if (typeof result.reviewAt === "string" && result.reviewAt.length > 0) {
        notes.push(`review ${result.reviewAt}`);
    }
    if (typeof result.loopId === "number") {
        notes.push(`loop ${String(result.loopId)}`);
    }
    const suffix = notes.length > 0 ? `  (${notes.join(" · ")})` : "";
    return `${alias}  ${status}${suffix}`;
};

/**
 * {§client-schedule-command} Extracts a structured `ProblemDetails` from a schedule usage or RPC failure,
 * attaching surface-neutral reopen `recovery` on `409 already-done` conflicts when absent.
 */
export const extractScheduleProblem = (error: unknown, fallbackAlias?: string): ProblemDetails | null => {
    let problem = Problems.fromError(error);
    if (problem === null && isRecord(error) && isRecord(error.data)) {
        const candidate = isRecord(error.data.problem) ? error.data.problem : error.data;
        if (
            typeof candidate.type === "string"
            && typeof candidate.title === "string"
            && typeof candidate.status === "number"
            && typeof candidate.detail === "string"
        ) {
            problem = {
                ...candidate,
                type: candidate.type,
                title: candidate.title,
                status: candidate.status,
                detail: candidate.detail,
            };
        }
    }
    if (problem === null) return null;
    if (
        problem.status === 409
        && (problem.type.endsWith("/already-done") || /\balready[- ]done\b/iu.test(problem.detail))
        && (typeof problem.recovery !== "string" || problem.recovery.length === 0)
        && typeof fallbackAlias === "string"
        && fallbackAlias.trim().length > 0
    ) {
        return {
            ...problem,
            recovery: `Reopen '${fallbackAlias.trim()}' or set its rule to "manual" to run it again.`,
        };
    }
    return problem;
};
