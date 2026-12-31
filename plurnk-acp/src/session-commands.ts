// {§acp-action-binding} {§acp-daemon-client} Slash-command advertisement, native skill advertisement/resolution, and MCP-prompt command resolution.

import { isAbsolute } from "node:path";
import type { AvailableCommand } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { expandLearnCommand, type LearnCommandExpansion } from "@plurnk/plurnk-client-kit";
import { isRecord } from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";

const AVAILABLE_COMMANDS: readonly AvailableCommand[] = Object.freeze([
    {
        type: "command",
        name: "mcp",
        description: "Manage workspace MCP servers",
        input: { type: "text", hint: "<list|add|replace|remove|enable|disable|skills|complete|oauth> ..." },
    },
    {
        type: "command",
        name: "skills",
        description: "Manage workspace skills",
        input: { type: "text", hint: "<list|discover|add|replace|remove|enable|disable> ..." },
    },
    {
        type: "command",
        name: "personas",
        description: "Manage workspace personas",
        input: { type: "text", hint: "<list|discover|add|replace|remove|enable|disable> ..." },
    },
    {
        type: "command",
        name: "members",
        description: "Manage workspace members",
        input: { type: "text", hint: "<list|discover|add|remove|enable|disable> ..." },
    },
    {
        type: "command",
        name: "env",
        description: "Manage workspace environment variables",
        input: { type: "text", hint: "<list|discover|set|unset> ..." },
    },
    {
        type: "command",
        name: "schedule",
        description: "Manage workspace schedules and macros",
        input: { type: "text", hint: "<list|show|inspect|discover|add|replace|run|done|reopen|remove|enable|disable> ..." },
    },
    {
        type: "command",
        name: "actors",
        description: "Manage workspace actors and admission policy",
        input: { type: "text", hint: "[list|set|remove|policy] ..." },
    },
    {
        type: "command",
        name: "config",
        description: "Inspect or update session, workspace, or service configuration",
        input: { type: "text", hint: "[--scope session|workspace|service] [list|get|set|unset] ..." },
    },
    {
        type: "command",
        name: "read",
        description: "Read a workspace URI, project file, or log coordinate at zero tokens",
        input: { type: "text", hint: "<uri|path|L/T/S> [--channel <name>] [--offset <n>]" },
    },
    {
        type: "command",
        name: "find",
        description: "Search workspace URIs or project files at zero tokens",
        input: { type: "text", hint: "<uri-glob|path> [pattern] [--pattern <pat>] [--limit <n>]" },
    },
    {
        type: "command",
        name: "learn",
        description: "Distill a reusable Agent Skill into project or Plurnk scope",
        input: { type: "text", hint: "[--scope project|plurnk] [instructions]" },
    },
    {
        type: "command",
        name: "rewind",
        description: "Rewind session history and reversible file operations to a cursor",
        input: { type: "text", hint: "<cursor>" },
    },
    {
        type: "command",
        name: "share",
        description: "Write a diagnostic digest of the workspace",
        input: { type: "text", hint: "[<dest>] [--format sqlite|digest-tar|digest|atif]" },
    },
    {
        type: "command",
        name: "storage",
        description: "Inspect storage usage or reclaim free space",
        input: { type: "text", hint: "[status|reclaim]" },
    },
    { type: "command", name: "update", description: "Update the model catalog" },
]);

export const buildAvailableCommands = async (
    seam: ApplicationPort,
    workspaceId?: number,
    options?: { readonly includeSkills?: boolean; readonly sessionId?: number },
): Promise<AvailableCommand[]> => {
    const commands: AvailableCommand[] = [...AVAILABLE_COMMANDS];
    if (workspaceId === undefined) return commands;
    const registeredActions = seam.listModuleActions?.() ?? [];

    const sessionId = options?.sessionId;
    const useSessionSkills =
        sessionId !== undefined && registeredActions.some((a) => a.name === "session.skills.list");
    const canListSkills = useSessionSkills || registeredActions.some((a) => a.name === "workspace.skills.list");
    if (options?.includeSkills === true && canListSkills) {
        const listed = await (sessionId !== undefined && useSessionSkills
            ? seam.invokeModuleAction(
                  "session.skills.list",
                  {},
                  { scope: "session", workspaceId, sessionId },
              )
            : seam.invokeModuleAction("workspace.skills.list", {}, { scope: "workspace", workspaceId })
        ).catch(() => null);
        if (isRecord(listed) && Array.isArray(listed.definitions)) {
            for (const item of listed.definitions) {
                if (!isRecord(item) || typeof item.alias !== "string" || item.alias.length === 0) continue;
                if (item.state === "disabled" || item.state === "unavailable") continue;
                const name = AVAILABLE_COMMANDS.some((c) => c.name === item.alias)
                    ? `skill:${item.alias}`
                    : item.alias;
                const description =
                    isRecord(item.detail) &&
                    typeof item.detail.description === "string" &&
                    item.detail.description.length > 0
                        ? item.detail.description
                        : isRecord(item.definition) &&
                            typeof item.definition.description === "string" &&
                            item.definition.description.length > 0
                          ? item.definition.description
                          : `Invoke Agent Skill '${item.alias}'`;
                const skillPath =
                    isRecord(item.provenance) &&
                    item.provenance.kind === "file" &&
                    typeof item.provenance.source === "string" &&
                    isAbsolute(item.provenance.source)
                        ? item.provenance.source
                        : undefined;
                commands.push({
                    type: "skill",
                    name,
                    description,
                    ...(skillPath !== undefined ? { path: skillPath } : {}),
                });
            }
        }
    }

    const useSessionMcp =
        sessionId !== undefined && registeredActions.some((a) => a.name === "session.mcp.list");
    const canListMcp = useSessionMcp || registeredActions.some((a) => a.name === "workspace.mcp.list");
    if (canListMcp) {
        const listed = await (sessionId !== undefined && useSessionMcp
            ? seam.invokeModuleAction(
                  "session.mcp.list",
                  {},
                  { scope: "session", workspaceId, sessionId },
              )
            : seam.invokeModuleAction("workspace.mcp.list", {}, { scope: "workspace", workspaceId })
        ).catch(() => null);
        if (isRecord(listed) && Array.isArray(listed.definitions)) {
            for (const item of listed.definitions) {
                if (!isRecord(item) || typeof item.alias !== "string" || item.alias.length === 0) continue;
                if (item.state !== "active") continue;
                const promptDefs =
                    isRecord(item.detail) && Array.isArray(item.detail.promptDefinitions)
                        ? item.detail.promptDefinitions
                        : [];
                for (const prompt of promptDefs) {
                    if (!isRecord(prompt) || typeof prompt.name !== "string" || prompt.name.length === 0) continue;
                    const cmdName = `${item.alias}:${prompt.name}`;
                    const description =
                        typeof prompt.description === "string" && prompt.description.length > 0
                            ? prompt.description
                            : `Invoke MCP prompt '${prompt.name}' on '${item.alias}'`;
                    const argHint =
                        Array.isArray(prompt.arguments) && prompt.arguments.length > 0
                            ? prompt.arguments
                                  .filter(
                                      (a): a is Record<string, unknown> & { readonly name: string } =>
                                          isRecord(a) && typeof a.name === "string",
                                  )
                                  .map((a) => `${a.name}=<value>`)
                                  .join(" ") || "<arguments>"
                            : "<arguments>";
                    commands.push({
                        type: "command",
                        name: cmdName,
                        description,
                        input: { type: "text", hint: argHint },
                        _meta: {
                            plurnk: {
                                kind: "mcp_prompt",
                                server: item.alias,
                                prompt: prompt.name,
                                target: `${item.alias}:///prompts/${encodeURIComponent(prompt.name)}`,
                            },
                        },
                    });
                }
            }
        }
    }

    return commands;
};

export type ResolvedPromptCommand =
    | { readonly kind: "builtin"; readonly cmd: string; readonly rest: string }
    | { readonly kind: "learn"; readonly expansion: LearnCommandExpansion }
    | { readonly kind: "open_path"; readonly target: string; readonly text: string };

const formatMcpPromptTarget = (server: string, promptName: string, inputText: string): { readonly target: string; readonly text: string } => {
    const baseTarget = `${server}:///prompts/${encodeURIComponent(promptName)}`;
    const trimmed = inputText.trim();
    if (trimmed.length === 0) {
        return { target: baseTarget, text: "" };
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isRecord(parsed)) {
                const params = new URLSearchParams();
                for (const [k, v] of Object.entries(parsed)) {
                    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
                        params.set(k, String(v));
                    }
                }
                const qs = params.toString();
                return { target: qs.length > 0 ? `${baseTarget}?${qs}` : baseTarget, text: "" };
            }
        } catch {
            // Fall through to key=value or free-form text
        }
    }
    const tokens = trimmed.split(/\s+/u);
    if (tokens.length > 0 && tokens.every((t) => /^[A-Za-z_][A-Za-z0-9_-]*=/u.test(t))) {
        const params = new URLSearchParams();
        for (const token of tokens) {
            const eqIdx = token.indexOf("=");
            params.set(token.slice(0, eqIdx), token.slice(eqIdx + 1));
        }
        const qs = params.toString();
        return { target: qs.length > 0 ? `${baseTarget}?${qs}` : baseTarget, text: "" };
    }
    return { target: baseTarget, text: trimmed };
};

export const resolveSkillReference = async (
    seam: ApplicationPort,
    workspaceId: number,
    rawName: string,
    sessionId?: number,
): Promise<{ readonly alias: string; readonly name: string; readonly target: string } | null> => {
    if (rawName.length === 0 || /\s/u.test(rawName)) return null;
    const registeredActions = seam.listModuleActions?.() ?? [];
    const useSessionSkills =
        sessionId !== undefined && registeredActions.some((a) => a.name === "session.skills.list");
    if (!useSessionSkills && !registeredActions.some((a) => a.name === "workspace.skills.list")) return null;
    const listed = await (useSessionSkills
        ? seam.invokeModuleAction("session.skills.list", {}, { scope: "session", workspaceId, sessionId })
        : seam.invokeModuleAction("workspace.skills.list", {}, { scope: "workspace", workspaceId })
    ).catch(() => null);
    if (!isRecord(listed) || !Array.isArray(listed.definitions)) return null;
    for (const item of listed.definitions) {
        if (!isRecord(item) || typeof item.alias !== "string" || item.alias.length === 0) continue;
        if (item.state === "disabled" || item.state === "unavailable") continue;
        const advertisedName = AVAILABLE_COMMANDS.some((c) => c.name === item.alias)
            ? `skill:${item.alias}`
            : item.alias;
        if (rawName === advertisedName || rawName === item.alias) {
            return {
                alias: item.alias,
                name: advertisedName,
                target: `skill://${item.alias}/SKILL.md`,
            };
        }
    }
    return null;
};

export const resolvePromptCommand = async (
    seam: ApplicationPort,
    workspaceId: number,
    rawName: string,
    rawInput: unknown,
    projectRoot?: string | null,
    sessionId?: number,
): Promise<ResolvedPromptCommand | null> => {
    const name = rawName.trim().replace(/^\/+/u, "");
    if (name.length === 0) return null;
    const inputText =
        typeof rawInput === "string"
            ? rawInput.trim()
            : isRecord(rawInput) && typeof rawInput.text === "string"
              ? rawInput.text.trim()
              : "";
    const lower = name.toLowerCase();
    if (lower === "learn") {
        const line = inputText.length > 0 ? `/learn ${inputText}` : "/learn";
        const expansion = expandLearnCommand(line, projectRoot === undefined ? undefined : { projectRoot });
        if (expansion !== null) {
            return { kind: "learn", expansion };
        }
    }
    if (AVAILABLE_COMMANDS.some((c) => c.name === lower)) {
        return { kind: "builtin", cmd: lower, rest: inputText };
    }
    const commands = await buildAvailableCommands(
        seam,
        workspaceId,
        sessionId === undefined ? undefined : { sessionId },
    );
    const matched = commands.find((c) => c.type === "command" && c.name === name);
    if (matched === undefined || !isRecord(matched._meta) || !isRecord(matched._meta.plurnk)) {
        return null;
    }
    const meta = matched._meta.plurnk;
    if (meta.kind === "mcp_prompt" && typeof meta.server === "string" && typeof meta.prompt === "string") {
        const formatted = formatMcpPromptTarget(meta.server, meta.prompt, inputText);
        return {
            kind: "open_path",
            target: formatted.target,
            text: formatted.text,
        };
    }
    return null;
};
