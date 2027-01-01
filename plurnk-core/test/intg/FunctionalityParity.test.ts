import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Daemon from "../../src/server/Daemon.ts";
import { type OperationFailureError } from "../../src/sql/results.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import { TEST_OWNER, ownSession } from "./_approval.ts";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { type FunctionalityListResult, type PlurnkStatement, type ProblemDetails, Validator } from "@plurnk/plurnk-contracts";
import { Mock, chatMessageText } from "@plurnk/plurnk-providers";
import { awaitExecOutcome, execOutputEntries } from "./_execs.ts";
import { fixtureExecutors, makeMockResponse } from "./_mock.ts";
import { insertWorkspace, insertSession, openMigrated } from "./_db.ts";
import { type Db } from "../../src/sql/Db.ts";
import { waitForDb, waitFor } from "./_rpc.ts";
import { modelOperation } from "./_sessions.ts";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { Module as McpModule } from "@plurnk/plurnk-mcp";
import { viableWindow } from "./_provider.ts";
import { parseLogRecords } from "../LogRecords.ts";
import { mcpEnvironment, stdioEntry, MCP_CONTROLS, httpEntry, mcpFixture } from "./_mcp-config.ts";
import { McpServer, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server";
import { serveMcpHttp } from "../../../plurnk-mcp/test/http-fixture.ts";

describe("functionality-parity", () => {
// {§functionality-coordinator} — lifecycle parity across the real
// families. One family-neutral matrix runs against Agent Skills and MCP
// with their representative standards peers beneath: the
// same client verbs, the same model verbs through the real proposal boundary,
// the same hotload/withdrawal at the next packet, the same persistence,
// shared visibility, workspace isolation, concurrency, and rollback. No step encodes a family's
// management grammar; only the definition payloads and the liveness probe differ.

type Definition = { readonly alias: string; readonly definition: object; readonly probe: (context: Context) => Promise<number> };

interface Context {
    readonly daemon: Daemon;
    readonly db: Db;
    readonly workspaceId: number;
    readonly modelSessionId: number;
    // The person whose client operations probe the workspace ({§connection-lifecycle}).
    readonly actor: string;
}

interface Family {
    readonly family: string;
    readonly documentOf: (alias: string) => string;
    readonly service: Definition;              // enabled by default from configuration
    readonly addable: Definition;              // a second live definition
    readonly conflicting: Definition;          // same alias as addable, different definition
    readonly unreachable: Definition;          // admits, fails preparation
    readonly replacementUnavailable: object;
    readonly attachmentIdentity?: (context: Context) => Promise<number>;
    readonly discover: Readonly<Record<string, unknown>>;
    readonly collidingAlias?: string;          // a publication the host refuses
    readonly projectRoot?: string;             // the workspace's project root, when the family needs one
    readonly teaching: RegExp;                 // a phrase only the family's authored docs/<family>.md body carries
    boot(db: Db, provider: Mock): Promise<{ daemon: Daemon }>;
    close(): Promise<void>;
}

class PacketCapturingMock extends Mock {
    readonly requests: string[] = [];

    override generate(...args: Parameters<Mock["generate"]>): ReturnType<Mock["generate"]> {
        this.requests.push(args[0].messages.filter((m) => m.role !== "assistant").map(chatMessageText).join("\n\n"));
        return super.generate(...args);
    }
}

const parseOne = (input: string): PlurnkStatement => {
    const parsed = PlurnkParser.parseStatements(input, { executors: fixtureExecutors(input) });
    const item = parsed.items.find((x) => x.kind === "statement");
    if (item?.kind !== "statement") throw new Error(`no statement parsed from ${input}`);
    return item.statement;
};

const LIVE = new Set([102, 200]);
// Absent: unknown or disabled (404/501) or unavailable with its exact Problem (5xx).
const isAbsent = (status: number): boolean => status >= 400;

// A person's operation, acting for the context's model session ({§connection-lifecycle}).
const dispatch = async (context: Context, statement: PlurnkStatement) => (await context.daemon.dispatchClientAction({
    workspaceId: context.workspaceId, actor: context.actor, contextSessionId: context.modelSessionId, statements: [statement],
}))[0];

// Generated documents are workspace resources ({§session-scheme}): the client reads them,
// leaving the model session's packets to the loops under test.
const documentPresent = async (context: Context, pathname: string): Promise<number> => {
    const target = pathname.includes("://") ? pathname : `mcp://${pathname}`;
    return (await dispatch(context, parseOne(`await plurnk.read({"path":"${target}"});`))).status;
};

const problemOf = async (run: () => Promise<unknown>): Promise<ProblemDetails> => {
    try { await run(); } catch (error) {
        const problem = (error as { problem?: ProblemDetails }).problem ?? (error as OperationFailureError).result?.problem;
        assert.ok(problem !== undefined, `expected a Problem, got ${String(error)}`);
        return problem;
    }
    assert.fail("Expected the action to reject.");
};

const mockProvider = (): PacketCapturingMock => new PacketCapturingMock({
    contextWindow: viableWindow() * 2,
    responses: Array.from({ length: 12 }, () => makeMockResponse("await plurnk.done({\"text\":\"done\"});", 20)),
});

const packetLogRecords = (source: string): Array<Record<string, unknown>> => {
    const content = /(?:^|\n)## Log\n\n(?=### log:\/\/\/)([\s\S]*?)(?=\n\n## [^\n]+(?:\n|$)|$)/u.exec(source)?.[1];
    assert.notEqual(content, undefined, "the generated model request includes its Log section");
    return parseLogRecords(content!);
};

// ───────────────────────── families ─────────────────────────

const skillsFamily = async (): Promise<Family> => {
    const base = await mkdtemp(join(tmpdir(), "plurnk-parity-skills-"));
    const home = join(base, "home");
    const project = join(base, "project");
    const sourceA = join(base, "source-a");
    const sourceB = join(base, "source-b");
    const hostPaths = new HostPaths({ home, env: {} });
    const skill = async (root: string, name: string, description: string) => {
        await mkdir(join(root, name), { recursive: true });
        await writeFile(join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\nUse ${name}.\n`);
    };
    await mkdir(project, { recursive: true });
    await mkdir(home, { recursive: true });
    const emptySource = join(base, "empty-source");
    await mkdir(emptySource);
    await skill(hostPaths.projectSkillsDir(project), "grep", "Find text");
    await skill(sourceA, "extra", "Extra from source A");
    await skill(sourceB, "extra", "Extra from source B");
    const doc = (alias: string) => `skill://${alias}/SKILL.md`;
    const probe = (alias: string) => (context: Context) => documentPresent(context, doc(alias));
    return {
        family: "skills",
        documentOf: doc,
        teaching: /## Adding/u,
        service: { alias: "grep", definition: { source: join(hostPaths.projectSkillsDir(project), "grep") }, probe: probe("grep") },
        addable: { alias: "extra", definition: { source: sourceA }, probe: probe("extra") },
        conflicting: { alias: "extra", definition: { source: sourceB }, probe: probe("extra") },
        unreachable: { alias: "ghost", definition: { source: sourceA }, probe: probe("ghost") },
        replacementUnavailable: { source: emptySource },
        discover: { source: sourceA },
        boot: async (db, provider) => {
            const daemon = new Daemon({ db, provider, hostPaths });
            return { daemon };
        },
        close: () => rm(base, { recursive: true, force: true }),
        projectRoot: project,
    };
};

const mcpFamily = async (): Promise<Family> => {
    const echo = fileURLToPath(new URL("../../../plurnk-mcp/test/fixtures/echo-server.mjs", import.meta.url));
    const legacy = fileURLToPath(new URL("../../../plurnk-mcp/test/fixtures/legacy-server.mjs", import.meta.url));
    // {§mcp-configuration}
    const home = await mkdtemp(join(tmpdir(), "plurnk-parity-mcp-"));
    const hostPaths = new HostPaths({ home, env: {} });
    // {§mcp-module} — a registry answering exactly as the MCP Registry does.
    const registry = createServer((_request, response) => {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ servers: [{ server: {
            name: "io.github.example/example-server", version: "1.0.0", description: "An example server.",
            packages: [{ registryType: "npm", identifier: "@example/server", version: "1.0.0", transport: { type: "stdio" } }],
        } }] }));
    });
    await new Promise<void>((res) => registry.listen(0, "127.0.0.1", res));
    const registryUrl = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    // A started stream is an active request; the probe waits for its results
    // channel to close so a following mutation meets a quiescent server.
    const exec = (alias: string, tool: string) => async (context: Context) => {
        const before = (await execOutputEntries(context.db, context.workspaceId, alias)).length;
        const { status } = await dispatch(context, parseOne(`await ${alias}.${tool}({"message":"parity"});`));
        if (status !== 200) return status;
        await waitForDb(async () => {
            const outputs = await execOutputEntries(context.db, context.workspaceId, alias);
            if (outputs.length <= before) return false;
            for (const { pathname } of outputs) {
                const channel = await context.db.test_get_channel_by_pathname_scheme.get<{ state: string }>({ pathname, scheme: "exec", name: "body" });
                if (channel !== undefined && channel.state !== "closed" && channel.state !== "errored") return false;
            }
            return true;
        }, (closed) => closed, { timeoutMs: 20_000 });
        return status;
    };
    // The echo tool declares readOnlyHint, so a client execution of it runs ungated; the legacy one proposes.
    const server = (file: string) => ({ type: "stdio", command: "node", args: [file], env: { PLURNK_MCP_TEST_LAUNCH: "1" } });
    return {
        family: "mcp",
        teaching: /## discover, then add/u,
        documentOf: (alias) => `mcp:///${alias}.md`,
        service: { alias: "fixture", definition: server(echo), probe: exec("fixture", "echo") },
        addable: { alias: "extra", definition: server(echo), probe: exec("extra", "echo") },
        conflicting: { alias: "extra", definition: server(legacy), probe: exec("extra", "legacy_echo") },
        unreachable: { alias: "ghost", definition: server(join(tmpdir(), "no-such-mcp-server.mjs")), probe: exec("ghost", "echo") },
        replacementUnavailable: server(join(tmpdir(), "no-such-mcp-server.mjs")),
        attachmentIdentity: async (context) => {
            const after = (await execOutputEntries(context.db, context.workspaceId, "extra")).length;
            assert.equal((await dispatch(context, parseOne("await extra.launch({});"))).status, 200);
            const result = await awaitExecOutcome(context.db, { workspaceId: context.workspaceId, scheme: "extra", channel: "body", after });
            assert.equal(typeof result.pid, "number");
            return result.pid as number;
        },
        discover: { query: "example" },
        collidingAlias: "sh",
        boot: async (db, provider) => {
            const daemon = new Daemon({ db, provider, hostPaths });
            daemon.registerModule(McpModule.init({ env: { ...mcpEnvironment({ fixture: stdioEntry("echo-server.mjs") }), PLURNK_MCP_REGISTRY_URL: registryUrl, PLURNK_MCP_REGISTRY_LIMIT: "5" } }), "@plurnk/plurnk-mcp");
            return { daemon };
        },
        close: async () => {
            await new Promise<void>((res) => registry.close(() => res()));
            await rm(home, { recursive: true, force: true });
        },
    };
};

// ───────────────────────── the matrix ─────────────────────────

const matrix = async (family: Family): Promise<void> => {
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `parity-${family.family}-${crypto.randomUUID()}`);
    if (family.projectRoot !== undefined) await db.test_set_workspace_root.run({ id: workspaceId, project_root: family.projectRoot });
    const model = await insertSession(db, workspaceId, null, "model", "model");
    const peer = await insertSession(db, workspaceId, null, "peer", "model");
    for (const sessionId of [model, peer]) await ownSession(db, workspaceId, sessionId);
    const personA = TEST_OWNER;
    const personB = "test://secondary";
    let provider = mockProvider();
    let { daemon } = await family.boot(db, provider);
    await daemon.start();
    const context = (modelSessionId = model, actor = personA): Context => ({ daemon, db, workspaceId, modelSessionId, actor });
    // A client retries the one retryable refusal: 409 workspace-busy while a
    // just-settled stream still holds the workspace ({§module-workspace-residency}).
    const invoke = async <T>(verb: string, params: Readonly<Record<string, unknown>>): Promise<T> => {
        for (let attempt = 0; ; attempt++) {
            try {
                return await daemon.invokeModuleAction(`workspace.${family.family}.${verb}`, params, { scope: "workspace", workspaceId }) as T;
            } catch (error) {
                const problem = (error as { problem?: ProblemDetails }).problem ?? (error as OperationFailureError).result?.problem;
                if (problem?.type.endsWith("/workspace-busy") && attempt < 100) {
                    await new Promise((r) => setTimeout(r, 20));
                    continue;
                }
                throw error;
            }
        }
    };
    type Listed = { alias: string; origin: string; state: string; definition: object; problem?: ProblemDetails };
    const listed = async (): Promise<Listed[]> => (await invoke<{ definitions: Listed[] }>("list", {})).definitions;
    const stateOf = async (alias: string): Promise<string | undefined> => (await listed()).find((entry) => entry.alias === alias)?.state;
    const live = async (definition: Definition, sessionId = model, actor = personA): Promise<boolean> => {
        const status = await definition.probe(context(sessionId, actor));
        assert.ok(LIVE.has(status) || isAbsent(status), `${family.family}: probe of ${definition.alias} answered ${status}`);
        return LIVE.has(status);
    };
    const document = (alias: string) => documentPresent(context(), family.documentOf(alias));
    // Model verbs: the model's own operations through the plurnk execution manager, which streams JSON
    // into its output entry; its owner reviews what they propose.
    const exec = (program: string) => modelOperation(daemon, db, { workspaceId, sessionId: model, statement: parseOne(program) });
    const verbResult = () => awaitExecOutcome(db, { workspaceId, scheme: "plurnk", timeoutMs: 10_000 });
    const proposals: number[] = [];
    const events: Array<{ method: string; params: unknown }> = [];
    let unsubscribe = daemon.subscribeToEvents((_w, method, params) => {
        events.push({ method, params });
        if (method === "xyz.plurnk.loop.proposal") proposals.push((params as { logEntryId: number }).logEntryId);
    });
    // An execution verb starts a stream: the dispatch reports `started`, the verb's
    // JSON outcome closes the family's results channel, and an accepted
    // mutation's publication settles at the turn boundary.
    const proposed = async (program: string, decision: "accept" | "reject") => {
        const seen = proposals.length;
        const outputsBefore = (await execOutputEntries(db, workspaceId, "plurnk")).length;
        const pending = exec(program);
        await waitFor(() => proposals, (list) => list.length > seen, { timeoutMs: 10_000 });
        await daemon.resolveProposal(proposals[seen], { decision }, { workspaceId, address: TEST_OWNER });
        const result = await pending;
        if (decision === "accept") {
            await waitForDb(async () => (await execOutputEntries(db, workspaceId, "plurnk")).length, (count) => count > outputsBefore, { timeoutMs: 10_000 });
            await verbResult();
            await daemon.settleFunctionality(workspaceId);
        }
        return result;
    };
    // A model loop: the next packet is what the model actually sees.
    const nextPacket = async (): Promise<string> => {
        const before = provider.requests.length;
        const started = await daemon.runLoop({ workspaceId, sessionId: model, prompt: `parity ${provider.requests.length}` });
        await waitFor(() => events.filter((e) => e.method === "xyz.plurnk.loop.terminated" && (e.params as { loopId?: number }).loopId === started.loopId), (t) => t.length > 0, { timeoutMs: 20_000 });
        const packet = provider.requests[before];
        assert.ok(packet !== undefined, `${family.family}: the loop produced no packet`);
        return packet;
    };
    const add = (definition: Definition) => invoke<{ status: number; definition: { state: string } }>("add", { alias: definition.alias, ...definition.definition });

    try {
        // 1. Registration: the common actions, nothing family-specific in the grammar.
        assert.deepEqual(
            daemon.listModuleActions().map(({ name }) => name).filter((name) => name.startsWith(`workspace.${family.family}.`) && !name.includes(".oauth.") && !name.includes(".secrets.") && !name.includes(".events.") && !name.endsWith(".complete") && !name.endsWith(".skills") && !name.endsWith(".declaredSkills")).toSorted(),
            ["add", "disable", "discover", "enable", "list", "remove", "replace"].map((verb) => `workspace.${family.family}.${verb}`),
        );
        // 2. Inspection is passive; real use activates the service definition.
        assert.equal(await stateOf(family.service.alias), "dormant");
        assert.equal((await listed()).find((entry) => entry.alias === family.service.alias)?.origin, "host");
        assert.equal(await live(family.service), true, "the configured definition is live");
        assert.equal(await stateOf(family.service.alias), "active");
        assert.equal(await document(family.service.alias), 200, "the active definition has its generated document");
        // {§functionality-model-projection} — real installed managers use the same schema documents as attached tools.
        const references = await daemon.engine.referenceEntries(workspaceId);
        const managerDoc = references.find(({ scheme, pathname }) => scheme === "mcp" && pathname === "/plurnk.md")!;
        const toolSchemaPath = `/plurnk/${family.family}.json`;
        const toolDoc = references.find(({ scheme, pathname }) => scheme === "mcp" && pathname === toolSchemaPath)!;
        assert.ok(managerDoc && toolDoc, "the manager catalog materializes its input schema");
        assert.ok(managerDoc.content.includes(`\`${family.family}\` \`{`));
        const toolSchema = JSON.parse(toolDoc.content) as { description?: string; properties?: Record<string, unknown> };
        assert.ok(toolSchema.properties?.alias !== undefined, "the tool schema publishes alias on named families");
        assert.equal(toolSchema.properties?.name, undefined, "the tool schema does not split-brain on name");
        // {§functionality-model-projection} — bare { alias } (and RENO { name }) inspects a single entry read-only without a proposal gate.
        const proposalsBeforeInspect = proposals.length;
        const inspectFound = await exec(`await plurnk.${family.family}(${JSON.stringify({ alias: family.service.alias })});`);
        assert.equal(inspectFound.status, 200);
        const inspectFoundBody = await verbResult() as { family?: string; alias?: string; definition?: { alias?: string; origin?: string } };
        assert.equal(inspectFoundBody.family, family.family);
        assert.equal(inspectFoundBody.alias, family.service.alias);
        assert.equal(inspectFoundBody.definition?.alias, family.service.alias);
        const inspectReno = await exec(`await plurnk.${family.family}(${JSON.stringify({ name: family.service.alias })});`);
        assert.equal(inspectReno.status, 200);
        const inspectMissing = await exec(`await plurnk.${family.family}(${JSON.stringify({ alias: "missing-parity-alias" })});`);
        assert.equal(inspectMissing.status, 404);
        assert.equal(proposals.length, proposalsBeforeInspect, "single-alias inspection runs as read without triggering host proposals");
        // {§functionality-model-projection} — the adapter package's docs/<family>.md rides inside the family tool schema description.
        assert.match(String(toolSchema.description), family.teaching, `${toolSchemaPath} carries its authored teaching body`);
        assert.equal(await documentPresent(context(), toolSchemaPath), 200,
            "the full schema is materialized in the workspace's generated subtree");
        if (family.family === "mcp") {
            type Property = { readonly description?: string; readonly $ref?: string };
            type McpDefinition = { readonly description?: string; readonly properties?: Readonly<Record<string, Property>> };
            const schema = Validator.schemaByRef("https://schemas.plurnk.xyz/v0/McpServerDefinition.json") as { readonly $defs: Readonly<Record<string, McpDefinition>> } | undefined;
            assert.ok(schema);
            assert.ok(toolSchema.properties?.command !== undefined && toolSchema.properties?.url !== undefined, "both transport branches reach the model");
            const described = (property: Property): boolean => typeof property.description === "string"
                || (property.$ref !== undefined && typeof schema.$defs[property.$ref.split("/").at(-1)!]?.description === "string");
            for (const branch of ["stdio", "streamableHttp"]) {
                assert.ok(Object.values(schema.$defs[branch]?.properties ?? {}).every(described), `every ${branch} input field is described, directly or through its definition`);
            }
        }
        // 3. Discovery from the representative source is inert.
        const discovered = await invoke<{ candidates: Array<{ alias?: string; provenance: { kind: string; source: string } }> }>("discover", family.discover);
        assert.ok(discovered.candidates.length > 0, "the representative source yields candidates");
        assert.ok(discovered.candidates.every(({ provenance }) => typeof provenance.kind === "string" && typeof provenance.source === "string"), "every candidate carries exact provenance");
        assert.equal((await listed()).some((entry) => discovered.candidates.some((candidate) => candidate.alias === entry.alias && entry.origin === "workspace")), false, "discovery added nothing");
        // 4. Client add → live and documented before the next operation.
        assert.equal(await live(family.addable), false, "the alias is absent before add");
        const added = await add(family.addable);
        assert.equal(added.status, 201);
        assert.equal(added.definition.state, "active");
        assert.equal(await live(family.addable), true, "add hotloads the definition before the next operation");
        assert.equal(await document(family.addable.alias), 200);
        if (family.family === "mcp") assert.equal(await documentPresent(context(), "mcp:///extra/echo.json"), 200);
        // 5. Publication evidence is the verb outcome plus the document itself;
        // maintenance receipts never ride the packet (#338 — a receipt answers
        // an asker, and reconciliation turns have none).
        const afterAdd = await nextPacket();
        assert.equal(packetLogRecords(afterAdd).some(({ logPath: path, path: target }) =>
            typeof path === "string" && path.endsWith("/edit") && target === family.documentOf(family.addable.alias)), false, "no reconciliation EDIT receipt rides the packet");
        assert.equal((await invoke<{ definition: { state: string } }>("disable", { alias: family.addable.alias })).definition.state, "disabled");
        assert.equal(await live(family.addable), false, "disable withdraws the definition before the next operation");
        assert.equal(await document(family.addable.alias), 404, "disable withdraws the generated document");
        if (family.family === "mcp") assert.equal(await documentPresent(context(), "mcp:///extra/echo.json"), 404,
            "disable withdraws the child schema as well as its family catalog");
        const afterDisable = await nextPacket();
        assert.equal(packetLogRecords(afterDisable).some(({ logPath: path, path: target }) =>
            typeof path === "string" && path.endsWith("/kill") && target === family.documentOf(family.addable.alias)), false, "no reconciliation KILL receipt rides the packet (#338)");
        assert.equal((await invoke<{ definition: { state: string } }>("enable", { alias: family.addable.alias })).definition.state, "active");
        if (family.family === "mcp") assert.equal(await documentPresent(context(), "mcp:///extra/echo.json"), 200);
        assert.equal(await live(family.addable), true);
        // 6. Enabled-unavailable: an accepted model add of an unreachable peer publishes unavailable with its exact Problem;
        //    the explicit client retry rejects with the same Problem; remove recovers.
        const viaModel = await proposed(`await plurnk.${family.family}(${JSON.stringify({ alias: family.unreachable.alias, ...family.unreachable.definition })});`, "accept");
        assert.equal(viaModel.status, 201, "the accepted add reports creation, with resource readiness in its body");
        await exec(`await plurnk.${family.family}();`);
        const downListed = (await listed()).find((entry) => entry.alias === family.unreachable.alias);
        assert.equal(downListed?.state, "unavailable");
        assert.ok((downListed?.problem?.status ?? 0) >= 400, "the enabled definition keeps its exact Problem");
        assert.equal(await live(family.unreachable), false);
        assert.equal(await document(family.unreachable.alias), 404, "an unavailable definition publishes no document");
        const retried = await problemOf(() => invoke("enable", { alias: family.unreachable.alias }));
        assert.equal(retried.type, downListed?.problem?.type, "an explicit retry reports the same exact Problem");
        assert.equal((await invoke<{ removed: boolean }>("remove", { alias: family.unreachable.alias })).removed, true);
        assert.equal(await stateOf(family.unreachable.alias), undefined);
        // 7. Model verbs through the generated manager: read ungated, host verbs propose, rejection performs nothing.
        assert.equal((await exec(`await plurnk.${family.family}();`)).status, 200);
        assert.equal((await verbResult()).family, family.family);
        const rejected = await proposed(`await plurnk.${family.family}(${JSON.stringify({ alias: family.addable.alias, remove: true })});`, "reject");
        assert.equal(rejected.status, 400, "a rejected proposal settles 400");
        assert.equal(await stateOf(family.addable.alias), "active", "rejection changed nothing");
        assert.equal(await live(family.addable), true);
        const viaModelDisable = await proposed(`await plurnk.${family.family}(${JSON.stringify({ alias: family.addable.alias, enabled: false })});`, "accept");
        assert.equal(viaModelDisable.status, 200);
        assert.equal(await live(family.addable), false, "an accepted model mutation is published before the next operation");
        await invoke("enable", { alias: family.addable.alias });
        // 8. A client add the service refuses rejects and persists nothing (rollback).
        const refused = await problemOf(() => add(family.unreachable));
        assert.ok(refused.status >= 400);
        assert.equal(await stateOf(family.unreachable.alias), undefined, "a rejected client add persists nothing");
        if (family.collidingAlias !== undefined) {
            await assert.rejects(() => add({ ...family.addable, alias: family.collidingAlias! }));
            assert.equal(await stateOf(family.collidingAlias), undefined, "a publication the host refuses rolls back");
            assert.equal(await live(family.service), true, "the previous snapshot stays authoritative");
        }
        // 9. Independent sessions and people see and use the workspace state.
        assert.equal(await live(family.addable, peer, personB), true, "a second person, acting for an independent session, uses the same workspace definition");
        await invoke("disable", { alias: family.addable.alias });
        assert.equal(await live(family.addable, peer, personB), false, "a mutation through one client is observed by the other");
        await invoke("enable", { alias: family.addable.alias });
        // 10. Reapplying identical configuration is idempotent; a conflicting alias cannot silently replace it.
        assert.equal((await add(family.addable)).status, 200);
        const conflict = await problemOf(() => add(family.conflicting));
        assert.equal(conflict.type, "https://problems.plurnk.xyz/functionality/alias-exists");
        assert.equal(await live(family.addable, peer), true, "the rejected replacement did not withdraw the shared definition");
        // {§functionality-replacement} Both projections keep the old attachment on failure and
        // publish a complete replacement only on success. Disabled replacements stay offline.
        const beforeReplacement = (await listed()).find(({ alias }) => alias === family.addable.alias);
        const attachment = await family.attachmentIdentity?.(context());
        for (const caller of ["action", "operation"] as const) {
            const params = { alias: family.addable.alias, ...family.replacementUnavailable };
            let problem: ProblemDetails;
            if (caller === "action") problem = await problemOf(() => invoke("replace", params));
            else {
                await proposed(`await plurnk.${family.family}(${JSON.stringify(params)});`, "accept");
                problem = (await verbResult()).problem as ProblemDetails;
            }
            assert.equal(problem.type, refused.type, "the failed replacement reports its preparation problem");
            assert.deepEqual((await listed()).find(({ alias }) => alias === family.addable.alias), beforeReplacement);
            assert.equal(await live(family.addable, peer), true, `${caller} failure leaves the old capability usable`);
            if (attachment !== undefined) assert.equal(await family.attachmentIdentity!(context()), attachment,
                "a failed replacement preserves the actual server process, not just a re-created configuration");
        }
        const replacement = { alias: family.addable.alias, ...family.conflicting.definition };
        await proposed(`await plurnk.${family.family}(${JSON.stringify(replacement)});`, "accept");
        assert.equal((await verbResult()).status, 200);
        assert.deepEqual((await listed()).find(({ alias }) => alias === family.addable.alias)?.definition, family.conflicting.definition);
        if (family.family === "mcp") {
            assert.equal(await documentPresent(context(), "mcp:///extra/echo.json"), 404, "the old tool schema is withdrawn");
            assert.equal(await documentPresent(context(), "mcp:///extra/legacy_echo.json"), 200, "the new server's tool schema is published");
            const seen = proposals.length;
            const execution = exec(`await extra.legacy_echo(${JSON.stringify({ text: "replacement works" })});`);
            await waitFor(() => proposals, (list) => list.length > seen, { timeoutMs: 10_000 });
            await daemon.resolveProposal(proposals[seen], { decision: "accept" }, { workspaceId, address: TEST_OWNER });
            assert.equal((await execution).status, 200);
            const output = await waitForDb(async () => {
                const entries = await execOutputEntries(db, workspaceId, "extra");
                const latest = entries.toSorted((left, right) => right.id - left.id)[0];
                if (latest === undefined) return undefined;
                return db.test_get_channel_by_pathname_scheme.get<{ content: string; state: string }>({ pathname: latest.pathname, scheme: "exec", name: "body" });
            }, (channel) => channel?.state === "closed", { timeoutMs: 10_000 });
            assert.equal(output?.content, "legacy echo: replacement works", "the replacement's actual tool is callable");
        } else assert.equal(await live(family.conflicting, peer), true);
        await invoke("disable", { alias: family.addable.alias });
        const offline = await invoke<{ status: number; definition: Listed }>("replace", {
            alias: family.addable.alias, ...family.replacementUnavailable,
        });
        assert.equal(offline.status, 200);
        assert.equal(offline.definition.state, "disabled");
        assert.deepEqual(offline.definition.definition, family.replacementUnavailable);
        await invoke("replace", { alias: family.addable.alias, ...family.addable.definition });
        assert.equal(await stateOf(family.addable.alias), "disabled");
        await invoke("enable", { alias: family.addable.alias });
        const restoredAttachment = await family.attachmentIdentity?.(context());
        await invoke("replace", { alias: family.addable.alias, ...family.addable.definition });
        if (restoredAttachment !== undefined) assert.equal(await family.attachmentIdentity!(context()), restoredAttachment,
            "an identical replacement keeps its current attachment");
        // 11. A child's environment remains the same shared workspace, not a copied snapshot.
        const child = await insertSession(db, workspaceId, model, "child", "model");
        assert.equal(await live(family.addable, child), true);
        await invoke("disable", { alias: family.addable.alias });
        assert.equal(await live(family.addable, child), false, "an existing child sees workspace withdrawal");
        await invoke("enable", { alias: family.addable.alias });
        assert.equal(await live(family.addable, child), true, "the same child sees re-enablement without re-instantiation");
        assert.equal(await stateOf(family.addable.alias), "active");
        // 12. Concurrent mutations serialize to one consistent outcome.
        const completedMutations: string[] = [];
        await Promise.all(["disable", "enable", "disable", "enable"].map(async (verb) => {
            const expected = verb === "enable" ? "active" : "disabled";
            const result = await invoke<{ definition: { state: string } }>(verb, { alias: family.addable.alias });
            assert.equal(result.definition.state, expected, "each successful mutation reports its published state");
            completedMutations.push(expected);
        }));
        assert.equal(completedMutations.length, 4);
        const settled = await stateOf(family.addable.alias);
        assert.equal(settled, completedMutations.at(-1), "the last completed mutation wins, including client retries");
        assert.equal(await live(family.addable), settled === "active", "liveness agrees with the listed state");
        // 13. Restart reconstructs one shared workspace environment.
        assert.equal((await invoke<{ definition: { state: string } }>("enable", { alias: family.addable.alias })).definition.state, "active");
        unsubscribe();
        await daemon.stop();
        provider = mockProvider();
        ({ daemon } = await family.boot(db, provider));
        await daemon.start();
        unsubscribe = daemon.subscribeToEvents(() => {});
        assert.equal(await stateOf(family.service.alias), "dormant");
        assert.equal(await stateOf(family.addable.alias), "dormant", "the workspace definition survives without activation");
        assert.equal(await live(family.addable), true);
        assert.equal(await stateOf(family.service.alias), "active");
        assert.equal(await stateOf(family.addable.alias), "active");
        assert.equal(await document(family.addable.alias), 200);
        assert.equal(await live(family.addable, child), true, "the child sees the restored workspace definition");
        assert.equal(await live(family.addable, peer), true, "the independent session sees the same definition");
        // 14. Remove forgets the workspace definition and withdraws its capability.
        assert.equal((await invoke<{ removed: boolean }>("remove", { alias: family.addable.alias })).removed, true);
        assert.equal(await live(family.addable), false);
        assert.equal(await document(family.addable.alias), 404);
    } finally {
        unsubscribe();
        await daemon.stop();
        await db.close();
    }
};

for (const make of [skillsFamily, mcpFamily]) {
    test(`{§functionality-coordinator} lifecycle parity: ${make.name.replace("Family", "")}`, async () => {
        const family = await make();
        try {
            await matrix(family);
        } finally {
            await family.close();
        }
    });
}
});

describe("workspace-functionality", () => {
test("{§module-workspace-residency}: MCP definitions belong to the workspace, not to any session", async (t) => {
    const server = await serveMcpHttp(t, createMcpHandler(() => {
        const mcp = new McpServer({ name: "shared-fixture", version: "1.0.0" });
        mcp.registerTool("echo", {
            inputSchema: fromJsonSchema({ type: "object", additionalProperties: false }),
            annotations: { readOnlyHint: true },
        }, async () => ({ content: [{ type: "text", text: "workspace tool" }] }));
        mcp.registerResource("shared-item", "fixture://shared/item", { mimeType: "text/plain" }, async () => ({
            contents: [{ uri: "fixture://shared/item", mimeType: "text/plain", text: "shared resource" }],
        }));
        return mcp;
    }, { legacy: "reject", responseMode: "auto", keepAliveMs: 0 }));
    const { hostPaths, env: mcpEnv } = await mcpFixture(t, { shared: httpEntry(server.url) });
    const db = await openMigrated();
    const provider = new Mock({ contextWindow: 1_000_000, responses: [] });
    const daemon = new Daemon({ db, provider, nodeModulesPath: resolve("node_modules"), hostPaths });
    daemon.registerModule(McpModule.init({ env: { ...mcpEnv, ...MCP_CONTROLS } }), "@plurnk/plurnk-mcp");
    t.after(async () => { await daemon.stop(); await db.close(); });
    await daemon.start();
    const { workspaceId } = await daemon.createWorkspace({ name: "shared-functionality" });
    const other = await daemon.createWorkspace({ name: "other-functionality" });
    const action = (id: number, verb: string, params: Record<string, unknown> = {}) => daemon.invokeModuleAction(
        `workspace.mcp.${verb}`, params, { scope: "workspace", workspaceId: id },
    );
    const enabled = await action(workspaceId, "enable", { alias: "shared" }) as { definition: { state: string } };
    assert.equal(enabled.definition.state, "active", "the workspace connects its installed server with no session");
    const listed = await action(workspaceId, "list") as FunctionalityListResult;
    assert.equal(listed.definitions.find(({ alias }) => alias === "shared")?.state, "active");
    assert.deepEqual((await action(other.workspaceId, "list") as FunctionalityListResult).definitions.map(({ alias, state }) => ({ alias, state })),
        [{ alias: "shared", state: "dormant" }], "the workspace boundary remains real: another workspace holds no connection of this one's");
    const alice = await insertSession(db, workspaceId, null, "alice", "model");
    const bob = await insertSession(db, workspaceId, null, "bob", "model");
    assert.deepEqual((await action(workspaceId, "list") as FunctionalityListResult).definitions, listed.definitions,
        "creating sessions neither copies nor redefines the shared environment");
    const read = PlurnkParser.parseStatements("await plurnk.read({\"path\":\"shared:///resources\",\"range\":\"1,-1\"});", { executors: fixtureExecutors("await plurnk.read({\"path\":\"shared:///resources\",\"range\":\"1,-1\"});") }).items[0];
    assert.equal(read?.kind, "statement");
    if (read?.kind !== "statement") throw new Error("Expected one READ");
    for (const sessionId of [alice, bob]) {
        const docs = await daemon.engine.referenceEntries(workspaceId);
        assert.ok(
            docs.some(({ scheme, pathname, content }) => scheme === "mcp" && pathname === "/shared.md" && content.includes("`echo` `{}`")),
            "every session discovers the same enabled tool",
        );
        // The session's own READ.
        const catalog = await modelOperation(daemon, db, { workspaceId, sessionId, statement: read.statement });
        assert.equal(catalog.status, 200, JSON.stringify(catalog));
        assert.match(String(catalog.content), /fixture:\/\/shared\/item/u);
    }
    await action(workspaceId, "disable", { alias: "shared" });
    assert.equal((await action(workspaceId, "list") as FunctionalityListResult).definitions[0]?.state, "disabled");
    const docs = await daemon.engine.referenceEntries(workspaceId);
    assert.equal(
        docs.some(({ scheme, pathname, content }) => scheme === "mcp" && pathname === "/shared.md" && content.includes("`echo` `{}`")),
        false,
        "disable changes the one shared discovery surface",
    );
    assert.equal((await action(other.workspaceId, "list") as FunctionalityListResult).definitions[0]?.state, "dormant",
        "disabling a server in one workspace leaves it enabled in another");
    assert.equal(provider.received.length, 0, "environment management never invokes a model");
});
});
