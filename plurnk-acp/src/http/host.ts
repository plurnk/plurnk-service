// {§acp-http-authorization} {§acp-workspace-entries} Shared host contract and pure helpers for ACP HTTP and WebSocket route handlers.

import type { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocket, WebSocketServer } from "ws";
import type { AcpServer } from "@agentclientprotocol/sdk/experimental/server";
import { methods } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    isRecord,
    type AdmittedBearerIdentity,
    type ProblemDetails,
    type TraceContextCarrier,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory } from "../actors.ts";
import type { createConnectionAgent } from "../agent.ts";
import type { ResolvedModuleOptions } from "../config.ts";
import { httpProblem } from "../transport.ts";

export interface RequestConnectionContext extends Omit<AdmittedBearerIdentity, "canDelegateActor"> {
    readonly canDelegateActor: boolean;
    readonly traceContext?: TraceContextCarrier;
    readonly origin: string;
    readonly passive?: boolean;
    readonly trackHttpRequest?: boolean;
    readonly trackPassiveRpc?: boolean;
}

export interface AcpHttpHost {
    readonly seam: ApplicationPort;
    readonly actors: ActorDirectory;
    readonly opts: ResolvedModuleOptions;
    readonly requestContext: AsyncLocalStorage<RequestConnectionContext>;
    readonly sseResponses: Set<ServerResponse>;
    readonly passiveSseResponses: WeakSet<ServerResponse>;
    readonly passiveSockets: WeakSet<WebSocket>;
    readonly wss: WebSocketServer;
    readonly acpServer: AcpServer;
    readonly nodeHttpHandler: (req: IncomingMessage, res: ServerResponse) => void;
    readonly isStopped: () => boolean;
    readonly httpOrigin: (req?: IncomingMessage) => string;
    readonly authResourceOrigin: (req?: IncomingMessage) => string | undefined;
    readonly trackHttpRequest: (res: ServerResponse) => void;
    readonly agentContext: (defaultOrigin?: string) => Parameters<typeof createConnectionAgent>[0];
    readonly adjustActivePassiveRpc: (delta: number) => void;
}

export const isPassiveQuiescentRpc = (method: string, params: unknown): boolean =>
    method === methods.agent.initialize
    || method === methods.agent.auth.status
    || (method === "_plurnk/action"
        && isRecord(params)
        && (params.kind === "service.quiescence"
            || params.kind === "service.storage.status"
            || params.kind === "service.usage.status"
            || params.kind === "session.reference.read"
            || params.kind === "stream.append"
            || params.kind === "stream.close"
            || params.kind === "workspace.mcp.enable"
            || params.kind === "workspace.mcp.disable"
            || params.kind === "workspace.mcp.list"
            || params.kind === "workspace.skills.list"
            || params.kind === "workspace.personas.list"
            || params.kind === "workspace.personas.profiles"
            || params.kind === "workspace.actors.list"
            || params.kind === "workspace.schedule.list"
            || params.kind === "workspace.config.list"));

export const extractPathlessAcpActorTarget = (
    rawTarget: string,
): { readonly actorId: string; readonly fragment: string | null } | null => {
    const hashIdx = rawTarget.indexOf("#");
    const beforeHash = (hashIdx >= 0 ? rawTarget.slice(0, hashIdx) : rawTarget).trim();
    const fragment = hashIdx >= 0 ? rawTarget.slice(hashIdx + 1).trim() : null;
    const match = /^acp:\/\/([^/?#]+)\/?$/iu.exec(beforeHash);
    if (match === null) return null;
    const rawAuthority = match[1] ?? "";
    let decoded: string;
    try {
        decoded = decodeURIComponent(rawAuthority).trim();
    } catch {
        decoded = rawAuthority.trim();
    }
    return decoded.length > 0 ? { actorId: decoded, fragment } : null;
};

export const matchesEtagIfNoneMatch = (
    rawHeader: string | readonly string[] | undefined,
    revision: string,
): boolean => {
    const combined = Array.isArray(rawHeader)
        ? rawHeader.join(",")
        : typeof rawHeader === "string"
          ? rawHeader
          : "";
    const trimmed = combined.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "*") return true;
    const expected = revision.toLowerCase();
    for (const token of trimmed.split(",")) {
        const part = token.trim();
        if (part === "*") return true;
        const stripped = part.startsWith("W/") ? part.slice(2).trim() : part;
        const m = /^"([^"]+)"$/u.exec(stripped);
        if (m !== null && (m[1] ?? "").toLowerCase() === expected) {
            return true;
        }
    }
    return false;
};

export const parsePassiveQuery = (
    url: URL,
): { readonly ok: true; readonly passive: boolean } | { readonly ok: false; readonly problem: ProblemDetails } => {
    const raw = url.searchParams.getAll("passive");
    if (raw.length === 0) return { ok: true, passive: false };
    if (raw.length === 1) {
        const val = raw[0]?.trim() ?? "";
        if (val === "1" || val === "true") return { ok: true, passive: true };
        if (val === "0" || val === "false") return { ok: true, passive: false };
    }
    return {
        ok: false,
        problem: httpProblem(
            "query-invalid",
            400,
            "ACP query parameter 'passive' must be '0', '1', 'true', or 'false'.",
            {
                parameter: "passive",
                value: raw.join(","),
                stage: "validation",
                retryable: false,
            },
        ),
    };
};
