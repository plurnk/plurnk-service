import {
    isRecord,
    type ApplicationServiceUpdateResult,
} from "@plurnk/plurnk-contracts";
import {
    formatDiscoverPageFooter,
    formatListPageFooter,
    parseFamilyDiscoverArgs,
    parseFamilyListArgs,
} from "./CollectionCommand.ts";
import {
    formatScheduleRows,
    formatScheduleRunResult,
    formatScheduleStatusResult,
    parseScheduleFamilyArgs,
} from "./ScheduleCommand.ts";

/** {§startup-admission} Formats an operator-triggered model catalog refresh result. */
export const formatServiceUpdateReport = (result: ApplicationServiceUpdateResult | Record<string, unknown>): string => {
    const cat = isRecord(result.catalog) ? result.catalog : {};
    const svc = isRecord(result.service) ? result.service : {};
    const addedModels = typeof cat.addedModels === "number" ? cat.addedModels : 0;
    const added = addedModels > 0 ? `, +${addedModels} new` : "";
    const status = typeof cat.status === "string" ? cat.status : "updated";
    const models = typeof cat.models === "number" ? cat.models : 0;
    const providers = typeof cat.providers === "number" ? cat.providers : 0;
    const catLine = `catalog: ${status} (${models} models across ${providers} providers${added})`;
    const suffix = svc.artifact === "source" ? " (source checkout)" : "";
    const pkg = typeof svc.package === "string" ? svc.package : "@plurnk/plurnk-service";
    const ver = typeof svc.version === "string" ? svc.version : "";
    const upgradeCmd = typeof svc.upgradeCommand === "string"
        ? svc.upgradeCommand
        : "npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest";
    const verLine = `version: ${pkg}@${ver}${suffix} — to update packages, stop the daemon and run: ${upgradeCmd}`;
    return `${catLine}\n${verLine}`;
};

export interface ParsedFamilyCommand {
    readonly scopePrefix: "service" | "workspace" | "session";
    readonly sub: string;
    readonly rest: readonly string[];
    readonly actionName: string;
    readonly params: Record<string, unknown>;
}

const SERVICE_SCOPED_FAMILIES: ReadonlySet<string> = new Set(["mcp", "skills", "personas", "env"]);

/** {§acp-action-binding} {§client-family-commands} Parses a family command (`mcp`, `skills`, `personas`, `members`, `env`, `schedule`) into its action kind and parameters. */
export const parseFamilyCommand = (family: string, args: readonly string[]): ParsedFamilyCommand => {
    let scopePrefix: "service" | "workspace" | "session" = family === "env" ? "session" : "workspace";
    const parseScope = (raw: string): "service" | "workspace" | "session" => {
        if (raw === "service" && SERVICE_SCOPED_FAMILIES.has(family)) return "service";
        if (raw === "workspace") return "workspace";
        return family === "env" ? "session" : "workspace";
    };
    const filteredArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--scope" && args[i + 1] !== undefined) {
            scopePrefix = parseScope(args[i + 1] ?? "");
            i += 1;
            continue;
        }
        if (tok.startsWith("--scope=")) {
            scopePrefix = parseScope(tok.slice("--scope=".length));
            continue;
        }
        if (tok.length > 0) {
            filteredArgs.push(tok);
        }
    }
    const headArg = filteredArgs[0];
    const isListOption = headArg !== undefined
        && /^--(query|state|origin|offset|limit)(?:=|$)/u.test(headArg);
    const rawSub = isListOption ? "list" : (headArg ?? "list");
    const rest = isListOption ? filteredArgs : filteredArgs.slice(1);
    if (family === "schedule") {
        return parseScheduleFamilyArgs(rawSub, rest);
    }
    const sub = family === "env" && rawSub === "set"
        ? "replace"
        : family === "env" && rawSub === "unset"
          ? "remove"
          : rawSub;
    const actionName = `${scopePrefix}.${family}.${sub}`;

    if (sub === "list") {
        return { scopePrefix, sub, rest, actionName, params: parseFamilyListArgs(rest) };
    }
    if (sub === "discover") {
        return { scopePrefix, sub, rest, actionName, params: parseFamilyDiscoverArgs(family, rest) };
    }
    if (sub === "enable" || sub === "disable" || sub === "remove") {
        const target = rest[0] ?? "";
        return {
            scopePrefix,
            sub,
            rest,
            actionName,
            params: family === "members" ? { file: target } : { alias: target },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "mcp") {
        let urlFlag: string | undefined;
        let commandFlag: string | undefined;
        const argFlags: string[] = [];
        const envObj: Record<string, string> = {};
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--url" && rest[i + 1] !== undefined) {
                urlFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--url=")) {
                urlFlag = tok.slice("--url=".length);
            } else if (tok === "--command" && rest[i + 1] !== undefined) {
                commandFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--command=")) {
                commandFlag = tok.slice("--command=".length);
            } else if (tok === "--arg" && rest[i + 1] !== undefined) {
                argFlags.push(rest[i + 1] ?? "");
                i += 1;
            } else if (tok.startsWith("--arg=")) {
                argFlags.push(tok.slice("--arg=".length));
            } else if (tok === "--env" && rest[i + 1] !== undefined) {
                const pair = rest[i + 1] ?? "";
                const eq = pair.indexOf("=");
                if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
                i += 1;
            } else if (tok.startsWith("--env=")) {
                const pair = tok.slice("--env=".length);
                const eq = pair.indexOf("=");
                if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
            } else {
                posArgs.push(tok);
            }
        }
        const alias = posArgs[0] ?? "";
        const target = urlFlag ?? commandFlag ?? posArgs[1] ?? "";
        const extraArgs = argFlags.length > 0 ? argFlags : posArgs.slice(2);
        const params = /^https?:\/\//iu.test(target)
            ? { alias, type: "streamable-http", url: target }
            : {
                  alias,
                  type: "stdio",
                  command: target,
                  ...(extraArgs.length > 0 ? { args: extraArgs } : {}),
                  ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
              };
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.mcp.${sub}`,
            params,
        };
    }
    if (sub === "skills" && family === "mcp") {
        let serverFlag: string | undefined;
        let skillFlag: string | undefined;
        let includeFiles: boolean | undefined;
        let verify: boolean | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if ((tok === "--server" || tok === "--alias") && rest[i + 1] !== undefined) {
                serverFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--server=")) {
                serverFlag = tok.slice("--server=".length);
            } else if (tok.startsWith("--alias=")) {
                serverFlag = tok.slice("--alias=".length);
            } else if (tok === "--skill" && rest[i + 1] !== undefined) {
                skillFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--skill=")) {
                skillFlag = tok.slice("--skill=".length);
            } else if (tok === "--include-files") {
                includeFiles = true;
            } else if (tok === "--verify") {
                verify = true;
            } else {
                posArgs.push(tok);
            }
        }
        const server = serverFlag ?? posArgs[0] ?? "";
        const skill = skillFlag ?? (serverFlag !== undefined ? posArgs[0] : posArgs[1]);
        return {
            scopePrefix,
            sub,
            rest,
            actionName: "workspace.mcp.skills",
            params: {
                server,
                ...(skill !== undefined && skill.length > 0 ? { skill } : {}),
                ...(includeFiles === true ? { includeFiles: true } : {}),
                ...(verify === true ? { verify: true } : {}),
            },
        };
    }
    if (sub === "oauth" && family === "mcp") {
        const alias = rest[0] ?? "";
        const callbackUrl = rest[1];
        const oauthPrefix = scopePrefix === "service" ? "service" : "workspace";
        if (callbackUrl !== undefined && callbackUrl.length > 0) {
            return {
                scopePrefix,
                sub,
                rest,
                actionName: `${oauthPrefix}.mcp.oauth.complete`,
                params: { alias, callbackUrl },
            };
        }
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${oauthPrefix}.mcp.oauth.begin`,
            params: { alias, redirectUrl: "http://127.0.0.1/callback" },
        };
    }
    if (sub === "secrets" && family === "mcp") {
        const secretsPrefix = scopePrefix === "service" ? "service" : "workspace";
        const secHead = rest[0];
        const secVerb = secHead === "set" || secHead === "unset" || secHead === "list" ? secHead : "list";
        const secArgs = secHead === "set" || secHead === "unset" || secHead === "list" ? rest.slice(1) : rest;
        if (secVerb === "set") {
            const alias = secArgs[0] ?? "";
            const secrets: Record<string, string> = {};
            for (const pair of secArgs.slice(1)) {
                const eq = pair.indexOf("=");
                if (eq > 0) secrets[pair.slice(0, eq)] = pair.slice(eq + 1);
            }
            return {
                scopePrefix: secretsPrefix,
                sub: "secrets.set",
                rest,
                actionName: `${secretsPrefix}.mcp.secrets.set`,
                params: { alias, secrets },
            };
        }
        if (secVerb === "unset") {
            const alias = secArgs[0] ?? "";
            const keys = secArgs.slice(1).filter((k) => k.length > 0);
            return {
                scopePrefix: secretsPrefix,
                sub: "secrets.unset",
                rest,
                actionName: `${secretsPrefix}.mcp.secrets.unset`,
                params: keys.length > 0 ? { alias, keys } : { alias },
            };
        }
        const alias = secArgs[0];
        return {
            scopePrefix: secretsPrefix,
            sub: "secrets.list",
            rest,
            actionName: `${secretsPrefix}.mcp.secrets.list`,
            params: alias !== undefined && alias.length > 0 ? { alias } : {},
        };
    }
    if (sub === "complete" && family === "mcp") {
        let serverFlag: string | undefined;
        let promptFlag: string | undefined;
        let uriFlag: string | undefined;
        let nameFlag: string | undefined;
        let valueFlag: string | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if ((tok === "--server" || tok === "--alias") && rest[i + 1] !== undefined) {
                serverFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--server=")) {
                serverFlag = tok.slice("--server=".length);
            } else if (tok.startsWith("--alias=")) {
                serverFlag = tok.slice("--alias=".length);
            } else if (tok === "--prompt" && rest[i + 1] !== undefined) {
                promptFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--prompt=")) {
                promptFlag = tok.slice("--prompt=".length);
            } else if (tok === "--uri" && rest[i + 1] !== undefined) {
                uriFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--uri=")) {
                uriFlag = tok.slice("--uri=".length);
            } else if (tok === "--name" && rest[i + 1] !== undefined) {
                nameFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--name=")) {
                nameFlag = tok.slice("--name=".length);
            } else if (tok === "--value" && rest[i + 1] !== undefined) {
                valueFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--value=")) {
                valueFlag = tok.slice("--value=".length);
            } else {
                posArgs.push(tok);
            }
        }
        if (promptFlag !== undefined || uriFlag !== undefined || nameFlag !== undefined || valueFlag !== undefined || serverFlag !== undefined) {
            const server = serverFlag ?? posArgs[0] ?? "";
            const remPos = serverFlag !== undefined ? posArgs : posArgs.slice(1);
            const ref = promptFlag !== undefined
                ? { type: "ref/prompt", name: promptFlag }
                : { type: "ref/resource", uri: uriFlag ?? "" };
            const argument = {
                name: nameFlag ?? remPos[0] ?? "",
                value: valueFlag ?? remPos[1] ?? "",
            };
            return {
                scopePrefix,
                sub,
                rest,
                actionName: "workspace.mcp.complete",
                params: { server, ref, argument },
            };
        }
        let server = "";
        let ref: Record<string, string> = { type: "ref/prompt", name: "" };
        let argTokens: readonly string[] = [];
        const uriMatch = /^([a-z0-9_-]+):\/\/\/(prompts|resources)\/(.+)$/iu.exec(rest[0] ?? "");
        if (uriMatch) {
            server = uriMatch[1] ?? "";
            const kind = (uriMatch[2] ?? "").toLowerCase();
            const target = decodeURIComponent(uriMatch[3] ?? "");
            ref = kind === "resources"
                ? { type: "ref/resource", uri: target }
                : { type: "ref/prompt", name: target };
            argTokens = rest.slice(1);
        } else {
            server = rest[0] ?? "";
            const rawKind = (rest[1] ?? "prompt").toLowerCase();
            const target = rest[2] ?? "";
            ref = rawKind === "resource" || rawKind === "ref/resource"
                ? { type: "ref/resource", uri: target }
                : { type: "ref/prompt", name: target };
            argTokens = rest.slice(3);
        }
        const firstArg = argTokens[0] ?? "";
        const eqIdx = firstArg.indexOf("=");
        const argument = eqIdx >= 0
            ? { name: firstArg.slice(0, eqIdx), value: firstArg.slice(eqIdx + 1) }
            : { name: firstArg, value: argTokens[1] ?? "" };
        const contextArgs: Record<string, string> = {};
        for (const extra of argTokens.slice(eqIdx >= 0 ? 1 : 2)) {
            const cEq = extra.indexOf("=");
            if (cEq > 0) {
                contextArgs[extra.slice(0, cEq)] = extra.slice(cEq + 1);
            }
        }
        return {
            scopePrefix,
            sub,
            rest,
            actionName: "workspace.mcp.complete",
            params: {
                server,
                ref,
                argument,
                ...(Object.keys(contextArgs).length > 0 ? { context: { arguments: contextArgs } } : {}),
            },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "skills") {
        let sourceFlag: string | undefined;
        let ref: string | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--source" && rest[i + 1] !== undefined) {
                sourceFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--source=")) {
                sourceFlag = tok.slice("--source=".length);
            } else if (tok === "--ref" && rest[i + 1] !== undefined) {
                ref = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--ref=")) {
                ref = tok.slice("--ref=".length);
            } else {
                posArgs.push(tok);
            }
        }
        const alias = posArgs[0] ?? "";
        const source = sourceFlag ?? posArgs[1] ?? "";
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.skills.${sub}`,
            params: {
                alias,
                source,
                ...(ref !== undefined ? { ref } : {}),
            },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "personas") {
        let source: string | undefined;
        let model: string | undefined;
        let effort: string | undefined;
        let description: string | undefined;
        let body: string | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--source" && rest[i + 1] !== undefined) {
                source = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--source=")) {
                source = tok.slice("--source=".length);
            } else if (tok === "--model" && rest[i + 1] !== undefined) {
                model = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--model=")) {
                model = tok.slice("--model=".length);
            } else if (tok === "--effort" && rest[i + 1] !== undefined) {
                effort = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--effort=")) {
                effort = tok.slice("--effort=".length);
            } else if (tok === "--description" && rest[i + 1] !== undefined) {
                description = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--description=")) {
                description = tok.slice("--description=".length);
            } else if (tok === "--body" && rest[i + 1] !== undefined) {
                body = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--body=")) {
                body = tok.slice("--body=".length);
            } else {
                posArgs.push(tok);
            }
        }
        const alias = posArgs[0] ?? "";
        const secondArg = posArgs[1];
        const looksLikePath = source === undefined
            && posArgs.length === 2
            && secondArg !== undefined
            && (secondArg.endsWith(".md") || secondArg.includes("/") || secondArg.includes("\\"));
        const resolvedSource = source ?? (looksLikePath ? secondArg : undefined);
        const resolvedDescription = description ?? (resolvedSource === undefined ? secondArg : undefined);
        const resolvedBody = body ?? (resolvedSource === undefined && posArgs.length > 2 ? posArgs.slice(2).join(" ") : undefined);
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.personas.${sub}`,
            params: {
                alias,
                ...(resolvedSource !== undefined ? { source: resolvedSource } : {}),
                ...(resolvedDescription !== undefined ? { description: resolvedDescription } : {}),
                ...(resolvedBody !== undefined ? { body: resolvedBody } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(effort !== undefined ? { effort } : {}),
            },
        };
    }
    if (sub === "add" && family === "members") {
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.members.add`,
            params: { files: rest },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "env") {
        const first = rest[0] ?? "";
        const eqIdx = rest.length === 1 ? first.indexOf("=") : -1;
        const alias = eqIdx > 0 ? first.slice(0, eqIdx) : first;
        const value = eqIdx > 0 ? first.slice(eqIdx + 1) : rest.slice(1).join(" ");
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.env.${sub}`,
            params: { alias, value },
        };
    }
    return {
        scopePrefix,
        sub,
        rest,
        actionName,
        params: rest.length > 0 ? { args: rest } : {},
    };
};

/** {§acp-action-binding} Formats definition rows for `list` and multi-definition `members` mutations across CLI, ACP, and Web. */
export const formatFamilyRows = (family: string, result: Readonly<Record<string, unknown>>): string => {
    if (family === "schedule") {
        return formatScheduleRows(result);
    }
    const definitions = Array.isArray(result.definitions) ? result.definitions : [];
    const footer = formatListPageFooter(result);
    if (definitions.length === 0) {
        return footer !== null ? `${family}: none\n${footer}\n` : `${family}: none\n`;
    }
    const lines: string[] = [];
    for (const item of definitions) {
        if (!isRecord(item)) {
            lines.push(String(item));
            continue;
        }
        const alias = typeof item.alias === "string" ? item.alias : "";
        const state = typeof item.state === "string" ? item.state : "active";
        const def = isRecord(item.definition) ? item.definition : {};
        const detail = isRecord(item.detail) ? item.detail : {};
        const type = typeof def.type === "string" ? def.type : "";
        const target =
            typeof def.command === "string"
                ? def.command
                : typeof def.url === "string"
                  ? def.url
                  : typeof def.source === "string"
                    ? def.source
                    : typeof def.value === "string"
                      ? def.value
                      : family === "members"
                        ? [
                              typeof detail.effect === "string" ? detail.effect : "",
                              typeof detail.matched === "number" ? `matched=${String(detail.matched)}` : "",
                          ]
                              .filter((p) => p.length > 0)
                              .join("  ")
                        : typeof def.description === "string"
                          ? def.description
                          : "";
        const extra =
            family === "personas"
                ? [
                      typeof def.model === "string" && def.model.length > 0 ? `model=${def.model}` : "",
                      typeof def.effort === "string" && def.effort.length > 0 ? `effort=${def.effort}` : "",
                  ]
                      .filter((p) => p.length > 0)
                      .join("  ")
                : "";
        const rawProblem = state === "unavailable" && isRecord(item.problem) ? item.problem : null;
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
        const prov = isRecord(item.provenance) ? item.provenance : {};
        const source = typeof prov.source === "string" && prov.source.length > 0 ? `source=${prov.source}` : "";
        const rowParts = [alias, state, type, target, extra, problemNote, source].filter((p) => p.length > 0);
        lines.push(rowParts.join("  "));
    }
    if (footer !== null) {
        lines.push(footer);
    }
    return `${lines.join("\n")}\n`;
};

/** {§acp-action-binding} Formats any family action result (`list`, `discover`, `add`, `replace`, `remove`, `enable`, `disable`, `skills`, `complete`, `oauth`, `run`, `status`) into structured human-readable text. */
export const formatFamilyResult = (
    family: string,
    actionName: string,
    params: Readonly<Record<string, unknown>>,
    result: unknown,
): string => {
    if (!isRecord(result)) {
        return `Executed /${family}`;
    }
    if (
        actionName === "workspace.mcp.oauth.begin"
        || actionName === "workspace.mcp.oauth.complete"
        || actionName === "service.mcp.oauth.begin"
        || actionName === "service.mcp.oauth.complete"
    ) {
        const alias = typeof result.alias === "string"
            ? result.alias
            : typeof params.alias === "string"
              ? params.alias
              : "";
        if (isRecord(result.authorization) && typeof result.authorization.url === "string") {
            return `${alias}: authorization required: ${result.authorization.url}`;
        }
        if (result.status === 202) {
            return `${alias}: Sign-in accepted; tools awaiting activation.`;
        }
        if (result.status === 200) {
            return `${alias}  active`;
        }
    }
    if (
        actionName === "workspace.mcp.secrets.list"
        || actionName === "service.mcp.secrets.list"
        || actionName === "workspace.mcp.secrets.set"
        || actionName === "service.mcp.secrets.set"
        || actionName === "workspace.mcp.secrets.unset"
        || actionName === "service.mcp.secrets.unset"
    ) {
        if (actionName.endsWith(".list") && isRecord(result.byServer) && typeof params.alias !== "string") {
            const rows = Object.entries(result.byServer).flatMap(([srv, val]) => {
                if (Array.isArray(val)) {
                    const ks = val.filter((k): k is string => typeof k === "string");
                    return ks.length > 0 ? [`${srv}  ${ks.join(", ")}`] : [];
                }
                if (isRecord(val)) {
                    const ks = Array.isArray(val.keys) ? val.keys.filter((k): k is string => typeof k === "string") : [];
                    const inh = Array.isArray(val.inheritedKeys) ? val.inheritedKeys.filter((k): k is string => typeof k === "string") : [];
                    const parts = [
                        ...(ks.length > 0 ? [ks.join(", ")] : []),
                        ...(inh.length > 0 ? [`inherited: ${inh.join(", ")}`] : []),
                    ];
                    return parts.length > 0 ? [`${srv}  ${parts.join(" · ")}`] : [];
                }
                return [];
            });
            return rows.length > 0 ? rows.join("\n") : "mcp secrets: none";
        }
        const alias = typeof result.alias === "string"
            ? result.alias
            : typeof params.alias === "string"
              ? params.alias
              : "";
        const keys = Array.isArray(result.keys)
            ? result.keys.filter((k): k is string => typeof k === "string")
            : [];
        const inheritedKeys = Array.isArray(result.inheritedKeys)
            ? result.inheritedKeys.filter((k): k is string => typeof k === "string")
            : [];
        const segments = [
            keys.length > 0 ? `secrets: ${keys.join(", ")}` : "secrets: none",
            ...(inheritedKeys.length > 0 ? [`inherited: ${inheritedKeys.join(", ")}`] : []),
        ];
        return `${alias}  ${segments.join(" · ")}`;
    }
    if (isRecord(result.completion) && Array.isArray(result.completion.values)) {
        const values = result.completion.values.filter((v): v is string => typeof v === "string");
        return values.length === 0 ? `${family} complete: none` : values.join("\n");
    }
    if (actionName === "workspace.mcp.skills") {
        if (result.found === false) {
            return "mcp skills: none";
        }
        if (isRecord(result.skill) && typeof result.skill.name === "string") {
            return `${result.skill.name}  verified`;
        }
        if (Array.isArray(result.skills)) {
            if (result.skills.length === 0) return "mcp skills: none";
            return result.skills
                .map((item) => {
                    if (!isRecord(item)) return String(item);
                    const name = typeof item.name === "string" ? item.name : "";
                    const summary = typeof item.description === "string" && item.description.length > 0
                        ? `  ${item.description}`
                        : "";
                    return `${name}${summary}`;
                })
                .join("\n");
        }
    }
    if (Array.isArray(result.candidates)) {
        const footer = formatDiscoverPageFooter(result);
        if (result.candidates.length === 0) {
            return footer !== null ? `${family} discover: none\n${footer}` : `${family} discover: none`;
        }
        const lines = result.candidates.map((item) => {
            if (!isRecord(item)) return String(item);
            const alias = typeof item.alias === "string" && item.alias.length > 0 ? item.alias : "";
            const summary = typeof item.summary === "string" && item.summary.length > 0 ? item.summary : "";
            return alias.length > 0 && summary.length > 0
                ? `${alias}  ${summary}`
                : alias.length > 0
                  ? alias
                  : summary;
        });
        if (footer !== null) {
            lines.push(footer);
        }
        return lines.join("\n");
    }
    if (actionName === "workspace.schedule.run") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        return formatScheduleRunResult(alias, result);
    }
    if (actionName === "workspace.schedule.status") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        return formatScheduleStatusResult(alias, result);
    }
    if (result.removed === true && typeof result.alias === "string") {
        return `${result.alias}  removed`;
    }
    if (isRecord(result.definition) && typeof result.definition.alias === "string") {
        return formatFamilyRows(family, { definitions: [result.definition] }).trimEnd();
    }
    if (Array.isArray(result.definitions)) {
        return formatFamilyRows(family, result).trimEnd();
    }
    return `Executed /${family}`;
};

export type LearnCommandScope = "project" | "plurnk";
export type LearnCommandExpansion =
    | { readonly ok: true; readonly scope: LearnCommandScope; readonly prompt: string }
    | { readonly ok: false; readonly error: string };

/** {§acp-action-binding} {§client-composer-sigils} Expands `/learn [--scope project|plurnk] [instructions]` with folder-aware skill target resolution. */
export const expandLearnCommand = (
    rawLine: string,
    options?: { readonly projectRoot?: string | null },
): LearnCommandExpansion | null => {
    const trimmed = rawLine.trim();
    if (trimmed !== "/learn" && !trimmed.startsWith("/learn ")) {
        return null;
    }
    const restText = trimmed.slice("/learn".length).trim();
    const tokens = restText.length > 0 ? restText.split(/\s+/u) : [];
    let explicitScope: string | undefined;
    const instructionTokens: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        if (tok === "--scope") {
            const next = tokens[i + 1];
            if (next === undefined || next.startsWith("--")) {
                return { ok: false, error: "Missing /learn --scope value: expected 'project' or 'plurnk'." };
            }
            explicitScope = next;
            i += 1;
        } else if (tok.startsWith("--scope=")) {
            explicitScope = tok.slice("--scope=".length);
        } else {
            instructionTokens.push(tok);
        }
    }
    if (explicitScope !== undefined && explicitScope !== "project" && explicitScope !== "plurnk") {
        return {
            ok: false,
            error: `Invalid /learn scope '${explicitScope}': expected 'project' or 'plurnk'.`,
        };
    }
    if (explicitScope === "project" && options?.projectRoot === null) {
        return {
            ok: false,
            error: "This workspace has no project folder; use `/learn --scope plurnk` to save under $XDG_CONFIG_HOME/plurnk/skills.",
        };
    }
    const scope: LearnCommandScope = explicitScope ?? (options?.projectRoot === null ? "plurnk" : "project");
    const targetPath = scope === "plurnk"
        ? "${XDG_CONFIG_HOME:-~/.config}/plurnk/skills/<name>/SKILL.md"
        : ".agents/skills/<name>/SKILL.md";
    const instructions = instructionTokens.join(" ");
    const basePrompt =
        `Distill reusable workflow, setup, or domain knowledge from this session into an Agent Skill at \`${targetPath}\` ` +
        "(read `mcp:///plurnk/skills.json` first, write a concise `SKILL.md` with YAML frontmatter `name` and `description`, and verify discovery with the `skills` tool).";
    return {
        ok: true,
        scope,
        prompt: instructions.length > 0 ? `${basePrompt}\n\nFocus: ${instructions}` : basePrompt,
    };
};
