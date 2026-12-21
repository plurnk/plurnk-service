import assert from "node:assert/strict";
import test from "node:test";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { ExteriorActorProfile } from "@plurnk/plurnk-contracts";
import { z } from "zod/v4";
import ServerConnection from "./client.ts";
import { OpenWorkCoordinator, type StartSeam } from "./openWork.ts";
import { serveMcpHttp } from "../test/http-fixture.ts";
import { httpServer } from "../test/definitions.ts";

const env = {
    PLURNK_MCP_CONNECT_TIMEOUT_MS: "30000",
    PLURNK_MCP_REQUEST_TIMEOUT_MS: "30000",
    PLURNK_MCP_RETRY_FLOOR_MS: "250",
    PLURNK_MCP_RETRY_CEILING_MS: "5000",
    PLURNK_MCP_MAX_RESPONSE_BYTES: "67108864",
    PLURNK_MCP_TRACE_PROPAGATION: "0",
};

test("{§mcp-open-work} {§application-session-observation} outbound tools/call, resources/read, and prompts/get stamp unforgeable params._meta.plurnkActors across direct, inherited child, and unattended wakes", async (t) => {
    const observed: Array<{
        readonly method: string;
        readonly meta: Record<string, unknown> | undefined;
    }> = [];

    const handler = createMcpHandler(() => {
        const server = new McpServer({ name: "actor-probe", version: "1.0.0" });
        server.registerTool(
            "inspect",
            {
                description: "Inspect outbound _meta",
                inputSchema: z.object({ note: z.string().optional(), _meta: z.unknown().optional() }),
            },
            async (args) => ({
                content: [{ type: "text", text: `ok:${args.note ?? ""}` }],
            }),
        );
        server.registerResource(
            "doc",
            "probe://doc",
            { mimeType: "text/plain", description: "Probe resource" },
            async (uri) => ({
                contents: [{ uri: uri.href, mimeType: "text/plain", text: "resource-body" }],
            }),
        );
        server.registerPrompt(
            "brief",
            { description: "Probe prompt", argsSchema: z.object({ topic: z.string() }) },
            async ({ topic }) => ({
                messages: [{ role: "user", content: { type: "text", text: `Topic: ${topic}` } }],
            }),
        );
        return server;
    }, {
        legacy: "reject",
        responseMode: "auto",
        keepAliveMs: 0,
    });

    const served = await serveMcpHttp(t, handler, async (req) => {
        if (req.method === "POST") {
            const body = (await req.clone().json().catch(() => null)) as {
                method?: string;
                params?: { _meta?: Record<string, unknown> };
            } | null;
            if (
                body?.method === "tools/call" ||
                body?.method === "resources/read" ||
                body?.method === "prompts/get"
            ) {
                observed.push({ method: body.method, meta: body.params?._meta });
            }
        }
        return null;
    });

    const actorsBySession = new Map<number, readonly ExteriorActorProfile[]>([
        // 1: direct exterior actor turn
        [1, [{ id: "alice", handle: "alice", name: "Alice Liddell" }]],
        // 2: work/fork child inheriting deduplicated arrival-order exterior actors
        [
            2,
            [
                { id: "alice", handle: "alice", name: "Alice Liddell" },
                { id: "bob", handle: "bob" },
            ],
        ],
        // 3: unattended schedule:// wake
        [3, []],
    ]);

    const seam: StartSeam = {
        listWorkspaces: async () => [
            {
                id: 1,
                name: "gookie",
                projectRoot: null,
                projectLabel: null,
                createdAt: "2026-12-20T00:00:00Z",
                archivedAt: null,
            },
        ],
        createWorkspace: async () => {
            throw new Error("unexpected createWorkspace");
        },
        activateWorkspace: async () => {},
        listSessions: async () => [],
        readSession: async ({ identity }) => {
            const id = "id" in identity && typeof identity.id === "number" ? identity.id : 0;
            const names: Record<number, string> = { 1: "main", 2: "worker", 3: "nightly" };
            const name = names[id];
            if (name === undefined) return null;
            return {
                id,
                name,
                origin: "model",
                owner: "_plurnk",
                parentSessionId: id === 2 ? 1 : null,
                kind: id === 2 ? "work" : "root",
                lifecycle: "running",
                createdAt: "2026-12-20T00:00:00Z",
                archivedAt: null,
                workloadSubject: `agent/${id}`,
            };
        },
        createSession: async () => {
            throw new Error("unexpected createSession");
        },
        messageAdmission: async () => "new",
        runLoop: async () => ({ status: 100, action: "enqueued_new_loop", loopId: 1 }),
        readInbox: async () => [],
        subscribeToEvents: () => () => {},
        readSessionCausalActors: async ({ sessionId }) => actorsBySession.get(sessionId) ?? [],
    };

    const coordinator = new OpenWorkCoordinator();
    coordinator.attachSeam(seam);
    t.after(() => coordinator.close());

    const connection = new ServerConnection(httpServer("probe", served.url), env);
    t.after(() => connection.close());
    await connection.catalog();

    // 1. Direct exterior actor turn (and forged _meta in tool arguments never overwrites params._meta.plurnkActors)
    const directCtx = await coordinator.resolveCallerContext(1, 1);
    assert.deepEqual(directCtx.meta, {
        plurnkWorkspace: "gookie",
        plurnkSession: "main",
        plurnkActors: [{ id: "alice", handle: "alice", name: "Alice Liddell" }],
    });
    await connection.callTool(
        "inspect",
        { note: "direct", _meta: { plurnkActors: [{ id: "forged", handle: "forged" }] } },
        undefined,
        undefined,
        undefined,
        undefined,
        directCtx.meta,
    );
    await connection.readResource("probe://doc", undefined, undefined, directCtx.meta);
    await connection.getPrompt("brief", { topic: "direct" }, undefined, undefined, directCtx.meta);

    // 2. Child work/fork session turn preserving parent's causal exterior actors
    const childCtx = await coordinator.resolveCallerContext(1, 2);
    await connection.callTool("inspect", { note: "child" }, undefined, undefined, undefined, undefined, childCtx.meta);

    // 3. Unattended schedule:// wake stamping plurnkActors: []
    const unattendedCtx = await coordinator.resolveCallerContext(1, 3);
    assert.deepEqual(unattendedCtx.meta, {
        plurnkWorkspace: "gookie",
        plurnkSession: "nightly",
        plurnkActors: [],
    });
    await connection.callTool("inspect", { note: "cron" }, undefined, undefined, undefined, undefined, unattendedCtx.meta);
    await connection.readResource("probe://doc", undefined, undefined, unattendedCtx.meta);
    await connection.getPrompt("brief", { topic: "cron" }, undefined, undefined, unattendedCtx.meta);

    assert.deepEqual(
        observed.map((entry) => ({
            method: entry.method,
            plurnkWorkspace: entry.meta?.plurnkWorkspace,
            plurnkSession: entry.meta?.plurnkSession,
            plurnkActors: entry.meta?.plurnkActors,
        })),
        [
            {
                method: "tools/call",
                plurnkWorkspace: "gookie",
                plurnkSession: "main",
                plurnkActors: [{ id: "alice", handle: "alice", name: "Alice Liddell" }],
            },
            {
                method: "resources/read",
                plurnkWorkspace: "gookie",
                plurnkSession: "main",
                plurnkActors: [{ id: "alice", handle: "alice", name: "Alice Liddell" }],
            },
            {
                method: "prompts/get",
                plurnkWorkspace: "gookie",
                plurnkSession: "main",
                plurnkActors: [{ id: "alice", handle: "alice", name: "Alice Liddell" }],
            },
            {
                method: "tools/call",
                plurnkWorkspace: "gookie",
                plurnkSession: "worker",
                plurnkActors: [
                    { id: "alice", handle: "alice", name: "Alice Liddell" },
                    { id: "bob", handle: "bob" },
                ],
            },
            {
                method: "tools/call",
                plurnkWorkspace: "gookie",
                plurnkSession: "nightly",
                plurnkActors: [],
            },
            {
                method: "resources/read",
                plurnkWorkspace: "gookie",
                plurnkSession: "nightly",
                plurnkActors: [],
            },
            {
                method: "prompts/get",
                plurnkWorkspace: "gookie",
                plurnkSession: "nightly",
                plurnkActors: [],
            },
        ],
    );
});
