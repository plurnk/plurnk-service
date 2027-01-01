import test, { describe } from "node:test";
import assert from "node:assert/strict";
import Daemon from "../../src/server/Daemon.ts";
import GitMembership from "../../src/schemes/git-membership.ts";
import LoopLifecycle from "../../src/session/LoopLifecycle.ts";
import MembersFunctionality from "../../src/server/MembersFunctionality.ts";
import { ownSession, TEST_OWNER, serverProposals } from "./_approval.ts";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { promisify } from "node:util";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { type PlurnkStatement } from "@plurnk/plurnk-contracts";
import { OperationFailureError } from "../../src/sql/results.ts";
import { insertWorkspace, openMigrated, insertSession, insertLoop, rootWorkspace } from "./_db.ts";
import GitState from "../../src/schemes/git-state.ts";
import PacketBuilder from "../../src/packet/PacketBuilder.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import { Mock } from "@plurnk/plurnk-providers";
import { makeMockResponse, fixtureExecutors, mcpMockTurn } from "./_mock.ts";
import { waitForDb } from "./_rpc.ts";
import { modelOperation } from "./_sessions.ts";
import { type Db } from "../../src/sql/Db.ts";
import { awaitExecOutcome, execOutputEntries } from "./_execs.ts";
import { hermeticGitEnv } from "../../src/config/git-env.ts";

describe("members-functionality", () => {
// {§tools-resource-materialization} {§functionality-replacement}
const execFileP = promisify(execFile);

type Definition = { alias: string; origin: string; state: string; definition?: { glob: string; provenance?: { kind: string } }; detail?: { effect: string; pattern: string; matched: number; files: string[]; ignored: number } };
type Candidate = { alias?: string; definition: { glob: string }; provenance: { kind: string; source: string }; summary?: string; detail?: Record<string, unknown> };
type Receipt = { status: number; family: string; alias?: string; definitions?: Definition[]; removed?: true };

const parseOne = (input: string): PlurnkStatement => {
    const parsed = PlurnkParser.parseStatements(input, { executors: fixtureExecutors(input) });
    const item = parsed.items.find((x) => x.kind === "statement");
    if (item?.kind !== "statement") throw new Error(`no statement parsed from ${input}`);
    return item.statement;
};

const workspaceContext = (workspaceId: number) => ({ scope: "workspace" as const, workspaceId });

// A git project: README.md and big/tokenizer.json committed; loose.md, loose2.md, docs/guide.md
// untracked; ignored.log ignored.
const gitProject = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-members-"));
    const git = (args: string[]) => execFileP("git", args, { cwd: root, env: hermeticGitEnv() });
    await git(["init", "-q"]);
    await writeFile(join(root, ".gitignore"), "ignored.log\n");
    await writeFile(join(root, "README.md"), "# tracked\n");
    await mkdir(join(root, "big"), { recursive: true });
    await writeFile(join(root, "big", "tokenizer.json"), "{\"vocab\":[]}\n");
    await git(["add", ".gitignore", "README.md", "big/tokenizer.json"]);
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed"]);
    await writeFile(join(root, "loose.md"), "# loose\n");
    await writeFile(join(root, "loose2.md"), "# loose two\n");
    await writeFile(join(root, "ignored.log"), "secret\n");
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "docs", "guide.md"), "# guide\n");
    return root;
};

const withEnv = async (overrides: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> => {
    const prior = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try { await run(); } finally {
        for (const [key, value] of prior) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const memberOf = async (db: Db, workspaceId: number, pathname: string): Promise<boolean> =>
    (await db.crud_find_workspace_entry.get<{ id: number }>({
        workspace_id: workspaceId, scheme: "file", authority: "", pathname,
    })) !== undefined;

for (const decision of ["auto", "accept", "reject"] as const) test(`{§op-methods-op-dispatch} members ${decision} settles before a READ in the same model turn`, { timeout: 30_000 }, async (t) => {
    serverProposals(t, decision === "auto" ? "accept" : "review");
    const root = await gitProject();
    await withEnv({ PLURNK_SERVICE_EFFECT_READ: decision === "auto" ? "accept" : "review" }, async () => {
        const db = await openMigrated();
        const provider = new Mock({ contextWindow: 1_000_000, responses: [
            mcpMockTurn([
                `await plurnk.members(${JSON.stringify({ files: ["loose.md"] })});`,
                "await plurnk.read({\"path\":\"loose.md\"});",
                "await plurnk.note({\"text\":\"Review the admitted file.\"});",
            ].join("\n\n")),
            makeMockResponse("await plurnk.done({\"text\":\"Read the file.\"});"),
        ] });
        const daemon = new Daemon({ db, provider });
        const results: Array<{ status: number; body?: string }> = [];
        try {
            const workspaceId = await insertWorkspace(db, "ordered-members");
            await rootWorkspace(db, workspaceId, root);
            const sessionId = await insertSession(db, workspaceId, null, "reader", "model");
            if (decision !== "auto") await ownSession(db, workspaceId, sessionId);
            daemon.subscribeToRuntimeStream((_id, method, params) => {
                if (method !== "log/entry") return;
                const entry = (params as { entry: { origin: string; op: string | null; rx: { status: number; body?: string } } }).entry;
                if (entry.origin === "model" && entry.op === "read") {
                    results.push(entry.rx);
                }
            });
            await daemon.start();
            const loop = await daemon.runLoop({ workspaceId, sessionId, prompt: "Admit loose.md and read it.", maxTurns: 2 });
            if (decision !== "auto") {
                const proposals = await waitForDb(() => daemon.pendingProposals(workspaceId), (items) => items.length === 1);
                assert.equal(await memberOf(db, workspaceId, "loose.md"), false, "nothing publishes before approval");
                assert.deepEqual(results, [], "the next READ waits for the decision");
                await daemon.resolveProposal(proposals[0].logEntryId, { decision }, { workspaceId, address: TEST_OWNER });
                if (decision === "reject") {
                    // {§membership-auto-add} — the READ of the file still unadmitted proposes its admission in its turn,
                    // after the rejection settled; refused as well, the READ settles rejected.
                    const again = await waitForDb(() => daemon.pendingProposals(workspaceId), (items) => items.length === 1 && items[0].op === "read");
                    assert.deepEqual(results, [], "the READ waits for its own decision");
                    await daemon.resolveProposal(again[0].logEntryId, { decision: "reject" }, { workspaceId, address: TEST_OWNER });
                }
            }
            const lifecycle = new LoopLifecycle(db);
            await waitForDb(() => lifecycle.status(loop.loopId), (status) => status !== null && status >= 200);
            assert.deepEqual(results.map(({ status }) => status), [decision === "reject" ? 400 : 200], "the read observes the settled decision, not a merely started manager stream");
            assert.equal(await memberOf(db, workspaceId, "loose.md"), decision !== "reject");
        } finally { await daemon.stop(); await db.close(); }
    }).finally(() => rm(root, { recursive: true, force: true }));
});

const rows = async (db: Db, workspaceId: number): Promise<string[]> =>
    (await db.crud_list_workspace_constraints.all<{ effect: string; glob: string; source: string }>({ workspace_id: workspaceId }))
        .map(({ effect, glob, source }) => `${effect} ${glob} ${source}`);

const problemOf = async (run: () => Promise<unknown>): Promise<{ type?: string; status?: number; detail?: string; recovery?: string; alias?: string }> => {
    const error = await run().then(() => null, (cause: unknown) => cause);
    assert.ok(error instanceof OperationFailureError, `expected an OperationFailureError, got ${String(error)}`);
    return { ...error.result.problem, status: error.result.status };
};

test("{§find} members discovery, scans, exclusions and SQL agree on escaped filenames", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "plurnk-members-glob-"));
    const root = join(temporary, String.raw`base\[1]`);
    const intended = String.raw`dir\name/a.txt`;
    const neighbor = "dir/name/a.txt";
    const pattern = String.raw`dir\\name/*.txt`;
    const names = [intended, neighbor, "dirname/a.txt", "a*.txt", "a/b.txt"];
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider: null });
    try {
        for (const name of names) {
            await mkdir(dirname(join(root, name)), { recursive: true });
            await writeFile(join(root, name), name);
        }
        const workspaceId = await insertWorkspace(db, "members-escaped");
        await rootWorkspace(db, workspaceId, root);
        await daemon.start();
        const invoke = <T>(verb: string, params: Readonly<Record<string, unknown>>): Promise<T> =>
            daemon.invokeModuleAction(`workspace.members.${verb}`, params, workspaceContext(workspaceId)) as Promise<T>;
        const add = (...files: string[]) => invoke("add", { files });
        const definitions = async () => (await invoke<{ definitions: Definition[] }>("list", {})).definitions;
        const discover = async (query: string) => (await invoke<{ candidates: Candidate[] }>("discover", { query })).candidates[0];

        const preview = await discover(String.raw`dir\\name/a.txt`);
        assert.equal(preview.provenance.kind, "preview", "escape syntax is classified at the shared boundary");
        assert.match(preview.summary!, /^would include 1 file/u);
        await add(pattern);
        assert.equal(await memberOf(db, workspaceId, intended), true);
        assert.equal(await memberOf(db, workspaceId, neighbor), false);
        assert.deepEqual((await definitions()).find(({ alias }) => alias === pattern)?.detail?.files, [intended]);
        assert.deepEqual(await db.crud_constraint_including_by_definition.get({ workspace_id: workspaceId, key: intended }), { included: 1 });
        assert.equal(await db.crud_constraint_including_by_definition.get({ workspace_id: workspaceId, key: neighbor }), undefined);

        await add(String.raw`a\*.txt`);
        assert.equal(await memberOf(db, workspaceId, "a*.txt"), true);
        assert.equal(await memberOf(db, workspaceId, "a/b.txt"), false);
        await add("dir/name/*.txt");
        const exclusionPreview = await discover(`!${pattern}`);
        assert.match(exclusionPreview.summary!, /^would exclude 1 member/u);
        await add(`!${pattern}`);
        assert.equal(await memberOf(db, workspaceId, intended), false);
        assert.equal(await memberOf(db, workspaceId, neighbor), true);
        assert.deepEqual((await definitions()).find(({ alias }) => alias === `!${pattern}`)?.detail?.files, [intended]);
        assert.deepEqual(await db.crud_constraint_excluding.get({ workspace_id: workspaceId, key: intended }), { glob: pattern });
        assert.equal(await db.crud_constraint_excluding.get({ workspace_id: workspaceId, key: neighbor }), undefined);
    } finally {
        await daemon.stop();
        await db.close();
        await rm(temporary, { recursive: true, force: true });
    }
});

for (const boundary of ["startup", "workspace inspection"] as const) {
    test(`{§configuration-repair-path} ${boundary} preserves inspection of invalid members without publishing a winner`, async () => {
        const db = await openMigrated();
        const daemon = new Daemon({ db, provider: null });
        try {
            const workspaceId = await insertWorkspace(db, "ambiguous-members");
            if (boundary === "workspace inspection") await daemon.start();
            await withEnv({
                PLURNK_MEMBERS_DOCS: "docs/**",
                PLURNK_MEMBERS_docs: "src/**",
                PLURNK_MEMBERS_ENABLED: "1",
            }, async () => {
                if (boundary === "startup") await daemon.start();
                await assert.rejects(
                    () => daemon.invokeModuleAction(
                        "workspace.members.list", {}, workspaceContext(workspaceId),
                    ),
                    (error: unknown) => {
                        assert.ok(error instanceof OperationFailureError);
                        assert.equal(error.result.problem.type, "https://problems.plurnk.xyz/functionality/configuration-invalid");
                        assert.equal(error.result.problem.detail, "PLURNK_MEMBERS_DOCS is not a declared control; use a lowercase resource alias with underscores for hyphens and uppercase setting names.");
                        return true;
                    },
                );
                assert.deepEqual(await rows(db, workspaceId), [], "neither ambiguous definition changes membership");
            });
        } finally {
            await daemon.stop();
            await db.close();
        }
    });
}

test("{§tools-resource-materialization} {§functionality-replacement} client and model share one surface named by globs; the ceiling, the union, exclusion, ignore, list, and discover hold", async () => {
    const root = await gitProject();
    await withEnv({
        PLURNK_SERVICE_GIT_ALLOWED: "1",
        PLURNK_MEMBERS_docs: "docs/**",
        PLURNK_MEMBERS_ENABLED: "1",
    }, async () => {
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `members-${crypto.randomUUID()}`);
        await rootWorkspace(db, workspaceId, root);
        const model = await insertSession(db, workspaceId, null, "model", "model");
        await ownSession(db, workspaceId, model);
        const daemon = new Daemon({ db, provider: null });
        await daemon.start();
        const invoke = <T>(verb: string, params: Readonly<Record<string, unknown>>, _sessionId = model): Promise<T> =>
            daemon.invokeModuleAction(`workspace.members.${verb}`, params, workspaceContext(workspaceId)) as Promise<T>;
        const definitions = async (sessionId = model) => (await invoke<{ definitions: Definition[] }>("list", {}, sessionId)).definitions;
        const states = async (sessionId = model) => (await definitions(sessionId)).map(({ alias, origin, state }) => `${alias}:${origin}:${state}`);
        const discover = async (query: string) => (await invoke<{ candidates: Candidate[] }>("discover", { query })).candidates[0];
        // The model's own surface: its operations, reviewed by its owner.
        const operate = (program: string) => modelOperation(daemon, db, { workspaceId, sessionId: model, statement: parseOne(program) });
        const proposals: number[] = [];
        const unsubscribe = daemon.subscribeToEvents((_workspaceId, method, params) => {
            if (method === "xyz.plurnk.loop.proposal") proposals.push((params as { logEntryId: number }).logEntryId);
        });
        // The dispatched result and the completed JSON output report the same settlement.
        const outputs = async () => (await execOutputEntries(db, workspaceId, "plurnk")).length;
        const accepted = async (program: string) => {
            const seen = proposals.length;
            const before = await outputs();
            const pending = operate(program);
            while (proposals.length === seen) await new Promise((resolve) => setTimeout(resolve, 5));
            await daemon.resolveProposal(proposals[seen], { decision: "accept" }, { workspaceId, address: TEST_OWNER });
            const result = await pending;
            const outcome = await awaitExecOutcome(db, { workspaceId, scheme: "plurnk", after: before, timeoutMs: 60_000 }) as Receipt & { problem?: { type?: string; recovery?: string } };
            return { result, outcome };
        };
        const modelAdd = (...files: string[]) => accepted(`await plurnk.members(${JSON.stringify({ files })});`);
        try {
            // {§functionality-replacement} — the surface: no replace, and the add and select inputs are the family's own.
            assert.deepEqual(
                daemon.listModuleActions().map(({ name }) => name).filter((name) => name.startsWith("workspace.members.")).toSorted(),
                ["add", "disable", "discover", "enable", "list", "remove"].map((verb) => `workspace.members.${verb}`),
            );

            // The baseline: tracked is a member, loose is not ({§membership}).
            assert.equal(await memberOf(db, workspaceId, "README.md"), true);
            assert.equal(await memberOf(db, workspaceId, "loose.md"), false, "an untracked file is dark until added");
            // Service definitions from the operator's env and .env.defaults ride like PLURNK_MCP_*:
            // git:**, **/AGENTS.md, **/AGENTS.local.md, and docs/** are enabled by default, named by their glob,
            // and list says what each resolved to and which key declared it.
            assert.deepEqual(await states(), [
                "**/AGENTS.local.md:host:dormant",
                "**/AGENTS.md:host:dormant",
                "docs/**:host:dormant",
                "git:***:host:dormant".replace("***", "**"),
            ]);
            await invoke("enable", { file: "docs/**" });
            assert.deepEqual(await states(), [
                "**/AGENTS.local.md:host:active",
                "**/AGENTS.md:host:active",
                "docs/**:host:active",
                "git:**:host:active",
            ]);
            const invalid = await problemOf(() => invoke("add", { alias: "docs", definition: { glob: "docs/**" } }));
            assert.equal(invalid.type, "https://problems.plurnk.xyz/functionality/arguments-invalid", "an alias-named body is not the add input");
            assert.equal((await problemOf(() => invoke("enable", { alias: "docs" }))).type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
            assert.equal((await problemOf(() => invoke("add", { files: [] }))).type, "https://problems.plurnk.xyz/functionality/arguments-invalid", "add names at least one glob");
            const docsDef = (await definitions()).find((d) => d.alias === "docs/**");
            assert.deepEqual(docsDef?.definition, { glob: "docs/**", provenance: { kind: "host-configuration" } });
            assert.deepEqual((docsDef as { provenance?: object } | undefined)?.provenance, { kind: "environment", source: "PLURNK_MEMBERS_docs" });
            const gitDef = (await definitions()).find((d) => d.alias === "git:**");
            assert.deepEqual(gitDef?.detail, { effect: "include", pattern: "git:**", matched: 3, files: [".gitignore", "README.md", "big/tokenizer.json"], ignored: 0 });
            await daemon.settleFunctionality(workspaceId);
            // {§functionality-model-projection} — the tool doc and schema teach tracked-or-picked and the scope
            // lattice alongside the generated family tool, from plurnk-core/docs/members.md.
            const refs = await daemon.engine.referenceEntries(workspaceId);
            const plurnkDoc = refs.find(({ scheme, pathname }) => scheme === "mcp" && pathname === "/plurnk.md");
            const membersToolDoc = refs.find(({ scheme, pathname }) => scheme === "mcp" && pathname === "/plurnk/members.json");
            assert.ok(plurnkDoc && membersToolDoc, "the plurnk runtime doc and members tool schema are reference entries");
            const membersSchema = JSON.parse(membersToolDoc.content) as { description?: string; properties: Record<string, unknown> };
            assert.match(String(membersSchema.description), /## When a file you need is not a member/u, "the body teaches the recovery when a file is not a member");
            assert.match(String(membersSchema.description), /PLURNK_SERVICE_PROJECT_ROOT_BASE/u, "the body names the confinement boundary");
            assert.doesNotMatch(String(membersSchema.description), /git add/u, "no recovery asks the model to change the repository");
            assert.ok(Object.hasOwn(membersSchema.properties, "path"), "the tool schema teaches the unified path input");
            assert.doesNotMatch(String(membersSchema.description), /\breplace\b/iu, "the family serves no replace, so nothing teaches one");

            assert.equal(await memberOf(db, workspaceId, "docs/guide.md"), true, "an enabled service definition projects onto the overlay");
            assert.ok((await rows(db, workspaceId)).includes("include docs/** members"), "a human-authored definition projects with source members");
            assert.deepEqual((await definitions()).find((d) => d.alias === "docs/**")?.detail, { effect: "include", pattern: "docs/**", matched: 1, files: ["docs/guide.md"], ignored: 0 });
            // {§tools-resource-materialization} — the document is named by the glob, percent-encoded as one segment.
            await operate("await plurnk.read({\"path\":\"plurnk:///members/docs%2F%2A%2A.md\",\"range\":\"1,-1\"});");
            const doc = (await db.engine_list_workspace_entries.all<{ scheme: string; pathname: string; channel: string; content: string }>({ workspace_id: workspaceId }))
                .find((row) => row.scheme === "plurnk" && row.pathname === "/members/docs%2F%2A%2A.md" && row.channel === "body");
            assert.ok(doc !== undefined, "an enabled definition is one generated document under plurnk:///members/");
            assert.match(doc.content, /^# `docs\/\*\*`\n\n## Summary\n\ninclude `docs\/\*\*` → 1 file\n/u, "the document summary is what the glob resolved to");
            assert.match(doc.content, /\| origin \| host \|/u);

            // discover explains one file — tracked, included, ignored, untracked, absent — and
            // previews a glob without adding anything; a candidate is named by its glob.
            assert.equal((await discover("README.md")).provenance.kind, "member");
            assert.match(String((await discover("README.md")).summary), /tracked by git/u);
            assert.match(String((await discover("docs/guide.md")).summary), /included by `docs\/\*\*`/u);
            const loose = await discover("loose.md");
            assert.equal(loose.provenance.kind, "candidate");
            assert.equal(loose.alias, "loose.md");
            assert.deepEqual(loose.definition, { glob: "loose.md" });
            assert.equal((await discover("ignored.log")).provenance.kind, "ignored");
            assert.equal((await discover("nope.md")).provenance.kind, "absent");
            const preview = await discover("*.md");
            assert.equal(preview.provenance.kind, "preview");
            assert.equal(preview.alias, "*.md");
            assert.match(String(preview.summary), /would include 2 files \(1 already members, 0 gitignored/u);
            assert.deepEqual(preview.detail, {
                kind: "preview",
                effect: "include",
                pattern: "*.md",
                resolution: "glob",
                matched: 3,
                fresh: 2,
                alreadyMembers: 1,
                ignored: 0,
                files: ["loose.md", "loose2.md"],
            });
            const boundedPreview = await invoke<{ candidates: Array<{ detail?: { files?: string[] } }> }>("discover", { query: "*.md", limit: 1 });
            assert.equal(boundedPreview.candidates[0]?.detail?.files?.length, 1, "limit bounds structured preview paths");
            const excludePreview = await discover("!README.md");
            assert.match(String(excludePreview.summary), /would exclude 1 member: README\.md/u);
            assert.deepEqual(excludePreview.detail, {
                kind: "preview",
                effect: "exclude",
                pattern: "README.md",
                matched: 1,
                fresh: 1,
                alreadyMembers: 0,
                ignored: 0,
                files: ["README.md"],
            });
            assert.equal((await discover("README.md")).detail?.verdict, "member");
            assert.equal((await discover("nope.md")).detail?.verdict, "absent");
            assert.equal(await memberOf(db, workspaceId, "loose.md"), false, "discover admits nothing");
            assert.deepEqual(await states(), [
                "**/AGENTS.local.md:host:active",
                "**/AGENTS.md:host:active",
                "docs/**:host:active",
                "git:**:host:active",
            ], "discover records nothing");
            // {§functionality-replacement} `query` is the one input: `source` is refused by the
            // shared schema check, and a query naming no path or pattern by the family itself.
            assert.equal((await problemOf(() => invoke("discover", { source: "README.md" }))).type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
            const bare = await problemOf(() => invoke("discover", { query: "!" }));
            assert.equal(bare.type, "https://problems.plurnk.xyz/members/functionality/query-invalid");
            assert.equal(bare.detail, "'!' names no path or pattern.");

            // A client action adds a loose file: a workspace-origin definition, active, projected, member.
            // The receipt lists what the add admitted.
            const added = await invoke<Receipt>("add", { files: ["loose.md"] });
            assert.equal(added.status, 201);
            assert.equal(added.alias, undefined, "an addressing family's add receipt lists its definitions");
            assert.deepEqual(added.definitions?.map(({ alias, origin, state }) => `${alias}:${origin}:${state}`), ["loose.md:workspace:active"]);
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "loose.md"), true, "a client-added glob admits the file");
            assert.deepEqual(await states(), [
                "**/AGENTS.local.md:host:active",
                "**/AGENTS.md:host:active",
                "docs/**:host:active",
                "git:**:host:active",
                "loose.md:workspace:active",
            ]);
            assert.deepEqual((await definitions()).find((d) => d.alias === "loose.md")?.detail, { effect: "include", pattern: "loose.md", matched: 1, files: ["loose.md"], ignored: 0 });
            // Reapplying a definition is idempotent (200); naming it twice in one add is one definition.
            const again = await invoke<Receipt>("add", { files: ["loose.md", " loose.md "] });
            assert.equal(again.status, 200);
            assert.deepEqual(again.definitions?.map(({ alias }) => alias), ["loose.md"]);

            // Exact model paths include even gitignored files, while broad wildcard model globs mask .gitignore matches.
            const granted = await modelAdd("loose2.md", "ignored.log", "*.log");
            assert.equal(granted.outcome.status, 201, "the model's definitions are added and enabled");
            assert.deepEqual(
                granted.outcome.definitions?.map(({ alias, origin, state }) => `${alias}:${origin}:${state}`),
                ["loose2.md:workspace:active", "ignored.log:workspace:active", "*.log:workspace:active"],
            );
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "loose2.md"), true, "a model path inside the root is a member");
            assert.ok((await rows(db, workspaceId)).includes("include loose2.md model"), "a model-proposed definition projects with source model");
            assert.equal(await memberOf(db, workspaceId, "ignored.log"), true, "an exact model path includes a gitignored file");
            assert.deepEqual((await definitions()).find((d) => d.alias === "ignored.log")?.detail, { effect: "include", pattern: "ignored.log", matched: 1, files: ["ignored.log"], ignored: 0 });
            await invoke("remove", { file: "ignored.log" });
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "ignored.log"), false, "removing exact ignored.log leaves only wildcard *.log, which respects .gitignore");
            assert.deepEqual((await definitions()).find((d) => d.alias === "*.log")?.detail, { effect: "include", pattern: "*.log", matched: 0, files: [], ignored: 1 });
            // The same glob from the other authority is a different definition: the 409 names the way back.
            const taken = await modelAdd("loose.md");
            assert.equal(taken.outcome.status, 409);
            assert.equal(taken.outcome.problem?.type, "https://problems.plurnk.xyz/functionality/alias-exists");
            assert.equal(taken.outcome.problem?.recovery, "Remove it, then add it again.");
            assert.deepEqual((await definitions()).find((d) => d.alias === "loose.md")?.definition?.provenance, { kind: "client-action" }, "the client's definition stands");

            // An exclusion is a `!glob` definition: it removes a tracked member, list counts what it
            // removed, and discover names the exclusion. Remove names the glob.
            const excluded = await invoke<Receipt>("add", { files: ["!big/**"] });
            assert.equal(excluded.status, 201);
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "big/tokenizer.json"), false, "an exclusion removes a tracked file from membership");
            assert.ok((await rows(db, workspaceId)).includes("exclude big/** members"));
            assert.deepEqual((await definitions()).find((d) => d.alias === "!big/**")?.detail, { effect: "exclude", pattern: "big/**", matched: 1, files: ["big/tokenizer.json"], ignored: 0 });
            const gone = await discover("big/tokenizer.json");
            assert.equal(gone.provenance.kind, "excluded");
            assert.match(String(gone.summary), /excluded by `!big\/\*\*`/u);
            const removed = await invoke<Receipt>("remove", { file: "!big/**" });
            assert.deepEqual(removed, { status: 200, family: "members", alias: "!big/**", removed: true });
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "big/tokenizer.json"), true, "removing the exclusion restores the tracked member");
            const unknown = await problemOf(() => invoke("remove", { file: "!big/**" }));
            assert.equal(unknown.type, "https://problems.plurnk.xyz/functionality/alias-unknown");
            assert.equal(unknown.detail, "'!big/**' is not available to this workspace.");

            // Union across sessions, an exclusion wins: a child excludes what the parent included;
            // removal restores it.
            const child = await insertSession(db, workspaceId, model, "child", "model");
            const hidden = await invoke<Receipt>("add", { files: ["!loose.md"] }, child);
            assert.equal(hidden.status, 201);
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "loose.md"), false, "an exclusion from any session wins over an inclusion from another");
            await invoke("remove", { file: "!loose.md" }, child);
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "loose.md"), true, "removing the exclusion restores the union");

            // Disable changes the workspace membership; no child keeps a copied definition.
            const disabled = await invoke<Receipt>("disable", { file: "loose.md" });
            assert.equal(disabled.alias, "loose.md");
            assert.equal(disabled.definitions, undefined, "a select verb names the one definition it concerned");
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "loose.md"), false, "the shared inclusion is disabled for every session");
            assert.deepEqual((await states()).filter((s) => s.startsWith("loose.md:")), ["loose.md:workspace:disabled"]);
            await invoke("disable", { file: "loose.md" }, child);
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "loose.md"), false, "repeating disable leaves the shared state unchanged");
            // A host definition is disabled by its glob too, and cannot be removed here.
            await invoke("disable", { file: "docs/**" });
            assert.deepEqual((await states()).filter((s) => s.startsWith("docs/**:")), ["docs/**:host:disabled"]);
            assert.equal((await problemOf(() => invoke("remove", { file: "docs/**" }))).type, "https://problems.plurnk.xyz/functionality/alias-host-owned");
        } finally {
            unsubscribe();
            await daemon.stop();
            await db.close();
            await rm(root, { recursive: true, force: true });
        }
    });
});

test("{§tools-resource-materialization} {§operator-config-workspace-settings} admission trims and deduplicates globs, refuses bare `!`, and enforces project-root confinement symmetrically across client and model callers", async () => {
    const root = await gitProject();
    const db = await openMigrated();
    const workspaceId = await insertWorkspace(db, `members-scope-${crypto.randomUUID()}`);
    await rootWorkspace(db, workspaceId, root);
    const model = await insertSession(db, workspaceId, null, "model", "model");
    const who = { scope: "workspace" as const, workspaceId, sessionId: model };
    const engine = (): never => { throw new Error("prepare is not exercised here"); };
    const refusedAs = async (run: () => Promise<unknown>, code: string, status: number) => {
        const error = await run().then(() => null, (cause: unknown) => cause);
        assert.ok(error instanceof OperationFailureError, `expected an OperationFailureError, got ${String(error)}`);
        assert.equal(error.result.status, status);
        assert.equal(error.result.problem?.type, `https://problems.plurnk.xyz/members/functionality/${code}`);
        return error.result.problem as { recovery?: string };
    };
    const admission = (glob: string, kind: "client-action" | "model-proposal") => ({ alias: glob, definition: { glob, provenance: { kind } } });
    try {
        const unrestricted = new MembersFunctionality({ db, engine, environ: { PLURNK_MEMBERS_ENABLED: "1" } });
        assert.deepEqual(
            await unrestricted.admit({ files: [" !**/*.lock ", "!**/*.lock"] }, who),
            [admission("!**/*.lock", "client-action")],
            "a glob is trimmed, and named twice is one definition",
        );
        assert.deepEqual(
            await unrestricted.admit({ files: ["notes.md", "../shared/*.md"] }, who, "operation"),
            [admission("notes.md", "model-proposal"), admission("../shared/*.md", "model-proposal")],
        );
        const bare = await refusedAs(() => unrestricted.admit({ files: ["!"] }, who, "operation"), "definition-invalid", 400);
        assert.match(String(bare.recovery), /docs\/\*\*/u);

        const forbidden = new MembersFunctionality({ db, engine, environ: { PLURNK_SERVICE_PROJECT_ROOT_BASE: "none", PLURNK_MEMBERS_ENABLED: "1" } });
        await refusedAs(() => forbidden.admit({ files: ["notes.md"] }, who, "operation"), "project-root-forbidden", 403);
        await refusedAs(() => forbidden.admit({ files: ["notes.md"] }, who, "action"), "project-root-forbidden", 403);

        const confined = new MembersFunctionality({ db, engine, environ: { PLURNK_SERVICE_PROJECT_ROOT_BASE: dirname(root), PLURNK_MEMBERS_ENABLED: "1" } });
        assert.deepEqual(await confined.admit({ files: ["notes.md", "!drafts/**"] }, who, "operation"), [admission("notes.md", "model-proposal"), admission("!drafts/**", "model-proposal")]);
        assert.deepEqual(await confined.admit({ files: [join(root, "notes.md")] }, who, "operation"), [admission(join(root, "notes.md"), "model-proposal")]);
        for (const caller of ["action", "operation"] as const) {
            await refusedAs(() => confined.admit({ files: ["../secrets/*.pem"] }, who, caller), "members-confined", 403);
            await refusedAs(() => confined.admit({ files: ["notes.md", "../secrets/*.pem"] }, who, caller), "members-confined", 403);
            await refusedAs(() => confined.admit({ files: [join(dirname(root), "secrets", "*.pem")] }, who, caller), "members-confined", 403);
        }
    } finally {
        await db.close();
        await rm(root, { recursive: true, force: true });
    }
});

// {§tools-resource-materialization} {§fs-namespace} A definition's glob is matched against member keys: written absolute or from
// the root, beside it or farther out, it admits the same members, which READ reaches by either spelling; an exclusion
// spelled absolute removes what it names, and no member is stored under an absolute key.
test("{§tools-resource-materialization} {§fs-namespace} a glob spelled absolute or from the root admits the same members beyond the root, near or far, and READ reaches them", { timeout: 60_000 }, async (t) => {
    serverProposals(t, "accept");
    const base = await mkdtemp(join(tmpdir(), "plurnk-members-beyond-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "ws", "project");
    await mkdir(root, { recursive: true });
    const git = (args: string[]) => execFileP("git", args, { cwd: root, env: hermeticGitEnv() });
    await git(["init", "-q"]);
    await writeFile(join(root, "README.md"), "# tracked\n");
    await git(["add", "README.md"]);
    await git(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed"]);
    // Beside the root and farther out: one file per spelling, and one an exclusion removes.
    const places = [{ dir: join(base, "ws", "shared"), key: "../shared" }, { dir: join(base, "far"), key: "../../far" }];
    for (const { dir } of places) {
        await mkdir(dir, { recursive: true });
        for (const name of ["relative.md", "absolute.md", "excluded.md"]) await writeFile(join(dir, name), `${dir}/${name}\n`);
    }
    await withEnv({ PLURNK_SERVICE_GIT_ALLOWED: "1", PLURNK_MEMBERS_ENABLED: "1" }, async () => {
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `members-beyond-${crypto.randomUUID()}`);
        await rootWorkspace(db, workspaceId, root);
        const model = await insertSession(db, workspaceId, null, "model", "model");
        await ownSession(db, workspaceId, model);
        const daemon = new Daemon({ db, provider: null });
        await daemon.start();
        try {
            const operate = (program: string) => modelOperation(daemon, db, { workspaceId, sessionId: model, statement: parseOne(program) });
            const files = places.flatMap(({ dir, key }) => [`${key}/relative.md`, join(dir, "absolute.md"), `${key}/excluded.md`, `!${join(dir, "excluded.md")}`]);
            await operate(`await plurnk.members(${JSON.stringify({ files })});`);
            const outcome = await awaitExecOutcome(db, { workspaceId, scheme: "plurnk", after: 0, timeoutMs: 30_000 }) as Receipt;
            assert.equal(outcome.status, 201);
            await daemon.settleFunctionality(workspaceId);
            for (const { dir, key } of places) {
                assert.deepEqual(outcome.definitions?.find(({ alias }) => alias === join(dir, "absolute.md"))?.detail?.files, [`${key}/absolute.md`],
                    `${key}: the absolute glob resolves to the member's key`);
                for (const name of ["relative.md", "absolute.md"]) {
                    assert.equal(await memberOf(db, workspaceId, `${key}/${name}`), true, `${key}/${name} is a member`);
                    for (const spelling of [`${key}/${name}`, join(dir, name)]) {
                        const read = await operate(`await plurnk.read(${JSON.stringify({ path: spelling })});`) as { status: number; content?: string | null };
                        assert.deepEqual([read.status, read.content], [200, `${dir}/${name}\n`], `READ ${spelling} reaches it`);
                    }
                }
                assert.equal(await memberOf(db, workspaceId, `${key}/excluded.md`), false, `${key}: an exclusion spelled absolute removes the member`);
            }
            assert.deepEqual(await db.test_entries_by_scheme_prefix.all({ workspace_id: workspaceId, scheme: "file", prefix: "/%" }), [],
                "no member is stored under an absolute key");
        } finally {
            await daemon.stop();
            await db.close();
        }
    });
});

test("{§tools-resource-materialization} {§fs-write-surface}: outside-root Git directory glob ../repo/** resolves git ls-files, respects .gitignore for ambient candidates, and admits creation under root scope", { timeout: 60_000 }, async (t) => {
    serverProposals(t, "accept");
    const base = await mkdtemp(join(tmpdir(), "plurnk-members-gitdir-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "alpha");
    const beta = join(base, "beta");
    await Promise.all([mkdir(root, { recursive: true }), mkdir(beta, { recursive: true })]);
    for (const dir of [root, beta]) {
        const git = (args: string[]) => execFileP("git", args, { cwd: dir, env: hermeticGitEnv() });
        await git(["init", "-q"]);
        await writeFile(join(dir, ".gitignore"), "ignored.log\n");
        await writeFile(join(dir, "tracked.md"), `# ${dir}\n`);
        await git(["add", ".gitignore", "tracked.md"]);
        await git(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed"]);
        await writeFile(join(dir, "untracked.md"), "untracked\n");
        await writeFile(join(dir, "ignored.log"), "secret\n");
    }
    await withEnv({ PLURNK_SERVICE_GIT_ALLOWED: "1", PLURNK_SERVICE_FILE_CREATE_SCOPE: "root", PLURNK_MEMBERS_ENABLED: "1" }, async () => {
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `members-gitdir-${crypto.randomUUID()}`);
        await rootWorkspace(db, workspaceId, root);
        const model = await insertSession(db, workspaceId, null, "model", "model");
        await ownSession(db, workspaceId, model);
        const daemon = new Daemon({ db, provider: null });
        await daemon.start();
        try {
            await daemon.invokeModuleAction("workspace.members.add", { files: ["../beta/**"] }, workspaceContext(workspaceId));
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "../beta/tracked.md"), true, "tracked file in attached Git repo is a member");
            assert.equal(await memberOf(db, workspaceId, "../beta/untracked.md"), false, "untracked file in attached Git repo is not blindly walked");
            assert.equal(await memberOf(db, workspaceId, "../beta/ignored.log"), false, "gitignored file in attached Git repo is excluded");

            const operate = (program: string) => modelOperation(daemon, db, { workspaceId, sessionId: model, statement: parseOne(program) });
            const created = await operate("await plurnk.edit({\"path\":\"../beta/created.md\",\"content\":\"hello beta\"});") as { status: number };
            assert.equal(created.status, 200, "creating a file inside an attached ../beta/** directory succeeds under root scope");
            assert.equal(await memberOf(db, workspaceId, "../beta/created.md"), true);
        } finally {
            await daemon.stop();
            await db.close();
        }
    });
});

test("{§membership} {§session-initialization-entry} {§tools-resource-materialization}: a Git submodule is a repository boundary at Turn 0 and resolves ignore, auto-add, and sub/** globs against its own repository", { timeout: 60_000 }, async (t) => {
    serverProposals(t, "accept");
    const base = await mkdtemp(join(tmpdir(), "plurnk-members-submodule-"));
    t.after(() => rm(base, { recursive: true, force: true }));
    const root = join(base, "super");
    const remoteSub = join(base, "remote-sub");
    await Promise.all([mkdir(root, { recursive: true }), mkdir(remoteSub, { recursive: true })]);

    const gitIn = (cwd: string, args: string[]) => execFileP("git", args, { cwd, env: hermeticGitEnv() });
    await gitIn(remoteSub, ["init", "-q"]);
    await writeFile(join(remoteSub, ".gitignore"), "*.log\n");
    await writeFile(join(remoteSub, "AGENTS.md"), "# submodule instructions\n");
    await writeFile(join(remoteSub, "tracked.md"), "# submodule tracked\n");
    await gitIn(remoteSub, ["add", ".gitignore", "AGENTS.md", "tracked.md"]);
    await gitIn(remoteSub, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed sub"]);

    await gitIn(root, ["init", "-q"]);
    await writeFile(join(root, "README.md"), "# superproject\n");
    await gitIn(root, ["add", "README.md"]);
    await gitIn(root, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed super"]);
    await gitIn(root, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", remoteSub, "sub"]);
    await gitIn(root, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: add submodule"]);

    await writeFile(join(root, "sub", "untracked.md"), "untracked in sub\n");
    await writeFile(join(root, "sub", "ignored.log"), "ignored in sub\n");

    await withEnv({
        PLURNK_SERVICE_GIT_ALLOWED: "1",
        PLURNK_SERVICE_FILE_CREATE_SCOPE: "root",
        PLURNK_MEMBERS_AUTO_ADD: "1",
        PLURNK_MEMBERS_ENABLED: "1",
    }, async () => {
        const db = await openMigrated();
        const workspaceId = await insertWorkspace(db, `members-submodule-${crypto.randomUUID()}`);
        await rootWorkspace(db, workspaceId, root);
        const model = await insertSession(db, workspaceId, null, "model", "model");
        await ownSession(db, workspaceId, model);
        const daemon = new Daemon({ db, provider: null });
        await daemon.start();
        try {
            const overlay0 = await GitMembership.resolveOverlay(db, workspaceId, undefined, undefined);
            assert.ok(overlay0 !== null);
            assert.equal(overlay0.members.includes("README.md"), true, "superproject tracked file is a member");
            assert.equal(overlay0.members.includes("sub/AGENTS.md"), false, "submodule AGENTS.md is not ambiently enrolled at Turn 0");
            assert.equal(overlay0.members.includes("sub/tracked.md"), false, "submodule tracked file is not ambiently enrolled at Turn 0");

            const rootCandidates = await GitMembership.ambientCandidates(db, workspaceId, "", undefined);
            assert.equal(rootCandidates.some((p) => p.startsWith("sub/")), false, "root ambient candidates do not descend into submodule");

            const subCandidates = await GitMembership.ambientCandidates(db, workspaceId, "sub/", undefined);
            assert.deepEqual(subCandidates, ["sub/.gitignore", "sub/AGENTS.md", "sub/tracked.md", "sub/untracked.md"],
                "targeting sub/ lists tracked and untracked-unignored files in the submodule while omitting sub/ignored.log");

            assert.deepEqual(await GitMembership.ignoreSource(db, workspaceId, "sub/ignored.log", undefined), { file: ".gitignore", line: 1 });
            assert.deepEqual([...await GitMembership.ignoredSubset(db, workspaceId, ["README.md", "sub/tracked.md", "sub/ignored.log"], undefined)], ["sub/ignored.log"]);

            const operate = (program: string) => modelOperation(daemon, db, { workspaceId, sessionId: model, statement: parseOne(program) });
            const readTracked = await operate("await plurnk.read({\"path\":\"sub/tracked.md\"});") as { status: number; content?: string | null };
            assert.equal(readTracked.status, 200, "READ inside submodule auto-admits tracked file");
            assert.match(readTracked.content ?? "", /# submodule tracked/u);

            const editIgnored = await operate("await plurnk.edit({\"path\":\"sub/created.log\",\"content\":\"blocked\"});") as { status: number; problem?: { type?: string } };
            assert.equal(editIgnored.status, 403, "creating a gitignored file inside the submodule is refused by the submodule's .gitignore");
            assert.equal(editIgnored.problem?.type, "https://problems.plurnk.xyz/scheme/file/file-create-gitignored");

            const editCreated = await operate("await plurnk.edit({\"path\":\"sub/created.md\",\"content\":\"hello sub\"});") as { status: number };
            assert.equal(editCreated.status, 200, "creating a non-ignored file inside the submodule succeeds");

            await daemon.invokeModuleAction("workspace.members.add", { files: ["sub/**"] }, workspaceContext(workspaceId));
            await daemon.settleFunctionality(workspaceId);
            assert.equal(await memberOf(db, workspaceId, "sub/AGENTS.md"), true, "sub/** enrolls submodule tracked files");
            assert.equal(await memberOf(db, workspaceId, "sub/untracked.md"), false, "sub/** uses git ls-files rather than blindly walking untracked files");
            assert.equal(await memberOf(db, workspaceId, "sub/ignored.log"), false, "sub/** excludes submodule gitignored files");

            const readIgnored = await operate("await plurnk.read({\"path\":\"sub/ignored.log\"});") as { status: number; content?: string | null };
            assert.equal(readIgnored.status, 200, "explicit exact READ of a gitignored file inside the submodule auto-admits it");
            assert.match(readIgnored.content ?? "", /ignored in sub/u);
        } finally {
            await daemon.stop();
            await db.close();
        }
    });
});

test("{§packet-assembly} {§packet-inject} {§tools-resource-materialization}: ## Members footer summarizes rooted Git and non-Git workspaces (omitted when headless), and directory paths canonicalize, coalesce piecemeal model rules, and purge subtrees on remove (#1722)", { timeout: 60_000 }, async (t) => {
    serverProposals(t, "accept");
    const homeRoot = await mkdtemp(join(tmpdir(), "plurnk-members-home-"));
    const gitRoot = await mkdtemp(join(tmpdir(), "plurnk-members-gitroot-"));
    t.after(async () => {
        await rm(homeRoot, { recursive: true, force: true });
        await rm(gitRoot, { recursive: true, force: true });
    });

    // Non-Git home-style root containing loose root files/dirs and a nested Git repo `ptl/repo`.
    const nestedRepo = join(homeRoot, "ptl", "repo");
    await mkdir(nestedRepo, { recursive: true });
    await mkdir(join(homeRoot, "Downloads"), { recursive: true });
    await writeFile(join(homeRoot, ".bashrc"), "# bash\n");
    await writeFile(join(homeRoot, "notes.txt"), "home notes\n");

    const gitIn = (cwd: string, args: string[]) => execFileP("git", args, { cwd, env: hermeticGitEnv() });
    await gitIn(nestedRepo, ["init", "-q", "-b", "main"]);
    await writeFile(join(nestedRepo, ".gitignore"), "ignored.log\n");
    await writeFile(join(nestedRepo, "a.md"), "# a\n");
    await writeFile(join(nestedRepo, "b.md"), "# b\n");
    await writeFile(join(nestedRepo, "secret.md"), "# secret\n");
    await gitIn(nestedRepo, ["add", ".gitignore", "a.md", "b.md", "secret.md"]);
    await gitIn(nestedRepo, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed nested"]);
    await writeFile(join(nestedRepo, "untracked.md"), "untracked\n");
    await writeFile(join(nestedRepo, "ignored.log"), "ignored\n");

    // Separate Git-rooted workspace with 1 tracked file, 1 gitignored root file, 1 untracked root file, and 1 non-member dir.
    await gitIn(gitRoot, ["init", "-q", "-b", "main"]);
    await writeFile(join(gitRoot, ".gitignore"), "build.log\n");
    await writeFile(join(gitRoot, "README.md"), "# git root\n");
    await gitIn(gitRoot, ["add", ".gitignore", "README.md"]);
    await gitIn(gitRoot, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: seed gitroot"]);
    await writeFile(join(gitRoot, "build.log"), "ignored\n");
    await writeFile(join(gitRoot, "scratch.txt"), "untracked root\n");
    await mkdir(join(gitRoot, "vendor"), { recursive: true });

    await withEnv({
        PLURNK_SERVICE_GIT_ALLOWED: "1",
        PLURNK_SERVICE_FILE_CREATE_SCOPE: "root",
        PLURNK_MEMBERS_AUTO_ADD: "1",
        PLURNK_MEMBERS_ENABLED: "1",
    }, async () => {
        const db = await openMigrated();
        const homeWs = await insertWorkspace(db, `home-${crypto.randomUUID()}`);
        await rootWorkspace(db, homeWs, homeRoot);
        const homeSession = await insertSession(db, homeWs, null, "home-model", "model");
        await ownSession(db, homeWs, homeSession);
        const homeLoop = await insertLoop(db, homeSession, 1);

        const gitWs = await insertWorkspace(db, `git-${crypto.randomUUID()}`);
        await rootWorkspace(db, gitWs, gitRoot);
        const gitSession = await insertSession(db, gitWs, null, "git-model", "model");
        await ownSession(db, gitWs, gitSession);
        const gitLoop = await insertLoop(db, gitSession, 1);

        const headlessWs = await insertWorkspace(db, `headless-${crypto.randomUUID()}`);
        const headlessSession = await insertSession(db, headlessWs, null, "headless-model", "model");
        await ownSession(db, headlessWs, headlessSession);
        const headlessLoop = await insertLoop(db, headlessSession, 1);

        const daemon = new Daemon({ db, provider: null });
        await daemon.start();
        try {
            await daemon.engine.warmWorkspaceDerivations(homeWs);
            await daemon.engine.warmWorkspaceDerivations(gitWs);
            const builder = new PacketBuilder({
                db,
                schemes: new SchemeRegistry(),
                executors: () => undefined,
            });
            const mockProvider = new Mock({ contextWindow: 100_000, responses: [] });
            const membersSectionOf = async (wsId: number, sId: number, lId: number) => {
                const gitStatus = await GitState.status(db, wsId, undefined);
                const pkt = await builder.buildRequestPacket({
                    initialMessages: [],
                    workspaceId: wsId,
                    sessionId: sId,
                    loopId: lId,
                    currentTurnSeq: 1,
                    provider: mockProvider,
                    gitStatus,
                });
                const sec = pkt.sections.find((s) => s.name === "members");
                assert.equal(pkt.sections.some((s) => s.name === "git"), false, "retired git section is absent");
                return sec === undefined || sec.content.length === 0 ? null : (JSON.parse(sec.content) as Record<string, unknown>);
            };

            // 1. Headless workspace omits ## Members completely.
            assert.equal(await membersSectionOf(headlessWs, headlessSession, headlessLoop), null);

            // 2. Git-rooted workspace reports tracked members (.gitignore + README.md = 2), 3 default host rules, non-ignored rootNonMembers (scratch.txt + vendor/), and git status.
            const gitMembersFooter = await membersSectionOf(gitWs, gitSession, gitLoop);
            assert.deepEqual(gitMembersFooter, {
                members: 2,
                rules: 3,
                autoAdd: true,
                rootNonMembers: { files: 1, dirs: 1 },
                git: {
                    branch: "main",
                    ahead: 0,
                    behind: 0,
                    staged: 0,
                    unstaged: 0,
                    untracked: 1,
                },
            });

            // 3. Non-Git home workspace initially has 0 members, 3 default host rules (git:** sits at 0 files without crawling disk), 2 root non-member files (.bashrc, notes.txt), 2 root non-member dirs (Downloads, ptl), and git: null.
            assert.deepEqual(await membersSectionOf(homeWs, homeSession, homeLoop), {
                members: 0,
                rules: 3,
                autoAdd: true,
                rootNonMembers: { files: 2, dirs: 2 },
                git: null,
            });

            // 4. Piecemeal auto-add of ptl/repo/a.md + client exclusion !ptl/repo/secret.md, then discover & bulk add of directory `ptl/repo` (canonicalized to `ptl/repo/**`).
            const operate = (program: string) => modelOperation(daemon, db, { workspaceId: homeWs, sessionId: homeSession, statement: parseOne(program) });
            const autoRead = await operate("await plurnk.read({\"path\":\"ptl/repo/a.md\"});") as { status: number };
            assert.equal(autoRead.status, 200);
            await daemon.settleFunctionality(homeWs);

            await daemon.invokeModuleAction("workspace.members.add", { files: ["!ptl/repo/secret.md"] }, workspaceContext(homeWs));
            await daemon.settleFunctionality(homeWs);

            const discoveredDir = await daemon.invokeModuleAction("workspace.members.discover", { query: "ptl/repo" }, workspaceContext(homeWs)) as { candidates: Candidate[] };
            assert.equal(discoveredDir.candidates[0]?.alias, "ptl/repo/**");
            assert.equal(discoveredDir.candidates[0]?.provenance.kind, "preview");

            const addedDir = await daemon.invokeModuleAction("workspace.members.add", { files: ["ptl/repo"] }, workspaceContext(homeWs)) as Receipt;
            await daemon.settleFunctionality(homeWs);
            assert.equal(addedDir.definitions?.[0]?.alias, "ptl/repo/**");

            const listedAfterAdd = await daemon.invokeModuleAction("workspace.members.list", {}, workspaceContext(homeWs)) as { definitions: Definition[] };
            assert.deepEqual(
                listedAfterAdd.definitions.filter((d) => d.origin === "workspace").map((d) => d.alias),
                ["!ptl/repo/secret.md", "ptl/repo/**"],
                "piecemeal model-proposal rule ptl/repo/a.md was coalesced into ptl/repo/** while preserving !ptl/repo/secret.md",
            );
            assert.equal(await memberOf(db, homeWs, "ptl/repo/a.md"), true);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/b.md"), true);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/secret.md"), false, "exclusion still wins");
            assert.equal(await memberOf(db, homeWs, "ptl/repo/untracked.md"), false, "git ls-files skips untracked files");

            // Create a new file inside ptl/repo (already covered by `ptl/repo/**`).
            const createdInRepo = await operate("await plurnk.edit({\"path\":\"ptl/repo/created.md\",\"content\":\"new\"});") as { status: number };
            assert.equal(createdInRepo.status, 200);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/created.md"), true);
            await daemon.settleFunctionality(homeWs);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/created.md"), true, "untracked created file inside git-ls-files repo stays a member across reconcile via creation constraint (#1897)");

            // `ptl` now contains active members, so rootNonMembers.dirs drops from 2 to 1 (only Downloads remains empty of members).
            assert.deepEqual(await membersSectionOf(homeWs, homeSession, homeLoop), {
                members: 4, // .gitignore, a.md, b.md, created.md
                rules: 6,   // 3 default host rules + !ptl/repo/secret.md + ptl/repo/** + creation constraint ptl/repo/created.md
                autoAdd: true,
                rootNonMembers: { files: 2, dirs: 1 },
                git: null,
            });

            // 5. Disable & re-enable by directory path (`ptl/repo` -> `ptl/repo/**`).
            await daemon.invokeModuleAction("workspace.members.disable", { file: "ptl/repo" }, workspaceContext(homeWs));
            await daemon.settleFunctionality(homeWs);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/b.md"), false);

            await daemon.invokeModuleAction("workspace.members.enable", { file: "ptl/repo" }, workspaceContext(homeWs));
            await daemon.settleFunctionality(homeWs);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/b.md"), true);

            // 6. Remove by directory path (`ptl/repo`) purges `ptl/repo/**`, narrower workspace rules under `ptl/repo/`, AND `source = 'create'` creation records under `ptl/repo/`!
            await daemon.invokeModuleAction("workspace.members.remove", { file: "ptl/repo" }, workspaceContext(homeWs));
            await daemon.settleFunctionality(homeWs);
            const listedAfterRemove = await daemon.invokeModuleAction("workspace.members.list", {}, workspaceContext(homeWs)) as { definitions: Definition[] };
            assert.deepEqual(
                listedAfterRemove.definitions.filter((d) => d.origin === "workspace"),
                [],
                "entire ptl/repo subtree workspace rules purged",
            );
            assert.equal(await memberOf(db, homeWs, "ptl/repo/a.md"), false);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/b.md"), false);
            assert.equal(await memberOf(db, homeWs, "ptl/repo/created.md"), false, "creation record under ptl/repo/ was also evicted from membership");
            assert.deepEqual(await membersSectionOf(homeWs, homeSession, homeLoop), {
                members: 0,
                rules: 3,
                autoAdd: true,
                rootNonMembers: { files: 2, dirs: 2 },
                git: null,
            });

            // 7. Wildcard `find` and fan-out `read` over `members:///**` resolve defaultChannel "results" without 500 (#672, {§resource-tree-scheme}).
            const wildcardFind = await operate('await plurnk.find({"path":"members:///**"});') as { status: number; results?: unknown[] };
            assert.equal(wildcardFind.status, 200);
            assert.equal(wildcardFind.results?.length, 3);
            const wildcardRead = await operate('await plurnk.read({"path":"members:///**"});') as { status: number; content?: string | null };
            assert.equal(wildcardRead.status, 200);
            assert.match(String(wildcardRead.content), /"origin": "host"/u);

            // 8. Client-authored `!glob` exclusions and client-disabled member rules cannot be lifted by model mutations even under PLURNK_SERVICE_PROPOSALS=accept (#1798, {§membership-auto-add}).
            await daemon.invokeModuleAction("workspace.members.add", { files: ["!ptl/repo/secret.md"] }, workspaceContext(homeWs));
            await daemon.invokeModuleAction("workspace.members.disable", { file: "**/AGENTS.md" }, workspaceContext(homeWs));
            await daemon.settleFunctionality(homeWs);

            for (const attempt of [
                'await plurnk.members({"path":"!ptl/repo/secret.md","enabled":false});',
                'await plurnk.members({"path":"!ptl/repo/secret.md","remove":true});',
                'await plurnk.kill({"path":"members:///%21ptl%2Frepo%2Fsecret.md"});',
            ]) {
                const beforeOut = (await execOutputEntries(db, homeWs, "plurnk")).length;
                const dispatched = await operate(attempt) as { status: number; problem?: { type?: string } };
                const settled = attempt.includes("plurnk.members")
                    ? (await awaitExecOutcome(db, { workspaceId: homeWs, scheme: "plurnk", after: beforeOut }) as { status: number; problem?: { type?: string } })
                    : dispatched;
                assert.equal(settled.status, 403, attempt);
                assert.equal(settled.problem?.type, "https://problems.plurnk.xyz/members/functionality/exclusion-client-protected", attempt);
            }

            const beforeDisabledEnable = (await execOutputEntries(db, homeWs, "plurnk")).length;
            await operate('await plurnk.members({"path":"**/AGENTS.md","enabled":true});');
            const disabledEnable = await awaitExecOutcome(db, { workspaceId: homeWs, scheme: "plurnk", after: beforeDisabledEnable }) as {
                status: number;
                problem?: { type?: string; disabledBy?: string };
            };
            assert.equal(disabledEnable.status, 403);
            assert.equal(disabledEnable.problem?.type, "https://problems.plurnk.xyz/functionality/alias-disabled");
            assert.equal(disabledEnable.problem?.disabledBy, "client");

            // Model-authored exclusion (`model-proposal`) remains removable by the model.
            const beforeModelExcl = (await execOutputEntries(db, homeWs, "plurnk")).length;
            await operate('await plurnk.members({"path":"!ptl/repo/b.md"});');
            assert.equal((await awaitExecOutcome(db, { workspaceId: homeWs, scheme: "plurnk", after: beforeModelExcl }) as { status: number }).status, 201);
            const beforeModelRemove = (await execOutputEntries(db, homeWs, "plurnk")).length;
            await operate('await plurnk.members({"path":"!ptl/repo/b.md","remove":true});');
            assert.equal((await awaitExecOutcome(db, { workspaceId: homeWs, scheme: "plurnk", after: beforeModelRemove }) as { status: number }).status, 200);
        } finally {
            await daemon.stop();
            await db.close();
        }
    });
});

test("{§membership} {§membership-auto-add}: hierarchical ripgrep .ignore composes under PLURNK_MEMBERS_* and overrides .gitignore across Git, git-disabled, and non-Git workspaces (#1866)", { timeout: 60_000 }, async (t) => {
    serverProposals(t, "accept");
    const gitRoot = await mkdtemp(join(tmpdir(), "plurnk-dotignore-git-"));
    const nonGitRoot = await mkdtemp(join(tmpdir(), "plurnk-dotignore-dir-"));
    t.after(async () => {
        await rm(gitRoot, { recursive: true, force: true });
        await rm(nonGitRoot, { recursive: true, force: true });
    });

    const gitIn = (cwd: string, args: string[]) => execFileP("git", args, { cwd, env: hermeticGitEnv() });

    // --- Fixture A: Git-backed workspace ---
    await gitIn(gitRoot, ["init", "-q"]);
    await mkdir(join(gitRoot, "packages", "app"), { recursive: true });
    await mkdir(join(gitRoot, "packages", "secret"), { recursive: true });
    await mkdir(join(gitRoot, "dist"), { recursive: true });
    await mkdir(join(gitRoot, "pruned"), { recursive: true });
    await mkdir(join(gitRoot, "vendor"), { recursive: true });
    // Symlink loop inside un-ignored subtree must never hang discovery.
    await symlink("..", join(gitRoot, "packages", "loop-back"));

    await writeFile(
        join(gitRoot, ".gitignore"),
        ["*.gen.ts", "dist/", "pruned/", "*.secret", "packages/secret/AGENTS.md"].join("\n") + "\n",
    );
    await writeFile(join(gitRoot, "README.md"), "# readme\n");
    await writeFile(join(gitRoot, "vendor", "huge.json"), "{}\n");
    await writeFile(join(gitRoot, "vendor", "keep.json"), "{}\n");
    await gitIn(gitRoot, ["add", ".gitignore", "README.md", "vendor/huge.json", "vendor/keep.json"]);
    await gitIn(gitRoot, [
        "-c", "user.name=t",
        "-c", "user.email=t@t",
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        "commit", "-q", "--no-verify", "-m", "chore: seed gitignore fixture",
    ]);

    // Untracked files exercising root .ignore, nested .ignore, directory pruning, and !dir/ override:
    await writeFile(join(gitRoot, "root.gen.ts"), "export const r = 1;\n");
    await writeFile(join(gitRoot, "scratch.tmp"), "tmp\n");
    await writeFile(join(gitRoot, "packages", "app", "drop.gen.ts"), "drop\n");
    await writeFile(join(gitRoot, "packages", "app", "keep.gen.ts"), "keep\n");
    await writeFile(join(gitRoot, "packages", "secret", "AGENTS.md"), "# unignored instruction\n");
    await writeFile(join(gitRoot, "dist", "bundle.js"), "bundle\n");
    await writeFile(join(gitRoot, "dist", "token.secret"), "still-gitignored\n");
    await writeFile(join(gitRoot, "pruned", "orphan.js"), "parent-still-pruned\n");

    // Root `.ignore`: excludes tracked `vendor/huge.json` and untracked `*.tmp`, while un-ignoring
    // `*.gen.ts`, `packages/secret/AGENTS.md`, and `dist/` (and attempting `!pruned/orphan.js` without `!pruned/`).
    await writeFile(
        join(gitRoot, ".ignore"),
        [
            "vendor/huge.json",
            "*.tmp",
            "!*.gen.ts",
            "!packages/secret/AGENTS.md",
            "!dist/",
            "!pruned/orphan.js",
        ].join("\n") + "\n",
    );
    // Nested `packages/app/.ignore`: re-ignores `*.gen.ts` inside `packages/app/`, then re-includes `!keep.gen.ts`.
    await writeFile(
        join(gitRoot, "packages", "app", ".ignore"),
        ["*.gen.ts", "!keep.gen.ts"].join("\n") + "\n",
    );

    // --- Fixture B: Non-Git directory workspace (`repository === null`) ---
    await mkdir(join(nonGitRoot, "src", "cache"), { recursive: true });
    await mkdir(join(nonGitRoot, "docs", "private"), { recursive: true });
    await symlink("..", join(nonGitRoot, "src", "cycle"));
    await writeFile(join(nonGitRoot, "src", "index.ts"), "export {};\n");
    await writeFile(join(nonGitRoot, "src", "app.log"), "drop\n");
    await writeFile(join(nonGitRoot, "src", "keep.log"), "keep\n");
    await writeFile(join(nonGitRoot, "src", "cache", "blob.bin"), "pruned\n");
    await writeFile(join(nonGitRoot, "docs", "guide.md"), "# guide\n");
    await writeFile(join(nonGitRoot, "docs", "private", "AGENTS.md"), "# hidden agents\n");
    await writeFile(join(nonGitRoot, ".ignore"), ["*.log", "cache/", "docs/private/"].join("\n") + "\n");
    await writeFile(join(nonGitRoot, "src", ".ignore"), "!keep.log\n");

    await withEnv({
        PLURNK_SERVICE_GIT_ALLOWED: "1",
        PLURNK_SERVICE_FILE_CREATE_SCOPE: "root",
        PLURNK_MEMBERS_AUTO_ADD: "1",
        PLURNK_MEMBERS_ENABLED: "1",
        PLURNK_MEMBERS_no_keep_json: "!vendor/keep.json",
    }, async () => {
        const db = await openMigrated();
        const gitWs = await insertWorkspace(db, `dotignore-git-${crypto.randomUUID()}`);
        await rootWorkspace(db, gitWs, gitRoot);
        const nonGitWs = await insertWorkspace(db, `dotignore-dir-${crypto.randomUUID()}`);
        await rootWorkspace(db, nonGitWs, nonGitRoot);
        const gitSession = await insertSession(db, gitWs, null, "model", "model");
        await ownSession(db, gitWs, gitSession);
        const nonGitSession = await insertSession(db, nonGitWs, null, "model", "model");
        await ownSession(db, nonGitWs, nonGitSession);

        const daemon = new Daemon({ db, provider: null });
        await daemon.start();
        try {
            // 1. Git workspace Turn-0 overlay:
            // - `vendor/huge.json` is excluded from `git:**` by `.ignore:1`
            // - `vendor/keep.json` is excluded by higher-precedence `PLURNK_MEMBERS_no_keep_json=!vendor/keep.json`
            // - `packages/secret/AGENTS.md` (ignored in `.gitignore`) is re-included by `.ignore:4`!
            const gitOverlay = await GitMembership.resolveOverlay(db, gitWs, undefined, undefined);
            assert.ok(gitOverlay !== null);
            assert.equal(gitOverlay.members.includes("README.md"), true);
            assert.equal(gitOverlay.members.includes("vendor/huge.json"), false, "tracked file matched by .ignore leaves git:**");
            assert.equal(gitOverlay.members.includes("vendor/keep.json"), false, "explicit PLURNK_MEMBERS_* !exclude outranks everything");
            assert.equal(gitOverlay.members.includes("packages/secret/AGENTS.md"), true, "!pattern in .ignore un-ignores AGENTS.md over .gitignore");

            // 2. Git workspace ignore attribution & status matrix:
            assert.deepEqual(await GitMembership.ignoreSource(db, gitWs, "vendor/huge.json", undefined), { file: ".ignore", line: 1 });
            assert.deepEqual(await GitMembership.ignoreSource(db, gitWs, "scratch.tmp", undefined), { file: ".ignore", line: 2 });
            assert.equal(await GitMembership.ignoreSource(db, gitWs, "root.gen.ts", undefined), null);
            assert.deepEqual(await GitMembership.ignoreSource(db, gitWs, "packages/app/drop.gen.ts", undefined), { file: "packages/app/.ignore", line: 1 });
            assert.equal(await GitMembership.ignoreSource(db, gitWs, "packages/app/keep.gen.ts", undefined), null);
            assert.equal(await GitMembership.ignoreSource(db, gitWs, "dist/bundle.js", undefined), null);
            assert.deepEqual(await GitMembership.ignoreSource(db, gitWs, "dist/token.secret", undefined), { file: ".gitignore", line: 4 });
            assert.deepEqual(await GitMembership.ignoreSource(db, gitWs, "pruned/orphan.js", undefined), { file: ".gitignore", line: 3 });

            assert.equal(await GitMembership.isIgnored(db, gitWs, "root.gen.ts", undefined), false);
            assert.equal(await GitMembership.isIgnored(db, gitWs, "packages/app/drop.gen.ts", undefined), true);
            assert.equal(await GitMembership.isIgnored(db, gitWs, "packages/app/keep.gen.ts", undefined), false);
            assert.equal(await GitMembership.isIgnored(db, gitWs, "dist/bundle.js", undefined), false);
            assert.equal(await GitMembership.isIgnored(db, gitWs, "dist/token.secret", undefined), true);
            assert.equal(await GitMembership.isIgnored(db, gitWs, "pruned/orphan.js", undefined), true);

            const gitSubset = await GitMembership.ignoredSubset(
                db,
                gitWs,
                [
                    "README.md",
                    "vendor/huge.json",
                    "scratch.tmp",
                    "root.gen.ts",
                    "packages/app/drop.gen.ts",
                    "packages/app/keep.gen.ts",
                    "dist/bundle.js",
                    "dist/token.secret",
                    "pruned/orphan.js",
                ],
                undefined,
            );
            assert.deepEqual(
                [...gitSubset].toSorted(),
                ["dist/token.secret", "packages/app/drop.gen.ts", "pruned/orphan.js", "scratch.tmp", "vendor/huge.json"],
            );

            // 3. Git workspace ambient candidates (`FIND *`) & creation gate (`planCreation`):
            const gitCandidates = await GitMembership.ambientCandidates(db, gitWs, "", undefined);
            assert.equal(gitCandidates.includes("root.gen.ts"), true, "root .ignore !*.gen.ts surfaces gitignored file");
            assert.equal(gitCandidates.includes("packages/app/keep.gen.ts"), true, "nested .ignore !keep.gen.ts surfaces file");
            assert.equal(gitCandidates.includes("dist/bundle.js"), true, "!dist/ un-ignores directory over .gitignore");
            assert.equal(gitCandidates.includes("packages/app/drop.gen.ts"), false, "nested .ignore overrides root !*.gen.ts");
            assert.equal(gitCandidates.includes("scratch.tmp"), false, ".ignore excludes untracked scratch.tmp");
            assert.equal(gitCandidates.includes("dist/token.secret"), false, ".gitignore *.secret still applies inside !dist/");
            assert.equal(gitCandidates.includes("pruned/orphan.js"), false, "pruned parent directory prevents !pruned/orphan.js without !pruned/");

            const allowCreateUnignored = await GitMembership.planCreation(db, gitWs, "new.gen.ts");
            assert.equal(allowCreateUnignored.ok, true, "creating a file un-ignored by .ignore over .gitignore is admitted");
            const denyCreateDotIgnored = await GitMembership.planCreation(db, gitWs, "blocked.tmp");
            assert.equal(denyCreateDotIgnored.ok, false, "creating a file ignored by .ignore is refused");

            // Explicit client / PLURNK_MEMBERS_* rule overrides `.ignore` (`PLURNK_MEMBERS_* > .ignore > .gitignore`)!
            await daemon.invokeModuleAction("workspace.members.add", { files: ["vendor/huge.json"] }, workspaceContext(gitWs));
            await daemon.settleFunctionality(gitWs);
            assert.equal(await memberOf(db, gitWs, "vendor/huge.json"), true, "explicit members rule overrides .ignore");

            // 4. `PLURNK_MEMBERS_git_ENABLED=0` on a Git directory still honors `.ignore` > `.gitignore`:
            await daemon.invokeModuleAction("workspace.members.disable", { file: "git:**" }, workspaceContext(gitWs));
            await daemon.settleFunctionality(gitWs);
            const gitDisabledCandidates = await GitMembership.ambientCandidates(db, gitWs, "", undefined);
            assert.equal(gitDisabledCandidates.includes("README.md"), true);
            assert.equal(gitDisabledCandidates.includes("root.gen.ts"), true);
            assert.equal(gitDisabledCandidates.includes("scratch.tmp"), false);

            // 5. Non-Git directory workspace (`repository === null`):
            const nonGitOverlay = await GitMembership.resolveOverlay(db, nonGitWs, undefined, undefined);
            assert.ok(nonGitOverlay !== null);
            assert.equal(nonGitOverlay.members.includes("docs/private/AGENTS.md"), false, ".ignore blocks nested AGENTS.md in non-Git workspace");

            const nonGitCandidates = await GitMembership.ambientCandidates(db, nonGitWs, "", undefined);
            assert.deepEqual(
                nonGitCandidates,
                ["docs/guide.md", "src/index.ts", "src/keep.log"],
                "non-Git ambient candidates prune cache/ & docs/private/, exclude src/app.log, and re-include src/keep.log via src/.ignore",
            );
            assert.deepEqual(
                await GitMembership.ambientCandidates(db, nonGitWs, "src/cache/", undefined),
                ["src/cache/blob.bin"],
                "explicitly targeting an .ignore-pruned directory in a non-Git workspace inspects its files",
            );
            assert.deepEqual(await GitMembership.ignoreSource(db, nonGitWs, "src/app.log", undefined), { file: ".ignore", line: 1 });
            assert.equal(await GitMembership.ignoreSource(db, nonGitWs, "src/keep.log", undefined), null);
            assert.equal(await GitMembership.isIgnored(db, nonGitWs, "src/app.log", undefined), true);
            assert.equal(await GitMembership.isIgnored(db, nonGitWs, "src/keep.log", undefined), false);
            assert.equal((await GitMembership.planCreation(db, nonGitWs, "src/fresh.log")).ok, false, ".ignore gates file creation in non-Git workspace");
            assert.equal((await GitMembership.planCreation(db, nonGitWs, "src/keep.log")).ok, true);

            // Model wildcard glob in non-Git workspace respects `.ignore`, whereas explicit client rule overrides `.ignore`:
            const operateNonGit = (program: string) =>
                modelOperation(daemon, db, { workspaceId: nonGitWs, sessionId: nonGitSession, statement: parseOne(program) });
            const beforeModelGlob = (await execOutputEntries(db, nonGitWs, "plurnk")).length;
            await operateNonGit('await plurnk.members({"path":"src/**"});');
            assert.equal((await awaitExecOutcome(db, { workspaceId: nonGitWs, scheme: "plurnk", after: beforeModelGlob }) as { status: number }).status, 201);
            await daemon.settleFunctionality(nonGitWs);
            assert.equal(await memberOf(db, nonGitWs, "src/index.ts"), true);
            assert.equal(await memberOf(db, nonGitWs, "src/keep.log"), true);
            assert.equal(await memberOf(db, nonGitWs, "src/app.log"), false, "model wildcard glob respects .ignore in non-Git workspace");
            assert.equal(await memberOf(db, nonGitWs, "src/cache/blob.bin"), false, "model wildcard glob respects pruned .ignore directory");

            await daemon.invokeModuleAction("workspace.members.add", { files: ["src/cache/**"] }, workspaceContext(nonGitWs));
            await daemon.settleFunctionality(nonGitWs);
            assert.equal(await memberOf(db, nonGitWs, "src/cache/blob.bin"), true, "explicit client members rule overrides .ignore in non-Git workspace");
        } finally {
            await daemon.stop();
            await db.close();
        }
    });
});

test("{§membership} {§membership-auto-add} canonical sister-repo parity matrix: dotfiles, exact git:<file>, coalescing, create-scope, discover attribution, and autoAdd notices (#1897)", { timeout: 30_000 }, async (t) => {
    serverProposals(t, "accept");
    const parentDir = await mkdtemp(join(tmpdir(), "plurnk-sister-1897-"));
    const primaryRoot = join(parentDir, "primary");
    const sisterRoot = join(parentDir, "sister");
    await mkdir(primaryRoot, { recursive: true });
    await mkdir(sisterRoot, { recursive: true });
    const git = (cwd: string, args: string[]) => execFileP("git", args, { cwd, env: hermeticGitEnv() });
    await git(primaryRoot, ["init", "-q"]);
    await writeFile(join(primaryRoot, "README.md"), "# primary\n");
    await git(primaryRoot, ["add", "README.md"]);
    await git(primaryRoot, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: primary"]);

    await git(sisterRoot, ["init", "-q"]);
    await writeFile(join(sisterRoot, ".gitignore"), "node_modules/\ndist/\n");
    await writeFile(join(sisterRoot, ".env.defaults"), "PORT=1066\n");
    await writeFile(join(sisterRoot, ".npmrc"), "save-exact=true\n");
    await writeFile(join(sisterRoot, "AGENTS.md"), "# sister agents\n");
    await writeFile(join(sisterRoot, "README.md"), "# sister\n");
    await mkdir(join(sisterRoot, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(sisterRoot, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await mkdir(join(sisterRoot, "dist"), { recursive: true });
    await writeFile(join(sisterRoot, "dist", "out.js"), "export {};\n");
    await git(sisterRoot, ["add", ".gitignore", ".env.defaults", ".npmrc", "AGENTS.md", "README.md"]);
    await git(sisterRoot, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "chore: sister"]);

    await withEnv({ PLURNK_SERVICE_PROJECT_ROOT_BASE: "", PLURNK_SERVICE_FILE_CREATE_SCOPE: "root", PLURNK_MEMBERS_AUTO_ADD: "1", PLURNK_SERVICE_EFFECT_READ: "accept" }, async () => {
        const db = await openMigrated();
        const notices: Array<{ kind: string; message: string }> = [];
        const provider = new Mock({
            contextWindow: 1_000_000,
            responses: [
                mcpMockTurn([
                    'await plurnk.read({"path":"../sister/AGENTS.md"});',
                    'await plurnk.note({"text":"Read sister AGENTS.md via autoAdd."});',
                ].join("\n\n")),
                makeMockResponse('await plurnk.done({"text":"Done."});'),
            ],
        });
        const daemon = new Daemon({ db, provider });
        try {
            const wsId = await insertWorkspace(db, "sister-matrix-1897");
            await rootWorkspace(db, wsId, primaryRoot);
            const sessionId = await insertSession(db, wsId, null, "main", "model");
            daemon.subscribeToEvents((_ws, method, params) => {
                if (method === "xyz.plurnk.notice.event") {
                    const n = (params as { notice?: { kind?: string; message?: string } }).notice;
                    if (typeof n?.kind === "string" && typeof n?.message === "string") {
                        notices.push({ kind: n.kind, message: n.message });
                    }
                }
            });
            await daemon.start();

            // 1. Exact-path discover on sister repo file surfaces factual git repository attribution (not "untracked").
            const fileDiscover = await daemon.invokeModuleAction(
                "workspace.members.discover",
                { query: "../sister/AGENTS.md" },
                workspaceContext(wsId),
            ) as { candidates: Candidate[] };
            assert.equal(fileDiscover.candidates.length, 1);
            assert.equal(fileDiscover.candidates[0]?.alias, "../sister/**");
            assert.deepEqual(fileDiscover.candidates[0]?.definition, { glob: "../sister/**" });
            assert.match(fileDiscover.candidates[0]?.summary ?? "", /tracked by git repository '\.\.\/sister'/u);
            assert.equal(fileDiscover.candidates[0]?.detail?.repository, "../sister");
            assert.equal(fileDiscover.candidates[0]?.detail?.trackedByRepository, true);

            // 2. Preview parity between `../sister`, `../sister/**`, `git:../sister`, `git:../sister/**` (all 5 files including dotfiles, zero node_modules/dist).
            const expectedSisterFiles = [
                "../sister/.env.defaults",
                "../sister/.gitignore",
                "../sister/.npmrc",
                "../sister/AGENTS.md",
                "../sister/README.md",
            ];
            for (const q of ["../sister", "../sister/**", "git:../sister", "git:../sister/**"]) {
                const preview = await daemon.invokeModuleAction(
                    "workspace.members.discover",
                    { query: q, limit: 20 },
                    workspaceContext(wsId),
                ) as { candidates: Candidate[] };
                const cand = preview.candidates[0];
                assert.equal(cand?.detail?.resolution, "git", `${q} resolves via git ls-files`);
                assert.equal(cand?.detail?.repository, "../sister", `${q} identifies repository ../sister`);
                assert.deepEqual(cand?.detail?.files, expectedSisterFiles, `${q} includes all 5 tracked files including dotfiles`);
                assert.match(cand?.summary ?? "", /via git ls-files of '\.\.\/sister'/u, q);
            }

            // 3. Exact tracked file `git:../sister/AGENTS.md` and `git:../sister/.env.defaults` match cleanly (never silent 0).
            for (const exactGit of ["git:../sister/AGENTS.md", "git:../sister/.env.defaults"]) {
                const preview = await daemon.invokeModuleAction(
                    "workspace.members.discover",
                    { query: exactGit },
                    workspaceContext(wsId),
                ) as { candidates: Candidate[] };
                assert.equal(preview.candidates[0]?.detail?.matched, 1, `${exactGit} matches exact tracked file`);
                assert.equal(preview.candidates[0]?.detail?.resolution, "git");
            }

            // 4. autoAdd reading `../sister/AGENTS.md` admits it and emits factual sibling-repo notice.
            const loop = await daemon.runLoop({ workspaceId: wsId, sessionId, prompt: "Read ../sister/AGENTS.md.", maxTurns: 2 });
            const lifecycle = new LoopLifecycle(db);
            await waitForDb(() => lifecycle.status(loop.loopId), (status) => status === 200);
            assert.equal(await memberOf(db, wsId, "../sister/AGENTS.md"), true);
            assert.ok(
                notices.some((n) => n.kind === "member_added" && n.message.includes("tracked by git repository '../sister'")),
                `expected factual sibling-repo member_added notice, got: ${JSON.stringify(notices)}`,
            );

            // 5. Coalescing parity: adding `git:../sister/**` coalesces piecemeal single-file model rules under `../sister/`.
            await daemon.invokeModuleAction("workspace.members.add", { files: ["git:../sister/**"] }, workspaceContext(wsId));
            await daemon.settleFunctionality(wsId);
            const listedAfterGitAdd = await daemon.invokeModuleAction("workspace.members.list", {}, workspaceContext(wsId)) as { definitions: Definition[] };
            assert.equal(
                listedAfterGitAdd.definitions.some((d) => d.alias === "../sister/AGENTS.md"),
                false,
                "git:../sister/** coalesces piecemeal ../sister/AGENTS.md single-file rule",
            );
            for (const f of expectedSisterFiles) {
                assert.equal(await memberOf(db, wsId, f), true, `${f} is a member under git:../sister/**`);
            }

            // 6. Create-scope parity: client-authored `git:../sister/**` admits creating `../sister/new.md` under scope=root
            //    with `incorporation: "creation"` so the untracked new file stays immediately visible.
            const planGit = await GitMembership.planCreation(db, wsId, "../sister/new-via-git.md");
            assert.deepEqual(planGit, { ok: true, incorporation: "creation" });

            // Switch to `../sister/**` and verify identical create-scope admission & incorporation!
            await daemon.invokeModuleAction("workspace.members.remove", { file: "git:../sister/**" }, workspaceContext(wsId));
            await daemon.invokeModuleAction("workspace.members.add", { files: ["../sister/**"] }, workspaceContext(wsId));
            await daemon.settleFunctionality(wsId);
            const planDir = await GitMembership.planCreation(db, wsId, "../sister/new-via-dir.md");
            assert.deepEqual(planDir, { ok: true, incorporation: "creation" });
        } finally {
            await daemon.stop();
            await db.close();
            await rm(parentDir, { recursive: true, force: true });
        }
    });
});
});
