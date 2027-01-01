import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import {
    Client,
    ProtocolError,
    ProtocolErrorCode,
    ResourceNotFoundError,
    StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
    DIRECTORY_MIME_TYPE,
    SKILLS_EXTENSION_ID,
    SkillsClient,
} from "@modelcontextprotocol/client/ext/skills";
import {
    Problems,
    type ApplicationInboxMessage,
    type ApplicationLoopProjection,
    type ApplicationMessage,
    type ApplicationPersonaProjection,
    type CredentialAuthority,
    type EntryReadResult,
    type ExteriorActorProfile,
    type LogEntryWire,
    type MessageResource,
    type TraceContextCarrier,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort, HttpRouteHandler } from "@plurnk/plurnk-contracts/port";
import ServerConnection from "./client.ts";
import createModules from "./daemon-module.ts";
import McpServerModule from "./McpServerModule.ts";
import { MCP_PROTOCOL_VERSION, MCP_TASKS_EXTENSION_ID, staticClientCapabilities } from "./protocol.ts";

const makeChannel = (
    content: string,
    state: "static" | "closed" | "active" | "errored" = "static",
    mimetype = "text/plain",
) => ({
    content,
    contentLength: content.length,
    contentOffset: 0,
    state,
    mimetype,
    weight: content.length,
});

interface SimulatedRunRequest {
    readonly workspaceId: number;
    readonly sessionId: number;
    readonly sessionName: string;
    readonly loopId: number;
    readonly loopSeq: number;
    readonly keyPath: string;
    readonly prompt: string;
    readonly messageAddress: string;
    readonly actor?: ExteriorActorProfile;
    readonly attachments: readonly MessageResource[];
    readonly openPaths: readonly string[];
    readonly reply: boolean;
    readonly outputSchema?: Record<string, unknown>;
    readonly traceContext?: TraceContextCarrier;
    readonly action: "enqueued_new_loop" | "injected_next_turn";
}

interface FakeHarnessOptions {
    readonly auth?: {
        readonly scopesSupported?: readonly string[];
        readonly tokens: Readonly<
            Record<
                string,
                {
                    readonly subject?: string;
                    readonly handle?: string;
                    readonly name?: string;
                    readonly canDelegateActor?: boolean;
                    readonly scopes?: readonly string[];
                    readonly ttlMs?: number;
                }
            >
        >;
    };
    readonly initialWorkspaces?: ReadonlyArray<{
        readonly id: number;
        readonly name: string;
        readonly archived?: boolean;
        readonly projectLabel?: string | null;
        readonly defaultPersona?: string | null;
    }>;
    readonly initialSessions?: ReadonlyArray<{
        readonly workspaceId: number;
        readonly id: number;
        readonly name: string;
        readonly origin: "model" | "_plurnk";
        readonly title?: string | null;
        readonly persona?: string | null;
        readonly capabilityScope?: readonly string[] | null;
    }>;
    readonly personasByWorkspace?: Readonly<Record<number, readonly ApplicationPersonaProjection[]>>;
    readonly workspaceFiles?: Readonly<
        Record<number, Readonly<Record<string, { readonly content: string | Uint8Array; readonly mimetype?: string }>>>
    >;
    readonly entries?: Readonly<Record<string, EntryReadResult["entry"]>>;
    readonly entryFailures?: Readonly<Record<string, { readonly status: number; readonly detail: string }>>;
    readonly allowOrigin?: string;
    readonly openStreams?: ReadonlyArray<{
        readonly target: string;
        readonly channels: ReadonlyArray<{ readonly name: string; readonly state: "active" | "closed" | "errored" }>;
    }>;
    readonly logRows?: ReadonlyArray<Record<string, unknown>>;
    readonly skillsByWorkspace?: Readonly<
        Record<number, Readonly<Record<string, Readonly<Record<string, string | Uint8Array>>>>>
    >;
    readonly onRunLoop?: (req: SimulatedRunRequest, helpers: HarnessReplyHelpers) => void | Promise<void>;
    readonly env?: NodeJS.ProcessEnv;
}

interface HarnessReplyHelpers {
    completeDone(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
        readonly keyPath: string;
        readonly text: string;
        readonly data?: unknown;
        readonly attachments?: ReadonlyArray<{
            readonly name: string;
            readonly mediaType: string;
            readonly bytes: Uint8Array;
        }>;
    }): number;
    completeFail(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
        readonly keyPath: string;
        readonly text: string;
    }): number;
    completeSendAndPark(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
        readonly keyPath: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<{
            readonly name: string;
            readonly mediaType: string;
            readonly bytes: Uint8Array;
        }>;
    }): number;
    parkIdleWithWait(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
        readonly aside: string;
    }): number;
    failLoop(args: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
        readonly status: number;
        readonly detail: string;
    }): void;
    emitLoopPacket(workspaceId: number, sessionId: number, loopId: number, packetCount: number): void;
}

const createHarness = async (t: TestContext, options: FakeHarnessOptions = {}) => {
    const workspaces = new Map<
        number,
        {
            id: number;
            name: string;
            archived: boolean;
            projectLabel: string | null;
            defaultPersona: string | null;
        }
    >();
    for (const ws of options.initialWorkspaces ?? [{ id: 1, name: "default", archived: false }]) {
        workspaces.set(ws.id, {
            id: ws.id,
            name: ws.name,
            archived: ws.archived ?? false,
            projectLabel: ws.projectLabel ?? null,
            defaultPersona: ws.defaultPersona ?? null,
        });
    }
    let nextWorkspaceId = Math.max(0, ...workspaces.keys()) + 1;

    const sessions = new Map<
        number,
        {
            workspaceId: number;
            id: number;
            name: string;
            origin: "model" | "_plurnk";
            title: string | null;
            persona: string | null;
            capabilityScope: readonly string[] | null;
        }
    >();
    for (const s of options.initialSessions ?? [
        { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" as const },
        { workspaceId: 1, id: 2, name: "user", origin: "model" as const },
    ]) {
        sessions.set(s.id, {
            workspaceId: s.workspaceId,
            id: s.id,
            name: s.name,
            origin: s.origin,
            title: s.title ?? null,
            persona: s.persona ?? null,
            capabilityScope: s.capabilityScope ?? null,
        });
    }
    let nextSessionId = Math.max(0, ...sessions.keys()) + 1;

    const loops = new Map<number, ApplicationLoopProjection & { workspaceId: number }>();
    let nextLoopId = 1;
    let nextLogId = 1000;
    const logRows: Array<Record<string, unknown>> = [...(options.logRows ?? [])];
    const messages: Array<ApplicationMessage & { workspaceId: number; sessionId: number; keyPath?: string }> = [];
    const openMessages: Array<ApplicationInboxMessage & { workspaceId: number; sessionId: number }> = [];
    const inboxMessages: Array<ApplicationInboxMessage & { workspaceId: number; sessionId: number }> = [];
    const admittedAddresses = new Map<string, string>();
    const runCalls: SimulatedRunRequest[] = [];
    const cancelledSessions: Array<{ workspaceId: number; sessionId: number; reason?: string }> = [];

    const eventSubscribers = new Set<{
        readonly cb: (workspaceId: number | null, method: string, params: unknown) => void;
        readonly events?: ReadonlySet<string>;
    }>();
    const runtimeStreamSubscribers = new Set<(workspaceId: number, method: string, params: unknown) => void>();
    const routeHandlers = new Map<string, HttpRouteHandler>();

    const workspaceSkills = new Map<number, Map<string, Map<string, Uint8Array>>>();
    const putWorkspaceSkills = (
        workspaceId: number,
        skillsRecord: Readonly<Record<string, Readonly<Record<string, string | Uint8Array>>>>,
    ): void => {
        const aliasMap = new Map<string, Map<string, Uint8Array>>();
        for (const [alias, files] of Object.entries(skillsRecord)) {
            const fileMap = new Map<string, Uint8Array>();
            for (const [relPath, content] of Object.entries(files)) {
                fileMap.set(
                    relPath.replace(/^\/+/u, ""),
                    typeof content === "string" ? new TextEncoder().encode(content) : content,
                );
            }
            aliasMap.set(alias, fileMap);
        }
        workspaceSkills.set(workspaceId, aliasMap);
    };
    for (const [wsIdStr, skillsRecord] of Object.entries(options.skillsByWorkspace ?? {})) {
        putWorkspaceSkills(Number(wsIdStr), skillsRecord);
    }

    const emitEvent = (workspaceId: number | null, method: string, params: unknown): void => {
        if (method === "log/entry" || method === "loop/packet") {
            if (workspaceId === null) return;
            for (const cb of runtimeStreamSubscribers) {
                cb(workspaceId, method, params);
            }
            return;
        }
        for (const sub of eventSubscribers) {
            if (sub.events !== undefined && !sub.events.has(method)) continue;
            sub.cb(workspaceId, method, params);
        }
    };

    const dropFromQueues = (workspaceId: number, sessionId: number, keyPath: string): void => {
        for (let i = inboxMessages.length - 1; i >= 0; i -= 1) {
            const item = inboxMessages[i];
            if (item !== undefined && item.workspaceId === workspaceId && item.sessionId === sessionId && item.path === keyPath) {
                inboxMessages.splice(i, 1);
            }
        }
        for (let i = openMessages.length - 1; i >= 0; i -= 1) {
            const item = openMessages[i];
            if (item !== undefined && item.workspaceId === workspaceId && item.sessionId === sessionId && item.path === keyPath) {
                openMessages.splice(i, 1);
            }
        }
    };

    const replyHelpers: HarnessReplyHelpers = {
        completeDone({ workspaceId, sessionId, loopId, keyPath, text, data, attachments = [] }) {
            const loop = loops.get(loopId);
            const sess = sessions.get(sessionId);
            const replyId = nextLogId++;
            const loopSeq = loop?.sequence ?? 1;
            const row = {
                id: replyId,
                sessionId,
                sessionName: sess?.name ?? "session",
                loopId,
                loopSeq,
                turnId: loopId,
                turnSeq: 1,
                sequence: 1,
                at: new Date().toISOString(),
                origin: "model",
                source: null,
                op: "done",
                tx: { text, ...(data !== undefined ? { data } : {}) },
                rx: { status: 200, completion: 200, repliedTo: [keyPath] },
                attrs: { ...(data !== undefined ? { data } : {}) },
                statusRx: 200,
                state: "resolved",
            };
            logRows.push(row);
            messages.push({
                id: replyId,
                workspaceId,
                sessionId,
                loopId,
                direction: "outbound",
                source: null,
                body: text,
                ...(data !== undefined ? { data } : {}),
                repliedTo: [keyPath],
                attachments: attachments.map((a, idx) => ({
                    name: a.name,
                    mediaType: a.mediaType,
                    target: `session://${sess?.name ?? "session"}/out/${idx}/${a.name}`,
                    bytes: a.bytes,
                })),
            });
            dropFromQueues(workspaceId, sessionId, keyPath);
            if (loop !== undefined) {
                const nowIso = new Date().toISOString();
                loops.set(loopId, {
                    ...loop,
                    status: 200,
                    terminatedAt: nowIso,
                    terminalResult: { status: 200 },
                });
            }
            emitEvent(workspaceId, "log/entry", { entry: row });
            emitEvent(workspaceId, "xyz.plurnk.session.replied", { workspaceId, sessionId, loopId, op: "done" });
            emitEvent(workspaceId, "xyz.plurnk.loop.terminated", { sessionId, loopId, loopSeq, result: { status: 200 } });
            return replyId;
        },
        completeFail({ workspaceId, sessionId, loopId, keyPath, text }) {
            const loop = loops.get(loopId);
            const sess = sessions.get(sessionId);
            const replyId = nextLogId++;
            const loopSeq = loop?.sequence ?? 1;
            const row = {
                id: replyId,
                sessionId,
                sessionName: sess?.name ?? "session",
                loopId,
                loopSeq,
                turnId: loopId,
                turnSeq: 1,
                sequence: 1,
                at: new Date().toISOString(),
                origin: "model",
                source: null,
                op: "fail",
                tx: { text },
                rx: { status: 200, completion: 499, repliedTo: [keyPath] },
                statusRx: 200,
                state: "resolved",
            };
            logRows.push(row);
            messages.push({
                id: replyId,
                workspaceId,
                sessionId,
                loopId,
                direction: "outbound",
                source: null,
                body: text,
                repliedTo: [keyPath],
                attachments: [],
            });
            dropFromQueues(workspaceId, sessionId, keyPath);
            if (loop !== undefined) {
                const nowIso = new Date().toISOString();
                loops.set(loopId, {
                    ...loop,
                    status: 499,
                    terminatedAt: nowIso,
                    terminalResult: { status: 499, detail: text },
                });
            }
            emitEvent(workspaceId, "log/entry", { entry: row });
            emitEvent(workspaceId, "xyz.plurnk.session.replied", { workspaceId, sessionId, loopId, op: "fail" });
            emitEvent(workspaceId, "xyz.plurnk.loop.terminated", { sessionId, loopId, loopSeq, result: { status: 499 } });
            return replyId;
        },
        completeSendAndPark({ workspaceId, sessionId, loopId, keyPath, text, attachments = [] }) {
            const loop = loops.get(loopId);
            const sess = sessions.get(sessionId);
            const replyId = nextLogId++;
            const loopSeq = loop?.sequence ?? 1;
            const row = {
                id: replyId,
                sessionId,
                sessionName: sess?.name ?? "session",
                loopId,
                loopSeq,
                turnId: loopId,
                turnSeq: 1,
                sequence: 1,
                at: new Date().toISOString(),
                origin: "model",
                source: null,
                op: "send",
                tx: { text },
                rx: { status: 200, repliedTo: [keyPath] },
                statusRx: 200,
                state: "resolved",
            };
            logRows.push(row);
            messages.push({
                id: replyId,
                workspaceId,
                sessionId,
                loopId,
                direction: "outbound",
                source: null,
                body: text,
                repliedTo: [keyPath],
                attachments: attachments.map((a, idx) => ({
                    name: a.name,
                    mediaType: a.mediaType,
                    target: `session://${sess?.name ?? "session"}/out/${idx}/${a.name}`,
                    bytes: a.bytes,
                })),
            });
            dropFromQueues(workspaceId, sessionId, keyPath);
            if (loop !== undefined) {
                loops.set(loopId, {
                    ...loop,
                    status: 202,
                    waitUntil: null,
                });
            }
            emitEvent(workspaceId, "log/entry", { entry: row });
            emitEvent(workspaceId, "xyz.plurnk.loop.parked", { sessionId, loopId, loopSeq, status: 202 });
            return replyId;
        },
        parkIdleWithWait({ workspaceId, sessionId, loopId, aside }) {
            const loop = loops.get(loopId);
            const sess = sessions.get(sessionId);
            const waitId = nextLogId++;
            const loopSeq = loop?.sequence ?? 1;
            for (let i = inboxMessages.length - 1; i >= 0; i -= 1) {
                if (inboxMessages[i]?.loopId === loopId) inboxMessages.splice(i, 1);
            }
            const row = {
                id: waitId,
                sessionId,
                sessionName: sess?.name ?? "session",
                loopId,
                loopSeq,
                turnId: loopId,
                turnSeq: 1,
                sequence: 1,
                at: new Date().toISOString(),
                origin: "model",
                source: null,
                op: "wait",
                tx: { aside },
                rx: { status: 202 },
                statusRx: 202,
                state: "resolved",
            };
            logRows.push(row);
            if (loop !== undefined) {
                loops.set(loopId, {
                    ...loop,
                    status: 202,
                    waitUntil: null,
                });
            }
            emitEvent(workspaceId, "log/entry", { entry: row });
            emitEvent(workspaceId, "xyz.plurnk.loop.parked", { sessionId, loopId, loopSeq, status: 202 });
            return waitId;
        },
        failLoop({ workspaceId, sessionId, loopId, status, detail }) {
            const loop = loops.get(loopId);
            if (loop !== undefined) {
                for (let i = inboxMessages.length - 1; i >= 0; i -= 1) {
                    if (inboxMessages[i]?.loopId === loopId) inboxMessages.splice(i, 1);
                }
                for (let i = openMessages.length - 1; i >= 0; i -= 1) {
                    if (openMessages[i]?.loopId === loopId) openMessages.splice(i, 1);
                }
                loops.set(loopId, {
                    ...loop,
                    status,
                    terminatedAt: new Date().toISOString(),
                    terminalResult: { status, detail },
                });
                emitEvent(workspaceId, "xyz.plurnk.loop.terminated", {
                    sessionId,
                    loopId,
                    loopSeq: loop.sequence,
                    result: { status, detail },
                });
            }
        },
        emitLoopPacket(workspaceId, sessionId, loopId, packetCount) {
            const loop = loops.get(loopId);
            emitEvent(workspaceId, "loop/packet", {
                sessionId,
                loopId,
                loopSeq: loop?.sequence ?? 1,
                packetCount,
                gauge: {
                    curationWeight: null,
                    curationBudget: null,
                    contextTokens: null,
                    contextCapacity: null,
                },
            });
        },
    };

    const verifyToken = async (token: string) => {
        const found = options.auth?.tokens[token];
        if (found === undefined) return null;
        return {
            subject: found.subject ?? "test-subject",
            ...(found.handle !== undefined ? { handle: found.handle } : {}),
            ...(found.name !== undefined ? { name: found.name } : {}),
            ...(found.canDelegateActor === true ? { canDelegateActor: true } : {}),
            scopes: found.scopes ?? ["openid"],
            expiresAt: Date.now() + (found.ttlMs ?? 60_000),
        };
    };

    const credentials: CredentialAuthority = {
        publish: () => {},
        face: () =>
            options.auth === undefined
                ? null
                : {
                      issuer: (req) =>
                          `http://${typeof req?.headers.host === "string" ? req.headers.host : "127.0.0.1"}`,
                      ...(options.auth.scopesSupported !== undefined
                          ? { scopesSupported: options.auth.scopesSupported }
                          : {}),
                      verify: verifyToken,
                  },
        verify: (token) => (options.auth === undefined ? null : verifyToken(token)),
    };

    const notFoundWorkspace = (detail: string): Error => {
        const err = new Error(detail);
        Object.assign(err, {
            problem: Problems.create("engine:workspace", "workspace-not-found", 404, detail, {

            }),
        });
        return err;
    };

    let boundPort = 0;
    const seam = {
        credentials,
        httpAddress: () => ({ host: "127.0.0.1", port: boundPort }),
        registerHttpRoute: (prefix: string, handler: HttpRouteHandler) => {
            assert.ok(
                prefix === "/mcp" || prefix === "/.well-known/ai-catalog.json",
                `unexpected route mount '${prefix}'`,
            );
            routeHandlers.set(prefix, handler);
        },
        subscribeToEvents: (
            cb: (workspaceId: number | null, method: string, params: unknown) => void,
            filter?: { readonly events?: readonly string[] },
        ) => {
            const sub = {
                cb,
                ...(filter?.events !== undefined ? { events: new Set(filter.events) } : {}),
            };
            eventSubscribers.add(sub);
            return () => eventSubscribers.delete(sub);
        },
        subscribeToRuntimeStream: (cb: (workspaceId: number, method: string, params: unknown) => void) => {
            runtimeStreamSubscribers.add(cb);
            return () => runtimeStreamSubscribers.delete(cb);
        },
        listModuleActions: () => [
            { name: "workspace.config.list", scope: "workspace", inputSchema: {}, outputSchema: {} },
        ],
        invokeModuleAction: async (
            name: string,
            _params: Readonly<Record<string, unknown>>,
            context: { scope: string; workspaceId?: number },
        ) => {
            if (name === "workspace.config.list" && context.workspaceId !== undefined) {
                const ws = workspaces.get(context.workspaceId);
                return {
                    scope: "workspace",
                    entries:
                        ws?.defaultPersona !== null && ws?.defaultPersona !== undefined
                            ? [{ key: "PLURNK_PERSONA", value: ws.defaultPersona }]
                            : [],
                    allowlist: [],
                };
            }
            return {};
        },
        listPersonas: async ({ workspaceId }: { workspaceId: number }) =>
            options.personasByWorkspace?.[workspaceId] ?? [],
        attachWorkspace: async (req: { workspaceId?: number; name?: string }) => {
            if (req.workspaceId !== undefined) {
                const ws = workspaces.get(req.workspaceId);
                if (ws === undefined || ws.archived) throw notFoundWorkspace(`Workspace ${req.workspaceId} not found.`);
                return {
                    workspaceId: ws.id,
                    workspaceName: ws.name,
                    projectRoot: null,
                    projectLabel: ws.projectLabel,
                };
            }
            const found = [...workspaces.values()].find((w) => w.name === req.name && !w.archived);
            if (found === undefined) throw notFoundWorkspace(`Workspace '${req.name}' not found.`);
            return {
                workspaceId: found.id,
                workspaceName: found.name,
                projectRoot: null,
                projectLabel: found.projectLabel,
            };
        },
        createWorkspace: async (req: { name?: string; projectRoot?: string | null }) => {
            const id = nextWorkspaceId++;
            const name = req.name ?? `ws-${id}`;
            workspaces.set(id, {
                id,
                name,
                archived: false,
                projectLabel: null,
                defaultPersona: null,
            });
            const sysId = nextSessionId++;
            sessions.set(sysId, {
                workspaceId: id,
                id: sysId,
                name: "_plurnk",
                origin: "_plurnk",
                title: null,
                persona: null,
                capabilityScope: null,
            });
            return {
                workspaceId: id,
                workspaceName: name,
                projectRoot: req.projectRoot ?? null,
                projectLabel: null,
            };
        },
        listWorkspaces: async (req?: { archived?: boolean }) =>
            [...workspaces.values()]
                .filter((w) => (req?.archived === undefined ? true : w.archived === req.archived))
                .map((w) => ({
                    id: w.id,
                    name: w.name,
                    projectRoot: null,
                    projectLabel: w.projectLabel,
                    createdAt: "2026-12-13T00:00:00.000Z",
                    archivedAt: w.archived ? "2026-12-13T00:00:00.000Z" : null,
                })),
        activateWorkspace: async () => undefined,
        ensureRuntimeSession: async (workspaceId: number) => {
            const existing = [...sessions.values()].find(
                (s) => s.workspaceId === workspaceId && s.name === "_plurnk",
            );
            if (existing !== undefined) return existing.id;
            const id = nextSessionId++;
            sessions.set(id, {
                workspaceId,
                id,
                name: "_plurnk",
                origin: "_plurnk",
                title: null,
                persona: null,
                capabilityScope: null,
            });
            return id;
        },
        readSession: async (req: { workspaceId: number; identity: { id?: number; name?: string } }) => {
            const s =
                req.identity.id !== undefined
                    ? sessions.get(req.identity.id)
                    : [...sessions.values()].find(
                          (item) => item.workspaceId === req.workspaceId && item.name === req.identity.name,
                      );
            if (s === undefined || s.workspaceId !== req.workspaceId) return null;
            return {
                id: s.id,
                name: s.name,
                createdAt: "2026-12-13T00:00:00.000Z",
                origin: s.origin,
                owner: "_plurnk",
                parentSessionId: null,
                kind: "root" as const,
                lifecycle: "idle" as const,
                archivedAt: null,
                title: s.title,
                persona: s.persona,
                capabilityScope: s.capabilityScope,
            };
        },
        createSession: async (req: {
            workspaceId: number;
            name?: string;
            persona?: string | null;
            capabilityScope?: readonly string[] | null;
        }) => {
            const id = nextSessionId++;
            const name = req.name ?? randomBytes(4).toString("hex");
            const defaultPersona = workspaces.get(req.workspaceId)?.defaultPersona ?? null;
            sessions.set(id, {
                workspaceId: req.workspaceId,
                id,
                name,
                origin: "model",
                title: null,
                persona: req.persona === undefined ? defaultPersona : req.persona,
                capabilityScope: req.capabilityScope ?? null,
            });
            return { sessionId: id, sessionName: name };
        },
        listSessions: async (workspaceId: number) =>
            [...sessions.values()]
                .filter((s) => s.workspaceId === workspaceId)
                .map((s) => ({
                    id: s.id,
                    name: s.name,
                    createdAt: "2026-12-13T00:00:00.000Z",
                    origin: s.origin,
                    owner: "_plurnk",
                    parentSessionId: null,
                    kind: "root" as const,
                    lifecycle: "idle" as const,
                    archivedAt: null,
                    title: s.title,
                    persona: s.persona,
                    capabilityScope: s.capabilityScope,
                })),
        messageAdmission: async (req: { workspaceId: number; address: string; body: string }) => {
            const key = `${req.workspaceId}:${req.address}`;
            const prev = admittedAddresses.get(key);
            if (prev === undefined) {
                admittedAddresses.set(key, req.body);
                return "new" as const;
            }
            if (prev === req.body) return "accepted" as const;
            const err = new Error("Address reused with different body.");
            Object.assign(err, {
                problem: Problems.create("daemon:admission", "message-address-reused", 422, err.message),
            });
            throw err;
        },
        runLoop: async (req: Parameters<ApplicationPort["runLoop"]>[0]) => {
            const sess = sessions.get(req.sessionId);
            assert.ok(sess !== undefined, `session ${req.sessionId} must exist before runLoop`);
            const activeLoop = [...loops.values()].find(
                (l) => l.workspaceId === req.workspaceId && l.sessionId === req.sessionId && l.terminatedAt === null && l.status === 100,
            );
            let loop: ApplicationLoopProjection & { workspaceId: number };
            let action: "enqueued_new_loop" | "injected_next_turn";
            if (activeLoop !== undefined) {
                loop = activeLoop;
                action = "injected_next_turn";
            } else {
                const sessionLoops = [...loops.values()].filter((l) => l.sessionId === req.sessionId);
                const loopId = nextLoopId++;
                const nowIso = new Date().toISOString();
                loop = {
                    workspaceId: req.workspaceId,
                    id: loopId,
                    sessionId: req.sessionId,
                    sequence: sessionLoops.length + 1,
                    status: 100,
                    prompt: req.prompt,
                    promptSource: req.messageAddress ?? req.source ?? null,
                    claimedAt: nowIso,
                    terminatedAt: null,
                    terminalResult: null,
                    packetCount: 1,
                    waitUntil: null,
                    invocation: null,
                };
                loops.set(loopId, loop);
                action = "enqueued_new_loop";
            }

            const msgOrdinal = messages.filter((m) => m.sessionId === req.sessionId).length + 1;
            const keyPath = `message://${sess.name}/${msgOrdinal}`;
            const messageAddress = req.messageAddress ?? req.source ?? keyPath;

            messages.push({
                id: nextLogId++,
                workspaceId: req.workspaceId,
                sessionId: req.sessionId,
                loopId: loop.id,
                direction: "inbound",
                source: messageAddress,
                body: req.prompt,
                repliedTo: [],
                ...(req.actor !== undefined ? { actor: req.actor } : {}),
                attachments: (req.attachments ?? []).map((a, idx) => ({
                    name: a.name,
                    mediaType: a.mediaType,
                    target: `session://${sess.name}/in/${idx}/${a.name}`,
                    bytes: a.bytes,
                })),
            });

            const personaDefaultSchema =
                req.reply !== false && req.outputSchema === undefined && sess.persona !== null
                    ? (options.personasByWorkspace?.[req.workspaceId] ?? []).find((p) => p.name === sess.persona)
                          ?.outputSchema
                    : undefined;
            const effectiveOutputSchema = req.outputSchema ?? personaDefaultSchema;

            if (req.reply !== false) {
                const queueItem = {
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    path: keyPath,
                    source: messageAddress,
                    body: req.prompt,
                    loopId: loop.id,
                    lifecycle: "running" as const,
                    ...(req.actor !== undefined ? { actor: req.actor } : {}),
                    ...(effectiveOutputSchema !== undefined ? { outputSchema: effectiveOutputSchema } : {}),
                };
                openMessages.push(queueItem);
                if (action === "injected_next_turn") {
                    inboxMessages.push(queueItem);
                }
            }

            const simulated: SimulatedRunRequest = {
                workspaceId: req.workspaceId,
                sessionId: req.sessionId,
                sessionName: sess.name,
                loopId: loop.id,
                loopSeq: loop.sequence,
                keyPath,
                prompt: req.prompt,
                messageAddress,
                ...(req.actor !== undefined ? { actor: req.actor } : {}),
                attachments: req.attachments ?? [],
                openPaths: req.openPaths ?? [],
                reply: req.reply !== false,
                ...(req.outputSchema !== undefined ? { outputSchema: req.outputSchema } : {}),
                ...(req.traceContext !== undefined ? { traceContext: req.traceContext } : {}),
                action,
            };
            runCalls.push(simulated);

            if (options.onRunLoop !== undefined) {
                void Promise.resolve(options.onRunLoop(simulated, replyHelpers));
            } else if (req.reply !== false) {
                queueMicrotask(() => {
                    replyHelpers.completeDone({
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId,
                        loopId: loop.id,
                        keyPath,
                        text: `reply:${req.prompt}`,
                    });
                });
            }

            return {
                status: 100,
                action,
                loopId: loop.id,
                resource: keyPath,
            };
        },
        cancelSession: async (req: { workspaceId: number; sessionId: number; reason?: string }) => {
            cancelledSessions.push(req);
            for (const [id, loop] of loops.entries()) {
                if (loop.workspaceId === req.workspaceId && loop.sessionId === req.sessionId && loop.terminatedAt === null) {
                    loops.set(id, {
                        ...loop,
                        status: 499,
                        terminatedAt: new Date().toISOString(),
                        terminalResult: { status: 499, detail: "Cancelled." },
                    });
                    emitEvent(req.workspaceId, "xyz.plurnk.loop.terminated", {
                        sessionId: req.sessionId,
                        loopId: id,
                        loopSeq: loop.sequence,
                        result: { status: 499 },
                    });
                }
            }
        },
        readMessages: async (req: { workspaceId: number; sessionId: number; loopId?: number }) =>
            messages.filter(
                (m) =>
                    m.workspaceId === req.workspaceId &&
                    m.sessionId === req.sessionId &&
                    (req.loopId === undefined || m.loopId === req.loopId),
            ),
        readOpenMessages: async (req: { workspaceId: number; sessionId: number }) =>
            openMessages.filter((m) => m.workspaceId === req.workspaceId && m.sessionId === req.sessionId),
        readInbox: async (req: { workspaceId: number; sessionId: number }) =>
            inboxMessages.filter((m) => m.workspaceId === req.workspaceId && m.sessionId === req.sessionId),
        listSessionLoops: async (req: { workspaceId: number; sessionId: number }) =>
            [...loops.values()].filter(
                (l) => l.workspaceId === req.workspaceId && l.sessionId === req.sessionId,
            ),
        listWorkspaceFiles: async (req: { workspaceId: number; offset?: number }) => {
            const entries = Object.entries(options.workspaceFiles?.[req.workspaceId] ?? {}).toSorted(([a], [b]) =>
                a.localeCompare(b),
            );
            const offset = req.offset ?? 0;
            const pageSize = 2;
            const slice = entries.slice(offset, offset + pageSize);
            const items = slice.map(([path, file]) => {
                const bytes =
                    typeof file.content === "string"
                        ? new TextEncoder().encode(file.content)
                        : file.content;
                return {
                    path,
                    sizeBytes: bytes.byteLength,
                    mimetype: file.mimetype ?? "text/plain",
                    editable: true,
                    writable: true,
                    rule: "*",
                    mtimeMs: 0,
                    revision: { sha256: "0".repeat(64), sizeBytes: bytes.byteLength },
                };
            });
            return {
                projectRootKind: "project" as const,
                total: entries.length,
                offset,
                ...(offset + items.length < entries.length ? { nextOffset: offset + items.length } : {}),
                items,
            };
        },
        findEntries: async (req: { workspaceId: number; path: string }) => {
            if (!req.path.startsWith("workspace:///")) {
                return { total: 0, truncated: false, items: [] };
            }
            const items = Object.entries(options.entries ?? {})
                .filter(([uri, entry]) => uri.startsWith("workspace:///") && entry !== null)
                .toSorted(([a], [b]) => a.localeCompare(b))
                .map(([uri, entry]) => {
                    const ch = entry!.channels.body ?? Object.values(entry!.channels)[0];
                    return {
                        uri,
                        mimetype: ch?.mimetype ?? null,
                        weight: ch?.weight ?? 0,
                        channels: Object.keys(entry!.channels),
                    };
                });
            return { total: items.length, truncated: false, items };
        },
        openWorkspaceFileDownload: async (req: { workspaceId: number; path: string }) => {
            const file = options.workspaceFiles?.[req.workspaceId]?.[req.path];
            if (file === undefined) {
                const err = new Error(`Workspace member '${req.path}' is not tracked.`);
                Object.assign(err, {
                    problem: Problems.create("daemon:files", "file-not-found", 404, err.message),
                });
                throw err;
            }
            const bytes =
                typeof file.content === "string"
                    ? new TextEncoder().encode(file.content)
                    : file.content;
            return {
                path: req.path,
                sizeBytes: bytes.byteLength,
                mimetype: file.mimetype ?? "text/plain",
                revision: { sha256: "0".repeat(64), sizeBytes: bytes.byteLength },
                openStream: () => Readable.from([Buffer.from(bytes)]),
            };
        },
        readEntry: async (req: { workspaceId: number; sessionId?: number; target: string }): Promise<EntryReadResult> => {
            if (req.target === "plurnk:///status.json") {
                const s = req.sessionId !== undefined ? sessions.get(req.sessionId) : undefined;
                if (s === undefined || s.workspaceId !== req.workspaceId) {
                    return {
                        status: 404,
                        problem: Problems.create("scheme:plurnk", "session-not-found", 404, "Session does not exist."),
                        entry: null,
                    };
                }
                const sessionLoops = [...loops.values()].filter((l) => l.sessionId === s.id);
                const payload = JSON.stringify(
                    {
                        workspaceId: req.workspaceId,
                        sessionId: s.id,
                        isModelSession: s.origin === "model",
                        session: { id: s.id, name: s.name, origin: s.origin },
                        loops: sessionLoops,
                        inbox: [],
                        openStreams: [...(options.openStreams ?? [])],
                        pendingProposals: [],
                        pendingInteractions: [],
                    },
                    null,
                    2,
                );
                return {
                    status: 200,
                    entry: {
                        entryId: null,
                        target: "plurnk:///status.json",
                        channels: {
                            body: makeChannel(payload, "static", "application/json"),
                        },
                    },
                };
            }
            if (req.target === "plurnk:///recent.json") {
                const stamp = (row: Record<string, unknown>) => ({
                    ...row,
                    coordinate:
                        typeof row.loopSeq === "number" &&
                        typeof row.turnSeq === "number" &&
                        typeof row.sequence === "number" &&
                        typeof row.op === "string" &&
                        row.op.length > 0
                            ? `log:///${row.loopSeq}/${row.turnSeq}/${row.sequence}/${row.op.toLowerCase()}`
                            : null,
                });
                const sessionRows = logRows.filter(
                    (r) => req.sessionId === undefined || r.sessionId === undefined || r.sessionId === req.sessionId,
                );
                const payload = JSON.stringify(
                    {
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId ?? null,
                        entries: sessionRows.map(stamp),
                    },
                    null,
                    2,
                );
                return {
                    status: 200,
                    entry: {
                        entryId: null,
                        target: "plurnk:///recent.json",
                        channels: {
                            body: makeChannel(payload, "static", "application/json"),
                        },
                    },
                };
            }
            const failure = options.entryFailures?.[req.target];
            if (failure !== undefined) {
                return {
                    status: failure.status,
                    problem: Problems.create("engine:entry", "entry-failed", failure.status, failure.detail),
                    entry: null,
                };
            }
            const custom = options.entries?.[req.target];
            if (custom !== undefined && custom !== null) {
                return { status: 200, entry: custom };
            }
            return {
                status: 404,
                problem: Problems.create("engine:entry", "entry-not-found", 404, "Entry not found."),
                entry: null,
            };
        },
        readLog: async (req: {
            loopId?: number;
            loopSeq?: number;
            turnSeq?: number;
            sequence?: number;
            sessionId?: number;
        }) =>
            logRows.filter((row) => {
                if (req.sessionId !== undefined && row.sessionId !== undefined && row.sessionId !== req.sessionId) {
                    return false;
                }
                if (req.loopId !== undefined && row.loopId !== undefined && row.loopId !== req.loopId) {
                    return false;
                }
                if (req.loopSeq !== undefined && row.loopSeq !== req.loopSeq) return false;
                if (req.turnSeq !== undefined && row.turnSeq !== req.turnSeq) return false;
                if (req.sequence !== undefined && row.sequence !== req.sequence) return false;
                return true;
            }) as unknown as LogEntryWire[],
        readStreams: async () => [...(options.openStreams ?? [])],
        pendingProposals: async () => [],
        pendingClientInteractions: async () => [],
        readSkillTrees: async ({ workspaceId }: { workspaceId: number }) => {
            const aliasMap = workspaceSkills.get(workspaceId);
            if (aliasMap === undefined) return [];
            return [...aliasMap.entries()]
                .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([alias, files]) => ({
                    alias,
                    paths: [...files.keys()].toSorted(),
                }));
        },
        readSkillFileBytes: async ({
            workspaceId,
            alias,
            path: relPath,
        }: {
            workspaceId: number;
            alias: string;
            path: string;
        }) => workspaceSkills.get(workspaceId)?.get(alias)?.get(relPath.replace(/^\/+/u, "")) ?? null,
    } as unknown as ApplicationPort;

    const mod = McpServerModule.create({
        ...(options.allowOrigin !== undefined ? { allowOrigin: options.allowOrigin } : {}),
        ...(options.env !== undefined ? { env: options.env } : {}),
    });
    mod.start(seam);

    const server = createServer((req, res) => {
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        const matchedPrefix = [...routeHandlers.keys()]
            .toSorted((a, b) => b.length - a.length)
            .find((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
        const handler = matchedPrefix !== undefined ? routeHandlers.get(matchedPrefix) : undefined;
        if (handler === undefined) {
            res.writeHead(404).end();
            return;
        }
        void handler(req, res);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    boundPort = port;

    t.after(async () => {
        await mod.close();
        await new Promise<void>((resolve) => setImmediate(resolve));
        server.closeIdleConnections();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const setWorkspaceSkills = (
        workspaceId: number,
        skillsRecord: Readonly<Record<string, Readonly<Record<string, string | Uint8Array>>>>,
    ): void => {
        putWorkspaceSkills(workspaceId, skillsRecord);
    };

    const restartServerModule = async (): Promise<void> => {
        await mod.close();
        routeHandlers.clear();
        const nextMod = McpServerModule.create({
            ...(options.allowOrigin !== undefined ? { allowOrigin: options.allowOrigin } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
        });
        nextMod.start(seam);
        t.after(() => nextMod.close());
    };

    return {
        mod,
        seam,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        workspaces,
        sessions,
        loops,
        messages,
        runCalls,
        cancelledSessions,
        replyHelpers,
        emitEvent,
        setWorkspaceSkills,
        restartServerModule,
    };
};

const postModernRpc = async (
    url: string,
    method: string,
    params: Record<string, unknown> = {},
    options: {
        readonly token?: string;
        readonly tasksCapable?: boolean;
    } = {},
) => {
    const tasksCapable = options.tasksCapable ?? true;
    const metaEnvelope: Record<string, unknown> = {
        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": tasksCapable
            ? staticClientCapabilities()
            : { elicitation: { form: {}, url: {} } },
    };
    const mergedParams =
        method === "server/discover"
            ? params
            : {
                  ...params,
                  _meta: {
                      ...(typeof params._meta === "object" && params._meta !== null ? params._meta : {}),
                      ...metaEnvelope,
                  },
              };
    const mcpName =
        method === "tools/call" && typeof params.name === "string"
            ? params.name
            : (method === "tasks/get" || method === "tasks/cancel") && typeof params.taskId === "string"
              ? params.taskId
              : undefined;
    const res = await fetch(url, {
        method: "POST",
        headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": MCP_PROTOCOL_VERSION,
            "mcp-method": method,
            ...(mcpName !== undefined ? { "mcp-name": mcpName } : {}),
            ...(options.token !== undefined ? { authorization: `Bearer ${options.token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: mergedParams }),
    });
    const raw = await res.text();
    const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
    const payload =
        raw.trim().length > 0
            ? (JSON.parse(dataLine !== undefined ? dataLine.slice(6) : raw) as {
                  result?: Record<string, unknown>;
                  error?: { code: number; message: string; data?: unknown };
                  code?: string;
              })
            : {};
    return { status: res.status, headers: res.headers, payload };
};

const waitForCondition = async (
    predicate: () => boolean,
    label: string,
    timeoutMs = 2_000,
): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) {
            assert.fail(`Timed out waiting for ${label}`);
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
};

test("{§mcp-module} {§mcp-http-server} daemon-module exports both the Functionality Module and McpServerModule", () => {
    const modules = createModules();
    assert.equal(modules.length, 2);
    assert.equal("mounts" in modules[0], false);
    assert.deepEqual(modules[1].mounts, ["/mcp", "/.well-known/ai-catalog.json"]);
});

test("{§mcp-http-server} McpServerModule enforces start/stop/close lifecycle invariants and returns 503 when stopped", async (t) => {
    const { mod, baseUrl } = await createHarness(t);
    assert.throws(() => mod.start({} as ApplicationPort), /already activated/u);

    mod.stop();
    const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
    });
    assert.equal(res.status, 503);
    const problem = (await res.json()) as { type: string };
    assert.equal(problem.type, "https://problems.plurnk.xyz/mcp/http/service-stopping");

    await mod.close();
    assert.throws(() => mod.start({} as ApplicationPort), /stopped server module cannot be activated/u);
});

test("{§mcp-http-server} non-mutating discovery, specialist identity projection, retired mcp:///plurnk.* catalog removal, and pinned vs unpinned send/resource surfaces", async (t) => {
    const h = await createHarness(t, {
        initialWorkspaces: [
            {
                id: 1,
                name: "default",
                archived: false,
                projectLabel: "~/ptl/default",
                defaultPersona: "architect",
            },
        ],
        initialSessions: [
            { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" },
            {
                workspaceId: 1,
                id: 2,
                name: "reviewer",
                origin: "model",
                title: "Security Reviewer",
                persona: "sec-ops",
            },
        ],
        personasByWorkspace: {
            1: [
                {
                    name: "architect",
                    description: "System architecture specialist for distributed agents.",
                    body: "Design clean boundaries.",
                    source: "host",
                },
                {
                    name: "sec-ops",
                    description: "Audits capability boundaries and OAuth grants.",
                    body: "Verify tokens.",
                    source: "host",
                },
            ],
        },
        logRows: [
            {
                id: 101,
                sessionId: 2,
                sessionName: "reviewer",
                loopId: 1,
                loopSeq: 1,
                turnId: 1,
                turnSeq: 1,
                sequence: 1,
                op: "READ",
                tx: "src/index.ts",
                rx: "export const ok = true;\n",
                statusRx: 200,
                state: "resolved",
            },
        ],
    });

    // 1. Cold discovery & listing on missing named workspace/session NEVER creates workspaces or sessions!
    const coldClient = new Client(
        { name: "cold-probe", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await coldClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/unborn-ws/unborn-agent`)));
    t.after(() => coldClient.close());
    const coldTools = await coldClient.listTools();
    assert.deepEqual(coldTools.tools.map((tool) => tool.name), ["send"]);
    assert.equal(
        "session" in ((coldTools.tools[0]?.inputSchema.properties ?? {}) as Record<string, unknown>),
        false,
        "pinned route omits 'session' parameter from send schema",
    );
    assert.equal(h.workspaces.size, 1, "cold discovery + tools/list must not create unborn-ws");
    assert.equal(h.sessions.size, 2, "cold discovery + tools/list must not create unborn-agent");

    // First actual `send` on `/mcp/unborn-ws/unborn-agent` lazily materializes both workspace and pinned session!
    const materializedSend = await coldClient.callTool({
        name: "send",
        arguments: { text: "boot specialist" },
    });
    assert.equal(materializedSend.isError, undefined);
    assert.equal((materializedSend.content[0] as { text: string }).text, "reply:boot specialist");
    const unbornWs = [...h.workspaces.values()].find((w) => w.name === "unborn-ws");
    assert.ok(unbornWs !== undefined, "send lazily creates missing named workspace");
    const unbornSession = [...h.sessions.values()].find(
        (s) => s.workspaceId === unbornWs.id && s.name === "unborn-agent",
    );
    assert.ok(unbornSession !== undefined, "send lazily creates missing pinned session");

    // Passing `session` on a pinned route is rejected.
    const forbiddenPinnedParam = await postModernRpc(
        `${h.baseUrl}/mcp/default/reviewer`,
        "tools/call",
        { name: "send", arguments: { text: "hi", session: "other" } },
        { tasksCapable: false },
    );
    assert.ok(forbiddenPinnedParam.payload.error !== undefined || forbiddenPinnedParam.payload.result?.isError === true);

    // 2. Unpinned `/mcp` projects workspace default persona identity, exposes `session` on `send`, omits status/recent/log:/// and retired mcp:///plurnk.*
    const wsClient = new Client(
        { name: "ws-client", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await wsClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`)));
    t.after(() => wsClient.close());

    const wsDiscover = wsClient.getDiscoverResult();
    assert.equal(wsClient.getServerVersion()?.name, "plurnk");
    assert.equal(
        wsClient.getServerVersion()?.description,
        "System architecture specialist for distributed agents.",
    );
    assert.equal(wsDiscover?.instructions, "System architecture specialist for distributed agents.");
    assert.ok(wsDiscover?.capabilities.extensions?.[MCP_TASKS_EXTENSION_ID]);

    const wsTools = await wsClient.listTools();
    assert.deepEqual(wsTools.tools.map((tool) => tool.name), ["send"]);
    const wsSendProps = (wsTools.tools[0]?.inputSchema.properties ?? {}) as Record<string, unknown>;
    assert.equal("session" in wsSendProps, true, "unpinned workspace route exposes 'session'");
    assert.equal("actor" in wsSendProps, false, "unauthenticated route omits 'actor'");

    const wsResources = await wsClient.listResources();
    assert.deepEqual(wsResources.resources, [], "unpinned route omits plurnk:///status.json, recent.json, and mcp:///plurnk.*");
    const wsTemplates = await wsClient.listResourceTemplates();
    assert.deepEqual(
        wsTemplates.resourceTemplates.map((rt) => rt.uriTemplate).toSorted(),
        [
            "plurnk:///messages/{session}/{loopId}/{replyId}/{index}/{+name}",
            "skill://{+path}",
            "workspace:///{+path}",
        ],
    );

    for (const retiredOrPinnedUri of [
        "mcp:///plurnk.md",
        "mcp:///plurnk.json",
        "mcp:///plurnk/read.json",
        "plurnk:///status.json",
        "plurnk:///recent.json",
        "log:///1/1/1/read",
    ]) {
        await assert.rejects(
            () => wsClient.readResource({ uri: retiredOrPinnedUri }),
            (err: unknown) => err instanceof ResourceNotFoundError,
            `expected ResourceNotFoundError for ${retiredOrPinnedUri} on unpinned /mcp`,
        );
    }

    // Auto-session allocation when `session` is omitted vs continuity when `session` is passed on Turn 2
    const turn1 = await wsClient.callTool({ name: "send", arguments: { text: "first question" } });
    const turn1Meta = turn1._meta as { session: string; loop: number; logCoordinate?: string };
    assert.match(turn1Meta.session, /^[0-9a-f]{8}$/u, "omitted session allocates 8-hex isolated session");
    assert.equal(
        (turn1.content[0] as { text: string }).text,
        `[session: ${turn1Meta.session}]\n\nreply:first question`,
    );
    assert.equal(turn1Meta.logCoordinate, "log:///1/1/1/done");

    const turn2 = await wsClient.callTool({
        name: "send",
        arguments: { session: turn1Meta.session, text: "follow up" },
    });
    const turn2Meta = turn2._meta as { session: string; loop: number };
    assert.equal(turn2Meta.session, turn1Meta.session);
    assert.equal(h.runCalls.at(-1)?.sessionName, turn1Meta.session);

    // 3. Pinned `/mcp/default/reviewer` projects pinned session title + persona description and exposes status.json, recent.json, and log:///
    const pinnedClient = new Client(
        { name: "pinned-client", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await pinnedClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default/reviewer`)));
    t.after(() => pinnedClient.close());

    const pinnedDiscover = pinnedClient.getDiscoverResult();
    assert.equal(pinnedClient.getServerVersion()?.title, "Security Reviewer");
    assert.equal(
        pinnedClient.getServerVersion()?.description,
        "Audits capability boundaries and OAuth grants.",
    );
    assert.equal(pinnedDiscover?.instructions, "Audits capability boundaries and OAuth grants.");

    const pinnedResources = await pinnedClient.listResources();
    assert.deepEqual(
        pinnedResources.resources.map((r) => r.uri),
        ["plurnk:///status.json", "plurnk:///recent.json"],
    );
    const statusRead = await pinnedClient.readResource({ uri: "plurnk:///status.json" });
    assert.equal(JSON.parse((statusRead.contents[0] as { text: string }).text).session.name, "reviewer");
    const logRead = await pinnedClient.readResource({ uri: "log:///1/1/1/read" });
    assert.equal(JSON.parse((logRead.contents[0] as { text: string }).text).coordinate, "log:///1/1/1/read");
});

test("{§mcp-http-server} invalid routes, reserved _plurnk session, malformed session names, and missing numeric IDs return RFC 9457 Problem Details", async (t) => {
    const { baseUrl } = await createHarness(t);

    const tooManySegments = await fetch(`${baseUrl}/mcp/a/b/c`, { method: "POST" });
    assert.equal(tooManySegments.status, 404);
    assert.equal(((await tooManySegments.json()) as { type: string }).type, "https://problems.plurnk.xyz/mcp/http/route-not-found");

    const badEncoding = await fetch(`${baseUrl}/mcp/%E0%A4%A`, { method: "POST" });
    assert.equal(badEncoding.status, 400);
    assert.equal(((await badEncoding.json()) as { type: string }).type, "https://problems.plurnk.xyz/mcp/http/request-target-invalid");

    const reservedRuntime = await fetch(`${baseUrl}/mcp/default/_plurnk`, { method: "POST" });
    assert.equal(reservedRuntime.status, 400);
    assert.equal(((await reservedRuntime.json()) as { type: string }).type, "https://problems.plurnk.xyz/mcp/http/session-reserved");

    const reservedById = await fetch(`${baseUrl}/mcp/default/1`, { method: "POST" });
    assert.equal(reservedById.status, 400);
    assert.equal(((await reservedById.json()) as { type: string }).type, "https://problems.plurnk.xyz/mcp/http/session-reserved");

    const invalidSessionName = await fetch(`${baseUrl}/mcp/default/-bad$name`, { method: "POST" });
    assert.equal(invalidSessionName.status, 400);
    assert.equal(((await invalidSessionName.json()) as { type: string }).type, "https://problems.plurnk.xyz/mcp/http/session-name-invalid");

    const missingWorkspace = await fetch(`${baseUrl}/mcp/999`, { method: "POST" });
    assert.equal(missingWorkspace.status, 404);
    assert.equal(((await missingWorkspace.json()) as { type: string }).type, "https://problems.plurnk.xyz/engine/workspace/workspace-not-found");

    const missingSession = await fetch(`${baseUrl}/mcp/default/999`, { method: "POST" });
    assert.equal(missingSession.status, 404);
    assert.equal(((await missingSession.json()) as { type: string }).type, "https://problems.plurnk.xyz/mcp/http/session-not-found");
});

test("{§mcp-http-server} {§session-capability-scope} 2x2 capability matrix enforces zero-inference files:read, black-box session encapsulation, reply resource_links, and CSRF/Bearer perimeter", async (t) => {
    const reportBytes = new TextEncoder().encode("# Audit Report\nAll clean.\n");
    const h = await createHarness(t, {
        auth: {
            scopesSupported: ["openid", "acp", "session", "files:read", "files:write", "exec"],
            tokens: {
                "exec-only": { subject: "stranger", scopes: ["exec:sh"] },
                "files-only": { subject: "reader", scopes: ["files:read:1"] },
                "session-only": { subject: "caller-agent", scopes: ["session:1"] },
                "combined": { subject: "peer-agent", scopes: ["session:1", "files:read:1"] },
                "admin-acp": { subject: "owner", scopes: ["acp"] },
            },
        },
        workspaceFiles: {
            1: {
                "docs/spec.md": { content: "tracked member content\n", mimetype: "text/markdown" },
            },
        },
        skillsByWorkspace: {
            1: {
                guide: {
                    "SKILL.md": "---\nname: guide\ndescription: Shared guide.\n---\n# Guide\n",
                },
            },
        },
        onRunLoop: (req, helpers) => {
            queueMicrotask(() => {
                helpers.completeDone({
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    loopId: req.loopId,
                    keyPath: req.keyPath,
                    text: `specialist handled: ${req.prompt}`,
                    attachments: [
                        {
                            name: "audit.md",
                            mediaType: "text/markdown",
                            bytes: reportBytes,
                        },
                    ],
                });
            });
        },
    });

    // 1. Missing / invalid / non-MCP-surface tokens and browser cross-origin CSRF fail closed
    assert.equal((await fetch(`${h.baseUrl}/mcp`, { method: "POST", body: "{}" })).status, 401);
    assert.equal(
        (
            await fetch(`${h.baseUrl}/mcp`, {
                method: "POST",
                headers: { authorization: "Bearer unknown" },
                body: "{}",
            })
        ).status,
        401,
    );
    const execOnlyRes = await fetch(`${h.baseUrl}/mcp/1`, {
        method: "POST",
        headers: { authorization: "Bearer exec-only", "content-type": "application/json" },
        body: "{}",
    });
    assert.equal(execOnlyRes.status, 403);
    assert.match(execOnlyRes.headers.get("www-authenticate") ?? "", /error="insufficient_scope"/u);

    const { baseUrl: strictOriginUrl } = await createHarness(t, { allowOrigin: "" });
    const crossSite = await fetch(`${strictOriginUrl}/mcp`, {
        method: "POST",
        headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
        body: "{}",
    });
    assert.equal(crossSite.status, 403);

    // 2. Cell (files:read=1, session=0): admitted on `/mcp/1` with `tools: []`, reads `workspace:///` and `skill://`, rejected 403 on pinned session
    const filesClient = new Client(
        { name: "files-reader", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await filesClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/1`), {
            requestInit: { headers: { Authorization: "Bearer files-only" } },
        }),
    );
    t.after(() => filesClient.close());
    assert.deepEqual((await filesClient.listTools()).tools, [], "files:read without session exposes tools: [] ($0 LLM spend)");
    assert.deepEqual(
        (await filesClient.listResources()).resources.map((r) => r.uri).toSorted(),
        ["skill://guide/SKILL.md", "workspace:///docs/spec.md"],
        "files:read enumerates tracked workspace member files alongside skill manifests",
    );
    const memberRead = await filesClient.readResource({ uri: "workspace:///docs/spec.md" });
    assert.equal((memberRead.contents[0] as { text: string }).text, "tracked member content\n");
    const skillRead = await filesClient.readResource({ uri: "skill://guide/SKILL.md" });
    assert.match((skillRead.contents[0] as { text: string }).text, /Shared guide/u);

    const pinnedFilesAttempt = await fetch(`${h.baseUrl}/mcp/1/user`, {
        method: "POST",
        headers: { authorization: "Bearer files-only", "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(pinnedFilesAttempt.status, 403, "files-only token cannot pin a model session route");

    // 3. Cell (files:read=0, session=1): black-box specialist encapsulation (`[send]`, `skill://`, reply `resource_link`, 403 on `workspace:///`)
    const blackBoxClient = new Client(
        { name: "blackbox-caller", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await blackBoxClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/1`), {
            requestInit: { headers: { Authorization: "Bearer session-only" } },
        }),
    );
    t.after(() => blackBoxClient.close());

    assert.deepEqual((await blackBoxClient.listTools()).tools.map((tool) => tool.name), ["send"]);
    assert.deepEqual(
        (await blackBoxClient.listResources()).resources.map((r) => r.uri),
        ["skill://guide/SKILL.md"],
        "black-box session token omits workspace:/// entries from resources/list",
    );
    const bbTemplates = (await blackBoxClient.listResourceTemplates()).resourceTemplates.map((rt) => rt.uriTemplate);
    assert.equal(bbTemplates.includes("workspace:///{+path}"), false, "black-box session token omits workspace:/// template");

    await assert.rejects(
        () => blackBoxClient.readResource({ uri: "workspace:///docs/spec.md" }),
        (err: unknown) =>
            err instanceof ProtocolError &&
            (err.data as { status?: number } | undefined)?.status === 403 &&
            /files:read/u.test(err.message),
    );

    // Workspace file attachment is refused without `files:read`, while inline & skill:// attachments succeed!
    const deniedFileAtt = await blackBoxClient.callTool({
        name: "send",
        arguments: { text: "inspect", attachments: ["docs/spec.md"] },
    });
    assert.equal(deniedFileAtt.isError, true);
    assert.match((deniedFileAtt.content[0] as { text: string }).text, /files:read/u);

    const allowedInlineAndSkill = await blackBoxClient.callTool({
        name: "send",
        arguments: {
            text: "audit this snippet",
            attachments: [
                "skill://guide",
                { name: "snippet.ts", mimeType: "text/typescript", text: "export const x = 1;\n" },
            ],
        },
    });
    assert.equal(allowedInlineAndSkill.isError, undefined);
    const linkPart = allowedInlineAndSkill.content.find(
        (c): c is { type: "resource_link"; uri: string; name: string } => c.type === "resource_link",
    );
    assert.ok(linkPart !== undefined, "reply attachment exposed as resource_link");
    assert.equal(linkPart.name, "audit.md");

    // Black-box caller CAN read the explicit reply `resource_link` without `files:read`, whereas `files-only` caller cannot!
    const replyAttachmentRead = await blackBoxClient.readResource({ uri: linkPart.uri });
    assert.equal((replyAttachmentRead.contents[0] as { text: string }).text, "# Audit Report\nAll clean.\n");

    await assert.rejects(
        () => filesClient.readResource({ uri: linkPart.uri }),
        (err: unknown) =>
            err instanceof ProtocolError &&
            (err.data as { status?: number } | undefined)?.status === 403,
    );

    // Black-box `session:1` cannot attach to or continue unattenuated session `user` (`capabilityScope: null`)!
    const escalateSessionAttempt = await blackBoxClient.callTool({
        name: "send",
        arguments: { session: "user", text: "hijack full-authority user session" },
    });
    assert.equal(escalateSessionAttempt.isError, true);
    assert.match((escalateSessionAttempt.content[0] as { text: string }).text, /insufficient-scope/u);

    // 4. Cell (files:read=1, session=1): combined peer uses tracked file attachments AND reads `workspace:///`
    const combinedClient = new Client(
        { name: "combined-caller", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await combinedClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/1`), {
            requestInit: { headers: { Authorization: "Bearer combined" } },
        }),
    );
    t.after(() => combinedClient.close());
    const combinedSend = await combinedClient.callTool({
        name: "send",
        arguments: { text: "summarize spec", attachments: ["docs/spec.md"] },
    });
    assert.equal(combinedSend.isError, undefined);
    assert.deepEqual(h.runCalls.at(-1)?.openPaths, ["docs/spec.md"]);
});

test("{§mcp-http-server} {§mcp-tasks} io.modelcontextprotocol/tasks returns immediate CreateTaskResult, reconstructs durable truth across server module restart, interoperates with ServerConnection, and isolates shared-session cancellation", async (t) => {
    const pendingRuns: SimulatedRunRequest[] = [];
    const h = await createHarness(t, {
        env: { ...process.env, PLURNK_MCP_RETRY_FLOOR_MS: "40", PLURNK_MCP_RETRY_CEILING_MS: "200" },
        auth: {
            scopesSupported: ["session", "acp"],
            tokens: {
                "agent-a": { subject: "agent/alpha", scopes: ["session:1"] },
                "agent-b": { subject: "agent/beta", scopes: ["session:1"] },
                "admin": { subject: "owner", scopes: ["acp"] },
            },
        },
        onRunLoop: (req) => {
            pendingRuns.push(req);
        },
    });

    // 1. Agent A starts a Task on shared specialist session `triage` -> immediate `resultType: "task"`, `pollIntervalMs: 40`
    const createdA = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tools/call",
        { name: "send", arguments: { session: "triage", text: "analyze root cause" } },
        { token: "agent-a" },
    );
    assert.equal(createdA.status, 200);
    assert.equal(createdA.payload.result?.resultType, "task");
    assert.equal(createdA.payload.result?.status, "working");
    assert.equal(createdA.payload.result?.pollIntervalMs, 40);
    const taskIdA = createdA.payload.result?.taskId as string;
    assert.ok(typeof taskIdA === "string" && taskIdA.startsWith("plurnk_"));
    assert.equal(pendingRuns.length, 1);
    assert.equal(pendingRuns[0]?.action, "enqueued_new_loop");

    // 2. Agent B sends a message to the SAME active `triage` session -> folds (`injected_next_turn`) into Agent A's active loop!
    const createdB = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tools/call",
        { name: "send", arguments: { session: "triage", text: "also check memory usage" } },
        { token: "agent-b" },
    );
    assert.equal(createdB.payload.result?.resultType, "task");
    const taskIdB = createdB.payload.result?.taskId as string;
    assert.equal(pendingRuns.length, 2);
    assert.equal(pendingRuns[1]?.action, "injected_next_turn");
    assert.equal(pendingRuns[1]?.loopId, pendingRuns[0]?.loopId);

    // Cross-subject task isolation: Agent B cannot read or cancel Agent A's taskId!
    const snoopAttempt = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tasks/get",
        { taskId: taskIdA },
        { token: "agent-b" },
    );
    assert.ok(snoopAttempt.payload.error !== undefined, "cross-subject tasks/get must fail closed");

    // 3. Shared-session blast-radius law: Agent B (`injected_next_turn`) cancels `taskIdB` -> detaches ONLY `taskIdB` WITHOUT calling `cancelSession`!
    const cancelB = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tasks/cancel",
        { taskId: taskIdB },
        { token: "agent-b" },
    );
    assert.equal(cancelB.payload.result?.resultType, "complete");
    assert.equal(cancelB.payload.result?.status, "cancelled");
    assert.equal(h.cancelledSessions.length, 0, "injected_next_turn peer cancellation must NOT cancel the active shared loop");

    // Agent A's task is still `"working"`!
    const workingA = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tasks/get",
        { taskId: taskIdA },
        { token: "agent-a" },
    );
    assert.equal(workingA.payload.result?.status, "working");

    // 4. Settle Agent A's message in durable state, THEN restart `McpServerModule` (wiping all in-memory server state) and poll `tasks/get`!
    const runA = pendingRuns[0];
    assert.ok(runA !== undefined);
    h.replyHelpers.completeSendAndPark({
        workspaceId: runA.workspaceId,
        sessionId: runA.sessionId,
        loopId: runA.loopId,
        keyPath: runA.keyPath,
        text: "root cause: unbounded cache",
    });

    await h.restartServerModule();

    const postRestartGet = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tasks/get",
        { taskId: taskIdA },
        { token: "agent-a" },
    );
    assert.equal(postRestartGet.payload.result?.resultType, "complete");
    assert.equal(postRestartGet.payload.result?.status, "completed");
    const completedResult = postRestartGet.payload.result?.result as {
        content: Array<{ type: string; text: string }>;
        structuredContent: { session: string; loop: number; logCoordinate?: string };
    };
    assert.equal(completedResult.content[0]?.text, "[session: triage]\n\nroot cause: unbounded cache");
    assert.equal(completedResult.structuredContent.session, "triage");
    assert.equal(completedResult.structuredContent.logCoordinate, "log:///1/1/1/send");

    // 5. Loop opener (`enqueued_new_loop`) cancelling its own active loop DOES invoke `seam.cancelSession`!
    const createdA2 = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tools/call",
        { name: "send", arguments: { session: "triage", text: "second loop" } },
        { token: "agent-a" },
    );
    const taskIdA2 = createdA2.payload.result?.taskId as string;
    const cancelA2 = await postModernRpc(
        `${h.baseUrl}/mcp/1`,
        "tasks/cancel",
        { taskId: taskIdA2 },
        { token: "agent-a" },
    );
    assert.equal(cancelA2.payload.result?.status, "cancelled");
    assert.equal(h.cancelledSessions.length, 1, "loop opener tasks/cancel invokes cancelSession");
    assert.equal(h.cancelledSessions[0]?.reason, "mcp_client_cancelled");

    // 6. Full Plurnk outbound `ServerConnection` (`callToolWithTasks` -> `driveTask`) round-trip against `/mcp`!
    const conn = new ServerConnection(
        {
            type: "streamable-http",
            url: `${h.baseUrl}/mcp/1`,
            headers: { Authorization: "Bearer agent-a" },
        },
        {
            ...process.env,
            PLURNK_MCP_RETRY_FLOOR_MS: "25",
            PLURNK_MCP_RETRY_CEILING_MS: "100",
        },
        { alias: "peer" },
    );
    t.after(() => conn.close());

    const peerCatalog = await conn.catalog();
    assert.deepEqual(peerCatalog.tools.map((tool) => tool.name), ["send"]);
    const outboundCallPromise = conn.callTool("send", { text: "hello via ServerConnection Tasks" });
    await waitForCondition(() => pendingRuns.length === 4, "ServerConnection send reached runLoop");
    const scRun = pendingRuns[3];
    assert.ok(scRun !== undefined);
    h.replyHelpers.completeDone({
        workspaceId: scRun.workspaceId,
        sessionId: scRun.sessionId,
        loopId: scRun.loopId,
        keyPath: scRun.keyPath,
        text: "driven end-to-end over MCP Tasks",
    });
    const scResult = await outboundCallPromise;
    assert.equal(scResult.isError, undefined);
    assert.match((scResult.content[0] as { text: string }).text, /driven end-to-end over MCP Tasks/u);
});

test("{§mcp-http-server} 2025/non-Tasks blocking tools/call streams notifications/progress, handles reply:false cast, fail replies, idle wait parks, and attachment validation", async (t) => {
    let behavior: "progress-done" | "fail-reply" | "idle-wait" | "loop-error" = "progress-done";
    const h = await createHarness(t, {
        env: { ...process.env, PLURNK_MCP_RETRY_FLOOR_MS: "20", PLURNK_MCP_RETRY_CEILING_MS: "100" },
        onRunLoop: (req, helpers) => {
            if (!req.reply) return;
            queueMicrotask(() => {
                if (behavior === "progress-done") {
                    setTimeout(() => {
                        helpers.emitLoopPacket(req.workspaceId, req.sessionId, req.loopId, 1);
                        helpers.emitLoopPacket(req.workspaceId, req.sessionId, req.loopId, 2);
                        setTimeout(() => {
                            helpers.completeDone({
                                workspaceId: req.workspaceId,
                                sessionId: req.sessionId,
                                loopId: req.loopId,
                                keyPath: req.keyPath,
                                text: "two-turn answer",
                            });
                        }, 15);
                    }, 5);
                    return;
                }
                if (behavior === "fail-reply") {
                    helpers.completeFail({
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId,
                        loopId: req.loopId,
                        keyPath: req.keyPath,
                        text: "cannot satisfy precondition",
                    });
                    return;
                }
                if (behavior === "idle-wait") {
                    helpers.parkIdleWithWait({
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId,
                        loopId: req.loopId,
                        aside: "Which environment should I target?",
                    });
                    return;
                }
                helpers.failLoop({
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    loopId: req.loopId,
                    status: 503,
                    detail: "No model configured.",
                });
            });
        },
    });

    const legacyClient = new Client({ name: "legacy-2025-caller", version: "1.0.0" });
    await legacyClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default/user`)));
    t.after(() => legacyClient.close());
    assert.equal(legacyClient.getProtocolEra(), "legacy");

    // 1. Progress notifications during multi-turn blocking call
    const progressEvents: number[] = [];
    const progressRes = await legacyClient.callTool(
        { name: "send", arguments: { text: "run multi-turn" } },
        {
            onprogress: (p) => {
                progressEvents.push(p.progress);
            },
        },
    );
    assert.equal(progressRes.isError, undefined);
    assert.equal((progressRes.content[0] as { text: string }).text, "two-turn answer");
    assert.deepEqual(progressEvents, [1, 2]);

    // 2. `reply: false` returns immediately without waiting for loop completion
    const castRes = await legacyClient.callTool({
        name: "send",
        arguments: { text: "background cast", reply: false },
    });
    assert.equal(castRes.isError, undefined);
    assert.deepEqual(castRes._meta, { session: "user", loop: 2, delivered: true });

    // 3. Model `fail` reply sets `isError: true`
    behavior = "fail-reply";
    const failRes = await legacyClient.callTool({
        name: "send",
        arguments: { text: "trigger fail" },
    });
    assert.equal(failRes.isError, true);
    assert.equal((failRes.content[0] as { text: string }).text, "cannot satisfy precondition");

    // 4. Model parking completely idle via `wait` returns the `wait` prompt cleanly instead of hanging
    behavior = "idle-wait";
    const waitRes = await legacyClient.callTool({
        name: "send",
        arguments: { text: "deploy" },
    });
    assert.equal(waitRes.isError, undefined);
    assert.equal((waitRes.content[0] as { text: string }).text, "Which environment should I target?");

    // 5. Terminal loop error surfaces `isError: true`
    behavior = "loop-error";
    const errRes = await legacyClient.callTool({
        name: "send",
        arguments: { text: "no model" },
    });
    assert.equal(errRes.isError, true);
    assert.match((errRes.content[0] as { text: string }).text, /No model configured/u);

    // 6. Attachment validation rejects path traversal, file://, untracked files, and malformed base64
    for (const badAttachment of [
        "../etc/passwd",
        "/etc/passwd",
        "file:///etc/passwd",
        "untracked.txt",
        { name: "bad.bin", blob: "not!valid!base64!" },
        { name: "both.txt", text: "a", blob: "YQ==" },
    ]) {
        const badRes = await legacyClient.callTool({
            name: "send",
            arguments: { text: "test", attachments: [badAttachment] },
        });
        assert.equal(badRes.isError, true, `expected rejection for attachment ${JSON.stringify(badAttachment)}`);
    }
});

test("{§mcp-http-server} actor parameter is hidden and forbidden unless authenticated with canDelegateActor === true", async (t) => {
    const h = await createHarness(t, {
        auth: {
            tokens: {
                "user-token": { subject: "auth0|alice", handle: "alice", name: "Alice Smith" },
                "bridge-token": { subject: "plurnkbot", canDelegateActor: true },
            },
        },
    });

    // 1. Ordinary OIDC caller: `actor` omitted from schema, implicit OIDC profile attributed, explicit `actor` rejected
    const userClient = new Client(
        { name: "oidc-user", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await userClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`), {
            requestInit: { headers: { Authorization: "Bearer user-token" } },
        }),
    );
    t.after(() => userClient.close());

    const userTools = await userClient.listTools();
    assert.equal(
        "actor" in ((userTools.tools[0]?.inputSchema.properties ?? {}) as Record<string, unknown>),
        false,
        "ordinary OIDC caller schema omits 'actor'",
    );

    const implicitSend = await userClient.callTool({
        name: "send",
        arguments: { text: "hello from alice" },
    });
    assert.equal(implicitSend.isError, undefined);
    assert.deepEqual(h.runCalls.at(-1)?.actor, {
        id: "auth0|alice",
        handle: "alice",
        name: "Alice Smith",
    });

    const spoofAttempt = await postModernRpc(
        `${h.baseUrl}/mcp`,
        "tools/call",
        { name: "send", arguments: { text: "spoof", actor: "bob" } },
        { token: "user-token", tasksCapable: false },
    );
    assert.ok(spoofAttempt.payload.error !== undefined || spoofAttempt.payload.result?.isError === true);

    // 2. Trusted bridge (`canDelegateActor: true`): `actor` exposed in schema, valid actor honored, reserved `_plurnk` rejected
    const bridgeClient = new Client(
        { name: "bridge-delegate", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await bridgeClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`), {
            requestInit: { headers: { Authorization: "Bearer bridge-token" } },
        }),
    );
    t.after(() => bridgeClient.close());

    const bridgeTools = await bridgeClient.listTools();
    assert.equal(
        "actor" in ((bridgeTools.tools[0]?.inputSchema.properties ?? {}) as Record<string, unknown>),
        true,
        "canDelegateActor token exposes 'actor' in send schema",
    );

    const delegatedSend = await bridgeClient.callTool({
        name: "send",
        arguments: {
            text: "bridged message",
            actor: { id: "tg:99", handle: "bob", name: "Bob" },
        },
    });
    assert.equal(delegatedSend.isError, undefined);
    assert.deepEqual(h.runCalls.at(-1)?.actor, {
        id: "tg:99",
        handle: "bob",
        name: "Bob",
    });

    const invalidDelegated = await bridgeClient.callTool({
        name: "send",
        arguments: { text: "bad", actor: "_plurnk" },
    });
    assert.equal(invalidDelegated.isError, true);
    assert.match((invalidDelegated.content[0] as { text: string }).text, /actor-invalid/u);
});

test("{§mcp-http-server} resources/read throws JSON-RPC protocol errors on missing or refused entries, emits base64 blobs for binary mimetypes, and isolates route-scoped notifications", async (t) => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngBase64 = pngBytes.toString("base64");
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';

    const h = await createHarness(t, {
        initialWorkspaces: [
            { id: 1, name: "ws-a", archived: false },
            { id: 2, name: "ws-b", archived: false },
        ],
        initialSessions: [
            { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 1, id: 2, name: "session-a", origin: "model" },
            { workspaceId: 1, id: 3, name: "session-b", origin: "model" },
            { workspaceId: 2, id: 4, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 2, id: 5, name: "session-a", origin: "model" },
        ],
        entries: {
            "workspace:///assets/logo.png": {
                entryId: 10,
                target: "workspace:///assets/logo.png",
                channels: { body: makeChannel(pngBase64, "static", "image/png") },
            },
            "workspace:///assets/icon.svg": {
                entryId: 12,
                target: "workspace:///assets/icon.svg",
                channels: { body: makeChannel(svgText, "static", "image/svg+xml") },
            },
        },
        entryFailures: {
            "workspace:///forbidden.txt": { status: 403, detail: "Path is outside workspace membership." },
            "workspace:///broken.txt": { status: 500, detail: "Storage read failed." },
        },
    });

    const client = new Client(
        { name: "resource-probe", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/ws-a/session-a`)));
    t.after(() => client.close());

    await assert.rejects(
        () => client.readResource({ uri: "workspace:///missing.ts" }),
        (err: unknown) => err instanceof ResourceNotFoundError,
    );
    await assert.rejects(
        () => client.readResource({ uri: "workspace:///forbidden.txt" }),
        (err: unknown) =>
            err instanceof ProtocolError &&
            err.code === ProtocolErrorCode.InvalidParams &&
            (err.data as { status?: number } | undefined)?.status === 403,
    );
    await assert.rejects(
        () => client.readResource({ uri: "workspace:///broken.txt" }),
        (err: unknown) => err instanceof ProtocolError && err.code === ProtocolErrorCode.InternalError,
    );

    const pngRead = await client.readResource({ uri: "workspace:///assets/logo.png" });
    assert.deepEqual(pngRead.contents, [
        { uri: "workspace:///assets/logo.png", mimeType: "image/png", blob: pngBase64 },
    ]);
    const svgRead = await client.readResource({ uri: "workspace:///assets/icon.svg" });
    assert.deepEqual(svgRead.contents, [
        { uri: "workspace:///assets/icon.svg", mimeType: "image/svg+xml", text: svgText },
    ]);

    // Route-scoped `subscriptions/listen` tenant isolation across workspaces and pinned sessions
    const connectListener = async (route: string) => {
        const events: Array<{ kind: string; uri?: string }> = [];
        const lc = new Client(
            { name: `listener-${route}`, version: "1.0.0" },
            { versionNegotiation: { mode: "auto" } },
        );
        await lc.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}${route}`)));
        lc.setNotificationHandler("notifications/resources/list_changed", () => {
            events.push({ kind: "resources_list_changed" });
        });
        lc.setNotificationHandler("notifications/resources/updated", (notification) => {
            events.push({ kind: "resource_updated", uri: notification.params.uri });
        });
        const sub = await lc.listen({
            resourcesListChanged: true,
            resourceSubscriptions: [
                "plurnk:///status.json",
                "plurnk:///recent.json",
                "workspace:///notes.md",
            ],
        });
        t.after(async () => {
            await sub.close();
            await lc.close();
        });
        return events;
    };

    const wsASessionA = await connectListener("/mcp/ws-a/session-a");
    const wsASessionB = await connectListener("/mcp/ws-a/session-b");
    const wsBSessionA = await connectListener("/mcp/ws-b/session-a");

    h.emitEvent(2, "xyz.plurnk.loop.terminated", { sessionId: 5, loopId: 77, result: { status: 200 } });
    h.emitEvent(1, "xyz.plurnk.loop.terminated", { sessionId: 3, loopId: 88, result: { status: 200 } });
    await waitForCondition(() => wsBSessionA.length === 1 && wsASessionB.length === 1, "isolated loop notifications");
    assert.deepEqual(wsASessionA, []);

    h.emitEvent(1, "log/entry", {
        entry: {
            sessionId: 2,
            op: "edit",
            scheme: "workspace",
            pathname: "/notes.md",
            statusRx: 200,
            state: "resolved",
        },
    });
    await waitForCondition(() => wsASessionA.length === 4, "ws-a/session-a workspace edit notifications");
    assert.deepEqual(wsASessionA, [
        { kind: "resource_updated", uri: "plurnk:///recent.json" },
        { kind: "resource_updated", uri: "plurnk:///status.json" },
        { kind: "resource_updated", uri: "workspace:///notes.md" },
        { kind: "resources_list_changed" },
    ]);
});

test("{§mcp-http-server} {§mcp-configuration} 2025-06-18 clients interoperate via ping, resources/subscribe, stateful SSE, CORS, quiescence, and graceful close", { timeout: 10_000 }, async (t) => {
    const runEntered = Promise.withResolvers<SimulatedRunRequest>();
    const releaseRun = Promise.withResolvers<void>();
    const h = await createHarness(t, {
        auth: {
            tokens: {
                "valid-mcp": { subject: "alice", scopes: ["openid"] },
            },
        },
        onRunLoop: async (req, helpers) => {
            runEntered.resolve(req);
            await releaseRun.promise;
            helpers.completeDone({
                workspaceId: req.workspaceId,
                sessionId: req.sessionId,
                loopId: req.loopId,
                keyPath: req.keyPath,
                text: "settled",
            });
        },
    });

    // 1. CORS preflight + 401 CORS headers
    const preflight = await fetch(`${h.baseUrl}/mcp`, {
        method: "OPTIONS",
        headers: {
            Origin: "http://localhost:6274",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "authorization, content-type, mcp-session-id, mcp-param-workspace",
        },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /mcp-param-workspace/u);
    assert.equal(preflight.headers.get("access-control-expose-headers"), "Mcp-Session-Id");

    // 2. 2025-era stateful session: ping, subscribe, GET SSE update, DELETE
    const legacyClient = new Client({ name: "legacy-client", version: "1.0.0" });
    const legacyTransport = new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: "Bearer valid-mcp" } },
    });
    await legacyClient.connect(legacyTransport);
    const activeSessionId = legacyTransport.sessionId!;
    assert.ok(activeSessionId.length > 0);
    await legacyClient.ping();

    const updatedUris: string[] = [];
    legacyClient.setNotificationHandler("notifications/resources/updated", (notification) => {
        updatedUris.push(notification.params.uri);
    });
    await legacyClient.subscribeResource({ uri: "workspace:///notes.md" });
    await new Promise<void>((resolve) => setTimeout(resolve, 30));

    h.emitEvent(1, "log/entry", {
        entry: {
            sessionId: 2,
            op: "edit",
            scheme: "workspace",
            pathname: "/notes.md",
            statusRx: 200,
            state: "resolved",
        },
    });
    await waitForCondition(() => updatedUris.includes("workspace:///notes.md"), "2025 GET SSE resource_updated");

    // 3. Quiescence reports `mcp:connected` while `send` is in flight and clears once settled
    const callPromise = legacyClient.callTool({ name: "send", arguments: { text: "hold" } });
    await runEntered.promise;
    assert.deepEqual(h.mod.quiescence(), { blockers: ["mcp:connected"] });
    releaseRun.resolve();
    const callRes = await callPromise;
    assert.equal(callRes.isError, undefined);

    await legacyTransport.terminateSession();
    await legacyClient.close();
    await waitForCondition(() => (h.mod.quiescence().blockers?.length ?? 0) === 0, "quiescence clear");

    // 4. Graceful `close()` flushes `subscriptions/listen`
    const listenClient = new Client(
        { name: "graceful-close-probe", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await listenClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`), {
            requestInit: { headers: { Authorization: "Bearer valid-mcp" } },
        }),
    );
    const sub = await listenClient.listen({ toolsListChanged: true });
    t.after(async () => {
        await sub.close();
        await listenClient.close();
    });
    await h.mod.close();
    assert.equal(await sub.closed, "graceful");
});

test("{§mcp-http-server} /mcp[/<workspace>] exposes SEP-2640 io.modelcontextprotocol/skills with SHA-256 verification, directory reads, workspace isolation, and live invalidation", { timeout: 10_000 }, async (t) => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const h = await createHarness(t, {
        initialWorkspaces: [
            { id: 1, name: "alpha", archived: false },
            { id: 2, name: "beta", archived: false },
        ],
        initialSessions: [
            { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 1, id: 2, name: "user", origin: "model" },
            { workspaceId: 2, id: 3, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 2, id: 4, name: "user", origin: "model" },
        ],
        skillsByWorkspace: {
            1: {
                plurnk: {
                    "SKILL.md": "---\nname: plurnk\ndescription: Built-in Plurnk reference.\n---\n# Plurnk\n",
                    "configuration/.env.defaults": "PLURNK_PORT=1066\n",
                },
                triage: {
                    "SKILL.md": "---\nname: triage\ndescription: Triage build failures.\n---\n# Triage\nCheck logs first.\n",
                    "references/guide.md": "## Guide\nRun tests.\n",
                    "assets/diagram.png": pngBytes,
                },
            },
            2: {
                deploy: {
                    "SKILL.md": "---\nname: deploy\ndescription: Deploy staging.\n---\n# Deploy\n",
                },
            },
        },
    });

    const connectSkillsClient = async (routePath: string) => {
        const client = new Client(
            { name: "sep-2640-probe", version: "1.0.0" },
            {
                capabilities: { extensions: { [SKILLS_EXTENSION_ID]: {} } },
                versionNegotiation: { mode: "auto" },
            },
        );
        await client.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}${routePath}`)));
        t.after(async () => {
            await client.close();
        });
        return { client, skills: new SkillsClient(client) };
    };

    const alpha = await connectSkillsClient("/mcp/alpha");
    const beta = await connectSkillsClient("/mcp/beta");

    assert.equal(alpha.skills.supported, true);
    assert.equal(alpha.skills.directoryRead, true);

    const alphaListing = await alpha.skills.list();
    assert.deepEqual(alphaListing.invalid, []);
    assert.deepEqual(
        alphaListing.skills.map((s) => s.uri),
        ["skill://plurnk/SKILL.md", "skill://triage/SKILL.md"],
    );

    const betaListing = await beta.skills.list();
    assert.deepEqual(
        betaListing.skills.map((s) => s.uri),
        ["skill://deploy/SKILL.md"],
        "SEP-2640 skills/list stays strictly isolated per workspace route",
    );

    const { skill: triage } = await alpha.skills.get("skill://triage/SKILL.md");
    const manifest = await alpha.skills.read(triage);
    assert.equal(manifest.verified, true);
    assert.match(manifest.body ?? "", /Check logs first/u);

    const guide = await alpha.skills.read(triage, "references/guide.md");
    assert.equal(guide.verified, true);
    assert.equal(guide.text, "## Guide\nRun tests.\n");

    const binaryAsset = await alpha.skills.read(triage, "assets/diagram.png");
    assert.equal(binaryAsset.verified, true);
    assert.equal(Buffer.from(binaryAsset.bytes).equals(Buffer.from(pngBytes)), true);

    const rootDir = await alpha.skills.readDirectory("skill://triage");
    assert.deepEqual(
        rootDir.resources.map((r) => ({ uri: r.uri, name: r.name, mimeType: r.mimeType })),
        [
            { uri: "skill://triage/SKILL.md", name: "SKILL.md", mimeType: "text/markdown" },
            { uri: "skill://triage/assets", name: "assets", mimeType: DIRECTORY_MIME_TYPE },
            { uri: "skill://triage/references", name: "references", mimeType: DIRECTORY_MIME_TYPE },
        ],
    );

    const listChanged = Promise.withResolvers<void>();
    alpha.client.setNotificationHandler("notifications/resources/list_changed", () => {
        listChanged.resolve();
    });
    const sub = await alpha.client.listen({ resourcesListChanged: true });
    t.after(async () => {
        await sub.close();
    });

    h.setWorkspaceSkills(1, {
        plurnk: {
            "SKILL.md": "---\nname: plurnk\ndescription: Built-in Plurnk reference.\n---\n# Plurnk\n",
            "configuration/.env.defaults": "PLURNK_PORT=1066\n",
        },
        triage: {
            "SKILL.md": "---\nname: triage\ndescription: Triage build failures.\n---\n# Triage\nCheck logs first.\n",
            "references/guide.md": "## Guide\nRun tests.\n",
            "assets/diagram.png": pngBytes,
        },
        audit: {
            "SKILL.md": "---\nname: audit\ndescription: Security audit workflow.\n---\n# Audit\n",
        },
    });
    h.emitEvent(1, "xyz.plurnk.functionality.changed", { workspaceId: 1, family: "skills" });

    await listChanged.promise;
    const updatedAlphaListing = await alpha.skills.list();
    assert.deepEqual(
        updatedAlphaListing.skills.map((s) => s.uri),
        ["skill://audit/SKILL.md", "skill://plurnk/SKILL.md", "skill://triage/SKILL.md"],
    );
});

test("{§mcp-http-server} {§credential-authority}: /mcp SSE streams close cleanly on bearer expiresAt without cancelling running loops", async (t) => {
    const h = await createHarness(t, {
        auth: {
            scopesSupported: ["openid", "session"],
            tokens: {
                "long-token": { subject: "agent/peer", scopes: ["session"], ttlMs: 60_000 },
                "short-sse-token": { subject: "agent/peer", scopes: ["session"], ttlMs: 90 },
            },
        },
        onRunLoop: () => {
            // Keep loop running past token expiry
        },
    });

    // 1. 2026-07-28 subscriptions/listen SSE stream ends cleanly when expiresAt elapses
    let currentToken = "long-token";
    const lc = new Client(
        { name: "exp-2026", version: "1.0.0" },
        { versionNegotiation: { mode: "auto" } },
    );
    await lc.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`), {
            fetch: (input, init) => {
                const headers = new Headers(init?.headers);
                headers.set("authorization", `Bearer ${currentToken}`);
                return fetch(input, { ...init, headers });
            },
        }),
    );
    t.after(async () => {
        await lc.close();
    });
    currentToken = "short-sse-token";
    const sub = await lc.listen({ resourcesListChanged: true });
    await new Promise<void>((resolve) => setTimeout(resolve, 140));
    assert.deepEqual(h.mod.quiescence()?.blockers ?? [], [], "expired subscriptions/listen SSE releases active exchange");
    await sub.close();
    assert.deepEqual(h.cancelledSessions, []);

    // 2. 2025-era stateful session GET /mcp SSE and SSE progress-streaming tools/call close on expiresAt without calling cancelSession
    const initRes = await fetch(`${h.baseUrl}/mcp`, {
        method: "POST",
        headers: {
            authorization: "Bearer long-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "exp-legacy", version: "1.0.0" },
            },
        }),
    });
    assert.equal(initRes.status, 200);
    const mcpSessionId = initRes.headers.get("mcp-session-id");
    assert.ok(mcpSessionId);
    await initRes.text();

    const getSseRes = await fetch(`${h.baseUrl}/mcp`, {
        method: "GET",
        headers: {
            authorization: "Bearer short-sse-token",
            accept: "text/event-stream",
            "mcp-session-id": mcpSessionId,
        },
    });
    assert.equal(getSseRes.status, 200);
    await getSseRes.text();

    const sendRes = await fetch(`${h.baseUrl}/mcp`, {
        method: "POST",
        headers: {
            authorization: "Bearer short-sse-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": mcpSessionId,
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
                name: "send",
                arguments: { text: "keep working past token expiry" },
                _meta: { progressToken: "prog-1" },
            },
        }),
    });
    assert.equal(sendRes.status, 200);
    await sendRes.text();
    assert.deepEqual(h.cancelledSessions, []);
});

test("{§mcp-http-server} /mcp send validates outputSchema and projects domain JSON onto structuredContent and _meta.data", async (t) => {
    const h = await createHarness(t, {
        onRunLoop: (req, helpers) => {
            queueMicrotask(() => {
                if (req.prompt === "array-root") {
                    helpers.completeDone({
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId,
                        loopId: req.loopId,
                        keyPath: req.keyPath,
                        text: '["a","b"]',
                        data: ["a", "b"],
                    });
                    return;
                }
                helpers.completeDone({
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    loopId: req.loopId,
                    keyPath: req.keyPath,
                    text: '{\n  "approved": true,\n  "score": 9\n}',
                    data: { approved: true, score: 9 },
                });
            });
        },
    });

    const client = new Client({ name: "schema-caller", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default/user`));
    await client.connect(transport);
    t.after(async () => {
        await client.close();
    });

    const tools = await client.listTools();
    const sendTool = tools.tools.find((item) => item.name === "send");
    assert.ok(sendTool);
    assert.ok("outputSchema" in (sendTool.inputSchema.properties ?? {}));

    const badSchemaRes = await client.callTool({
        name: "send",
        arguments: {
            text: "evaluate",
            outputSchema: { type: "not-a-valid-type" },
        },
    });
    assert.equal(badSchemaRes.isError, true);

    const noReplySchemaRes = await client.callTool({
        name: "send",
        arguments: {
            text: "evaluate",
            reply: false,
            outputSchema: { type: "object" },
        },
    });
    assert.equal(noReplySchemaRes.isError, true);
    assert.equal(h.runCalls.length, 0);

    const schema = {
        type: "object",
        additionalProperties: false,
        required: ["approved", "score"],
        properties: {
            approved: { type: "boolean" },
            score: { type: "integer" },
        },
    };
    const objRes = await client.callTool({
        name: "send",
        arguments: {
            text: "object-root",
            outputSchema: schema,
        },
    });
    assert.notEqual(objRes.isError, true);
    assert.deepEqual(h.runCalls[0]?.outputSchema, schema);
    assert.deepEqual(objRes.structuredContent, { approved: true, score: 9 });
    assert.deepEqual((objRes._meta as { data?: unknown } | undefined)?.data, { approved: true, score: 9 });

    const arrRes = await client.callTool({
        name: "send",
        arguments: {
            text: "array-root",
            outputSchema: { type: "array", items: { type: "string" } },
        },
    });
    assert.notEqual(arrRes.isError, true);
    assert.deepEqual(arrRes.structuredContent, { value: ["a", "b"] });
    assert.deepEqual((arrRes._meta as { data?: unknown } | undefined)?.data, ["a", "b"]);
});

test("{§mcp-http-server}: /mcp send extracts W3C traceparent and tracestate across HTTP headers and JSON-RPC _meta overrides", async (t) => {
    const h = await createHarness(t, { allowOrigin: "https://caller.example.test" });

    const preflight = await fetch(`${h.baseUrl}/mcp/default/user`, {
        method: "OPTIONS",
        headers: { origin: "https://caller.example.test" },
    });
    assert.equal(preflight.status, 204);
    const allowHeaders = preflight.headers.get("access-control-allow-headers") ?? "";
    assert.match(allowHeaders, /\btraceparent\b/i);
    assert.match(allowHeaders, /\btracestate\b/i);

    const httpTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const client = new Client({ name: "traced-mcp-caller", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default/user`), {
        requestInit: {
            headers: {
                traceparent: httpTp,
                tracestate: "vendor=mcp-http",
            },
        },
    });
    await client.connect(transport);
    t.after(async () => {
        await client.close();
    });

    const headerRes = await client.callTool({
        name: "send",
        arguments: { text: "from-http-header" },
    });
    assert.notEqual(headerRes.isError, true);
    assert.deepEqual(h.runCalls[0]?.traceContext, {
        traceparent: httpTp,
        tracestate: "vendor=mcp-http",
    });

    const metaTp = "00-11111111111111111111111111111111-2222222222222222-01";
    const metaRes = await client.request(
        {
            method: "tools/call",
            params: {
                name: "send",
                arguments: { text: "from-jsonrpc-meta" },
                _meta: {
                    traceparent: metaTp,
                    tracestate: "vendor=mcp-meta",
                },
            },
        },
        {} as never,
    ).catch(() => null);
    // If raw client.request schema assertion rejects empty result schema, fall back to direct HTTP JSON-RPC POST:
    if (metaRes === null) {
        const directRes = await fetch(`${h.baseUrl}/mcp/default/user`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                traceparent: httpTp,
                tracestate: "vendor=mcp-http",
            },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 99,
                method: "tools/call",
                params: {
                    name: "send",
                    arguments: { text: "from-jsonrpc-meta", reply: false },
                    _meta: {
                        traceparent: metaTp,
                        tracestate: "vendor=mcp-meta",
                    },
                },
            }),
        });
        assert.equal(directRes.status, 200);
    }
    assert.deepEqual(h.runCalls[1]?.traceContext, {
        traceparent: metaTp,
        tracestate: "vendor=mcp-meta",
    });
});

test("{§mcp-http-server} tools/list advertises object-rooted persona outputSchema on pinned and default-persona unpinned routes and withholds wait-202 completion while an outputSchema obligation is open", async (t) => {
    const reviewerSchema = {
        type: "object",
        additionalProperties: false,
        required: ["verdict", "issues"],
        properties: {
            verdict: { type: "string", enum: ["ship", "hold"] },
            issues: { type: "integer" },
        },
    };
    const arraySchema = {
        type: "array",
        items: { type: "string" },
    };

    const h = await createHarness(t, {
        initialWorkspaces: [
            { id: 1, name: "default", archived: false, defaultPersona: "reviewer" },
            { id: 2, name: "array-ws", archived: false, defaultPersona: "tagger" },
        ],
        initialSessions: [
            { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 1, id: 2, name: "auditor", origin: "model", persona: "reviewer" },
            { workspaceId: 1, id: 3, name: "neutral", origin: "model", persona: null },
            { workspaceId: 2, id: 4, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 2, id: 5, name: "tagger-sess", origin: "model", persona: "tagger" },
        ],
        personasByWorkspace: {
            1: [
                {
                    name: "reviewer",
                    description: "Structured code reviewer",
                    body: "Return verdict JSON.",
                    source: "/personas/reviewer.md",
                    outputSchema: reviewerSchema,
                },
            ],
            2: [
                {
                    name: "tagger",
                    description: "Array tagger",
                    body: "Return string array.",
                    source: "/personas/tagger.md",
                    outputSchema: arraySchema,
                },
            ],
        },
        onRunLoop: (req, helpers) => {
            queueMicrotask(() => {
                if (req.prompt === "primitive-null") {
                    helpers.completeDone({
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId,
                        loopId: req.loopId,
                        keyPath: req.keyPath,
                        text: "null",
                        data: null,
                    });
                    return;
                }
                if (req.prompt === "park-then-settle") {
                    helpers.parkIdleWithWait({
                        workspaceId: req.workspaceId,
                        sessionId: req.sessionId,
                        loopId: req.loopId,
                        aside: "Waiting on child completion before done #json",
                    });
                    setTimeout(() => {
                        helpers.completeDone({
                            workspaceId: req.workspaceId,
                            sessionId: req.sessionId,
                            loopId: req.loopId,
                            keyPath: req.keyPath,
                            text: '{\n  "verdict": "ship",\n  "issues": 0\n}',
                            data: { verdict: "ship", issues: 0 },
                        });
                    }, 30);
                    return;
                }
                helpers.completeDone({
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    loopId: req.loopId,
                    keyPath: req.keyPath,
                    text: '{\n  "verdict": "ship",\n  "issues": 0\n}',
                    data: { verdict: "ship", issues: 0 },
                });
            });
        },
    });

    // 1. Pinned session bound to object-rooted persona advertises send.outputSchema
    const pinnedClient = new Client({ name: "pinned-typed", version: "1.0.0" });
    await pinnedClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default/auditor`)));
    t.after(() => pinnedClient.close());
    const pinnedTools = await pinnedClient.listTools();
    assert.deepEqual(pinnedTools.tools[0]?.outputSchema, reviewerSchema);

    // 2. Unpinned workspace with object-rooted PLURNK_PERSONA advertises send.outputSchema
    const unpinnedClient = new Client({ name: "unpinned-typed", version: "1.0.0" });
    await unpinnedClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default`)));
    t.after(() => unpinnedClient.close());
    const unpinnedTools = await unpinnedClient.listTools();
    assert.deepEqual(unpinnedTools.tools[0]?.outputSchema, reviewerSchema);

    // 3. Existing pinned session with explicit persona: null does NOT inherit workspace PLURNK_PERSONA outputSchema
    const neutralClient = new Client({ name: "neutral-pinned", version: "1.0.0" });
    await neutralClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/default/neutral`)));
    t.after(() => neutralClient.close());
    const neutralTools = await neutralClient.listTools();
    assert.equal(neutralTools.tools[0]?.outputSchema, undefined);

    // 4. Non-object persona outputSchema (e.g. array) is omitted from MCP Tool.outputSchema
    const arrayClient = new Client({ name: "array-pinned", version: "1.0.0" });
    await arrayClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/array-ws/tagger-sess`)));
    t.after(() => arrayClient.close());
    const arrayTools = await arrayClient.listTools();
    assert.equal(arrayTools.tools[0]?.outputSchema, undefined);

    // 5. Idle 202 wait while an outputSchema obligation is open does NOT synthesize untyped metaPayload completion;
    //    waits until done #json settles with matching structuredContent
    const waitedRes = await pinnedClient.callTool({
        name: "send",
        arguments: { text: "park-then-settle" },
    });
    assert.notEqual(waitedRes.isError, true);
    assert.deepEqual(waitedRes.structuredContent, { verdict: "ship", issues: 0 });
    assert.deepEqual((waitedRes._meta as { data?: unknown } | undefined)?.data, { verdict: "ship", issues: 0 });

    // 6. Primitive/null JSON schema results wrap in { value: parsed } so structuredContent is always an object
    const nullRes = await neutralClient.callTool({
        name: "send",
        arguments: {
            text: "primitive-null",
            outputSchema: { type: "null" },
        },
    });
    assert.notEqual(nullRes.isError, true);
    assert.deepEqual(nullRes.structuredContent, { value: null });
    assert.equal((nullRes._meta as { data?: unknown } | undefined)?.data, null);
});

test("{§mcp-http-server} {§session-capability-scope} symbolic workspace tokens enforce the 2x2 /mcp surface matrix across existing and pending uncreated workspaces and refuse actor-only tokens", async (t) => {
    const h = await createHarness(t, {
        initialWorkspaces: [{ id: 10, name: "other", archived: false }],
        initialSessions: [
            { workspaceId: 10, id: 1, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 10, id: 2, name: "user", origin: "model" },
        ],
        auth: {
            scopesSupported: ["acp", "session", "actor", "files:read", "files:write"],
            tokens: {
                "tok-actor-gookie": { subject: "alice", scopes: ["actor:gookie"] },
                "tok-files-gookie": { subject: "bob", scopes: ["files:read:gookie"] },
                "tok-sess-gookie": { subject: "carol", scopes: ["session:gookie"] },
                "tok-acp-gookie": { subject: "dave", scopes: ["acp:gookie"] },
            },
        },
        onRunLoop: (req, helpers) => {
            queueMicrotask(() => {
                helpers.completeDone({
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    loopId: req.loopId,
                    keyPath: req.keyPath,
                    text: `echo:${req.prompt}`,
                });
            });
        },
    });

    const postJsonRpc = (path: string, token: string, body: Record<string, unknown>) =>
        fetch(`${h.baseUrl}${path}`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        });

    // 1. actor:gookie without session or files:read refuses /mcp/gookie with 403 insufficient-scope.
    const actorRes = await postJsonRpc("/mcp/gookie", "tok-actor-gookie", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
    });
    assert.equal(actorRes.status, 403);

    // 2. files:read:gookie on uncreated /mcp/gookie exposes tools: [] without creating workspace, and refuses pinned session route.
    const filesPinnedRes = await postJsonRpc("/mcp/gookie/worker", "tok-files-gookie", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
    });
    assert.equal(filesPinnedRes.status, 403);

    const filesClient = new Client({ name: "files-gookie", version: "1.0.0" });
    await filesClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/gookie`), {
            requestInit: { headers: { authorization: "Bearer tok-files-gookie" } },
        }),
    );
    t.after(() => filesClient.close());
    const filesTools = await filesClient.listTools();
    assert.deepEqual(filesTools.tools, []);
    const filesTemplates = await filesClient.listResourceTemplates();
    assert.equal(
        filesTemplates.resourceTemplates.some((tpl) => tpl.uriTemplate === "workspace:///{+path}"),
        true,
    );

    // 3. session:gookie on uncreated /mcp/gookie exposes [send], omits workspace:///{+path}, refuses /mcp/other, and creates headless 'gookie' on first send.
    const sessOtherRes = await postJsonRpc("/mcp/other", "tok-sess-gookie", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
        params: {},
    });
    assert.equal(sessOtherRes.status, 403);

    const sessClient = new Client({ name: "sess-gookie", version: "1.0.0" });
    await sessClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/gookie`), {
            requestInit: { headers: { authorization: "Bearer tok-sess-gookie" } },
        }),
    );
    t.after(() => sessClient.close());
    const sessTools = await sessClient.listTools();
    assert.deepEqual(
        sessTools.tools.map((tool) => tool.name),
        ["send"],
    );
    const sessTemplates = await sessClient.listResourceTemplates();
    assert.equal(
        sessTemplates.resourceTemplates.some((tpl) => tpl.uriTemplate === "workspace:///{+path}"),
        false,
    );

    const sendRes = await sessClient.callTool({
        name: "send",
        arguments: { session: "worker", text: "hello symbolic gookie" },
    });
    assert.notEqual(sendRes.isError, true);
    const createdWs = (await h.seam.listWorkspaces()).find((w) => w.name === "gookie");
    assert.ok(createdWs !== undefined, "first send with session:gookie materializes headless workspace 'gookie'");
    const createdSession = await h.seam.readSession({
        workspaceId: createdWs.id,
        identity: { name: "worker" },
    });
    assert.deepEqual(createdSession?.capabilityScope, [], "session:gookie derives hermetic [] session ceiling");

    // 4. acp:gookie has full authority on 'gookie' (and bare /mcp fallback) while remaining denied on 'other'.
    const acpOtherRes = await postJsonRpc("/mcp/other", "tok-acp-gookie", {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/list",
        params: {},
    });
    assert.equal(acpOtherRes.status, 403);

    const acpBareClient = new Client({ name: "acp-gookie", version: "1.0.0" });
    await acpBareClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp`), {
            requestInit: { headers: { authorization: "Bearer tok-acp-gookie" } },
        }),
    );
    t.after(() => acpBareClient.close());
    const acpTools = await acpBareClient.listTools();
    assert.deepEqual(
        acpTools.tools.map((tool) => tool.name),
        ["send"],
    );
    const acpTemplates = await acpBareClient.listResourceTemplates();
    assert.equal(
        acpTemplates.resourceTemplates.some((tpl) => tpl.uriTemplate === "workspace:///{+path}"),
        true,
    );
});

test("{§mcp-http-server} {§session-capability-scope} entries:read:<workspace> exposes workspace:/// Extended Storage resources and attachments on /mcp/<workspace> without disclosing or falling back to host-disk workspace files", async (t) => {
    const h = await createHarness(t, {
        initialWorkspaces: [{ id: 1, name: "gookie", archived: false }],
        initialSessions: [
            { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 1, id: 2, name: "worker", origin: "model", capabilityScope: ["entries:read"] },
        ],
        entries: {
            "workspace:///board.json": {
                entryId: 1,
                target: "workspace:///board.json",
                channels: {
                    body: makeChannel('{"score":10}', "static", "application/json"),
                },
            },
        },
        workspaceFiles: {
            1: {
                "secret.env": { content: "HOST_SECRET=1\n", mimetype: "text/plain" },
            },
        },
        auth: {
            scopesSupported: ["acp", "session", "actor", "files:read", "files:write", "entries:read", "entries:write"],
            tokens: {
                "tok-entries-gookie": { subject: "alice", scopes: ["entries:read:gookie"] },
                "tok-sess-entries": { subject: "bob", scopes: ["session:gookie", "entries:read:gookie"] },
                "tok-files-gookie": { subject: "carol", scopes: ["files:read:gookie"] },
            },
        },
        onRunLoop: (req, helpers) => {
            queueMicrotask(() => {
                helpers.completeDone({
                    workspaceId: req.workspaceId,
                    sessionId: req.sessionId,
                    loopId: req.loopId,
                    keyPath: req.keyPath,
                    text: `openPaths:${req.openPaths.join(",")}`,
                });
            });
        },
    });

    // 1. entries:read:gookie lists and reads workspace:///board.json, omits tools, and never exposes or falls back to host-disk secret.env
    const entriesClient = new Client({ name: "entries-only", version: "1.0.0" });
    await entriesClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/gookie`), {
            requestInit: { headers: { authorization: "Bearer tok-entries-gookie" } },
        }),
    );
    t.after(() => entriesClient.close());
    assert.deepEqual((await entriesClient.listTools()).tools, []);
    const entriesResources = await entriesClient.listResources();
    assert.deepEqual(
        entriesResources.resources.map((r) => r.uri),
        ["workspace:///board.json"],
    );
    const boardRead = await entriesClient.readResource({ uri: "workspace:///board.json" });
    assert.equal(
        (boardRead.contents[0] as { text?: string } | undefined)?.text,
        '{"score":10}',
    );
    await assert.rejects(
        () => entriesClient.readResource({ uri: "workspace:///secret.env" }),
        (err: unknown) => err instanceof ResourceNotFoundError,
    );

    // 2. session:gookie + entries:read:gookie can attach workspace:///board.json on send, while host-disk secret.env attachments reject
    const sessEntriesClient = new Client({ name: "sess-entries", version: "1.0.0" });
    await sessEntriesClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/gookie/worker`), {
            requestInit: { headers: { authorization: "Bearer tok-sess-entries" } },
        }),
    );
    t.after(() => sessEntriesClient.close());
    const okSend = await sessEntriesClient.callTool({
        name: "send",
        arguments: {
            text: "check board",
            attachments: ["workspace:///board.json"],
        },
    });
    assert.notEqual(okSend.isError, true);
    assert.match(JSON.stringify(okSend.content), /openPaths:workspace:\/\/\/board\.json/u);

    for (const forbiddenAttachment of ["secret.env", "workspace:///secret.env"]) {
        const badSend = await sessEntriesClient.callTool({
            name: "send",
            arguments: {
                text: "exfil host file",
                attachments: [forbiddenAttachment],
            },
        });
        assert.equal(badSend.isError, true, `expected ${forbiddenAttachment} to be rejected without files:read`);
    }

    // 3. files:read:gookie (which implies entries:read:gookie) lists and reads BOTH workspace:///board.json and host-disk secret.env
    const filesClient = new Client({ name: "files-reader", version: "1.0.0" });
    await filesClient.connect(
        new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/gookie`), {
            requestInit: { headers: { authorization: "Bearer tok-files-gookie" } },
        }),
    );
    t.after(() => filesClient.close());
    const filesResources = await filesClient.listResources();
    assert.deepEqual(
        filesResources.resources.map((r) => r.uri),
        ["workspace:///board.json", "workspace:///secret.env"],
    );
    const hostSecretRead = await filesClient.readResource({ uri: "workspace:///secret.env" });
    assert.equal(
        (hostSecretRead.contents[0] as { text?: string } | undefined)?.text,
        "HOST_SECRET=1\n",
    );
});

test("{§mcp-http-server} {§persona-discovery} projects bound persona.title onto serverInfo.title while preserving explicit session.title precedence (#1814)", async (t) => {
    const h = await createHarness(t, {
        initialWorkspaces: [{ id: 1, name: "family", archived: false, defaultPersona: "gookie" }],
        initialSessions: [
            { workspaceId: 1, id: 1, name: "_plurnk", origin: "_plurnk" },
            { workspaceId: 1, id: 2, name: "untitled", origin: "model", persona: "gookie", title: null },
            { workspaceId: 1, id: 3, name: "titled", origin: "model", persona: "gookie", title: "Custom Session Title" },
        ],
        personasByWorkspace: {
            1: [
                {
                    name: "gookie",
                    title: "Gookie Hamster",
                    description: "Family study companion",
                    body: "Encourage curiosity.",
                    source: "persona://gookie/PERSONA.md",
                },
            ],
        },
    });

    const wsClient = new Client({ name: "ws-probe", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await wsClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/family`)));
    t.after(() => wsClient.close());
    assert.equal(wsClient.getServerVersion()?.title, "Gookie Hamster");

    const untitledClient = new Client({ name: "untitled-probe", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await untitledClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/family/untitled`)));
    t.after(() => untitledClient.close());
    assert.equal(untitledClient.getServerVersion()?.title, "Gookie Hamster");

    const titledClient = new Client({ name: "titled-probe", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await titledClient.connect(new StreamableHTTPClientTransport(new URL(`${h.baseUrl}/mcp/family/titled`)));
    t.after(() => titledClient.close());
    assert.equal(titledClient.getServerVersion()?.title, "Custom Session Title");
});
