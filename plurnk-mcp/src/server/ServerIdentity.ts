// {§mcp-http-server} {§mcp-server-card} — Specialist identity projection for `/mcp` and `/mcp/.../server-card`,
// kept free of `@modelcontextprotocol/server` imports so pre-connection discovery retains zero MCP SDK heap (#1578, #1785).

import { isRecord } from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { McpRouteTarget } from "./EventBus.ts";

export interface McpServerIdentity {
    readonly serverInfo: {
        readonly name: "plurnk";
        readonly version: string;
        readonly title: string;
        readonly description?: string;
    };
    readonly instructions?: string;
}

export const readDefaultWorkspacePersonaName = async (
    seam: ApplicationPort,
    workspaceId: number,
): Promise<string | null> => {
    try {
        const actions = seam.listModuleActions();
        if (!actions.some((a) => a.name === "workspace.config.list")) {
            return null;
        }
        const raw = await seam.invokeModuleAction(
            "workspace.config.list",
            { query: "PLURNK_PERSONA" },
            { scope: "workspace", workspaceId },
        );
        if (!isRecord(raw) || !Array.isArray(raw.entries)) return null;
        const entry = raw.entries.find(
            (item): item is Record<string, unknown> =>
                isRecord(item) && item.key === "PLURNK_PERSONA",
        );
        const val = typeof entry?.value === "string" ? entry.value.trim() : "";
        return val.length > 0 ? val : null;
    } catch {
        return null;
    }
};

export const resolveMcpServerIdentity = async (
    seam: ApplicationPort,
    target: McpRouteTarget,
    version: string,
): Promise<McpServerIdentity> => {
    if (target.workspaceId === null) {
        const wsName = target.pendingWorkspaceName ?? target.workspaceName;
        const title =
            target.isPinnedSession && target.pinnedSessionName !== undefined
                ? `Plurnk (${wsName}/${target.pinnedSessionName})`
                : wsName !== "default"
                  ? `Plurnk (${wsName})`
                  : "Plurnk";
        return {
            serverInfo: { name: "plurnk", version, title },
        };
    }

    const [workspaces, personas] = await Promise.all([
        seam.listWorkspaces({ archived: false }).catch(() => []),
        typeof seam.listPersonas === "function"
            ? seam.listPersonas({ workspaceId: target.workspaceId }).catch(() => [])
            : Promise.resolve([]),
    ]);
    const ws = workspaces.find((item) => item.id === target.workspaceId);
    const wsName = ws?.name ?? target.workspaceName;

    if (target.isPinnedSession) {
        const pinnedSession =
            target.sessionId !== null
                ? await seam
                      .readSession({
                          workspaceId: target.workspaceId,
                          identity: { id: target.sessionId },
                      })
                      .catch(() => null)
                : target.pinnedSessionName !== undefined
                  ? await seam
                        .readSession({
                            workspaceId: target.workspaceId,
                            identity: { name: target.pinnedSessionName },
                        })
                        .catch(() => null)
                  : null;
        const sessionTitle =
            typeof pinnedSession?.title === "string" && pinnedSession.title.trim().length > 0
                ? pinnedSession.title.trim()
                : null;
        const sessionLabel =
            pinnedSession?.name ?? target.pinnedSessionName ?? "session";
        const personaName =
            (typeof pinnedSession?.persona === "string" && pinnedSession.persona.trim().length > 0
                ? pinnedSession.persona.trim()
                : null) ?? (await readDefaultWorkspacePersonaName(seam, target.workspaceId));
        const persona =
            personaName !== null
                ? personas.find((p) => p.name === personaName)
                : undefined;
        const personaTitle =
            typeof persona?.title === "string" && persona.title.trim().length > 0
                ? persona.title.trim()
                : undefined;
        const personaDescription =
            typeof persona?.description === "string" && persona.description.trim().length > 0
                ? persona.description.trim()
                : undefined;
        const title = sessionTitle ?? personaTitle ?? `Plurnk (${wsName}/${sessionLabel})`;
        const description =
            personaDescription ??
            (sessionTitle !== null ? `${sessionTitle} (${wsName}/${sessionLabel}).` : undefined);
        return {
            serverInfo: {
                name: "plurnk",
                version,
                title,
                ...(description !== undefined ? { description } : {}),
            },
            ...(description !== undefined ? { instructions: description } : {}),
        };
    }

    const personaName = await readDefaultWorkspacePersonaName(seam, target.workspaceId);
    const persona =
        personaName !== null
            ? personas.find((p) => p.name === personaName)
            : undefined;
    const personaTitle =
        typeof persona?.title === "string" && persona.title.trim().length > 0
            ? persona.title.trim()
            : undefined;
    const personaDescription =
        typeof persona?.description === "string" && persona.description.trim().length > 0
            ? persona.description.trim()
            : undefined;
    const projectLabel =
        typeof ws?.projectLabel === "string" && ws.projectLabel.trim().length > 0
            ? ws.projectLabel.trim()
            : undefined;
    const title = personaTitle ?? (wsName !== "default" ? `Plurnk (${wsName})` : "Plurnk");
    const description =
        personaDescription ??
        (projectLabel !== undefined ? `Plurnk workspace '${wsName}' (${projectLabel}).` : undefined);
    return {
        serverInfo: {
            name: "plurnk",
            version,
            title,
            ...(description !== undefined ? { description } : {}),
        },
        ...(description !== undefined ? { instructions: description } : {}),
    };
};
