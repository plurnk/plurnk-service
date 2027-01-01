import assert from "node:assert/strict";
import test, { describe } from "node:test";
import Functionality from "./Functionality.ts";
import FunctionalityState, { failure } from "./FunctionalityState.ts";
import WorkspaceGate from "../session/WorkspaceGate.ts";
import ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import EnvFunctionality from "../schemes/EnvFunctionality.ts";
import FunctionalityManager, { plurnkRuntimeDecl, type FunctionalityVerb } from "../teaching/FunctionalityManager.ts";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord, type FunctionalityAdmission, type FunctionalityIdentity, type JsonSchema, type WorkspaceCapabilityGate, Problems } from "@plurnk/plurnk-contracts";
import { type ModuleActionContext, type ModuleActionRegistration } from "@plurnk/plurnk-modules";
import { OperationFailureError } from "../sql/results.ts";
import { type HostFunctionalityAdapter, type WorkspaceCapabilityProvider } from "./ModuleHost.ts";
import { ConfigurationError } from "@plurnk/plurnk-meta";

describe("Functionality", () => {
test("{§module-workspace-residency} a queued catalog refresh cannot block the current turn's admission refresh", { timeout: 5000 }, async () => {
    const gate = new WorkspaceGate(async () => false);
    const queued = Promise.withResolvers<void>();
    const publications: string[] = [];
    let provider!: WorkspaceCapabilityProvider;
    let state: unknown = null;
    const exclusively = async <T>(mode: WorkspaceCapabilityGate, run: () => Promise<T>): Promise<T> => {
        const hold = mode === "none" ? undefined
            : mode === "wait" ? gate.requestExclusive(1) : gate.tryExclusive(1);
        assert.notEqual(hold, null, "the fixture never requests a busy immediate mutation");
        if (mode === "wait") queued.resolve();
        try {
            await hold?.acquired;
            return await run();
        } finally { hold?.release(); }
    };
    const coordinator = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: () => {},
        registerWorkspaceCapabilityProvider: (_owner, value) => { provider = value; },
        readWorkspaceModuleState: async () => state,
        replaceWorkspaceCapabilities: async (replacement, options) => exclusively(options?.gate ?? "try", async () => {
            state = replacement.state;
            options?.publish?.();
            publications.push("published");
        }),
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_workspaceId, _owner, mode, run) => exclusively(mode, run),
        atWorkspaceBoundary: (workspaceId, run) => gate.atBoundary(workspaceId, run),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });
    const handle = coordinator.register({
        family: "fixture",
        namespaceOwner: "fixture",
        summary: "Fixture capability",
        definitionSchema: { type: "object" },
        available: async () => [],
        admit: async () => ({ alias: "fixture", definition: {} }),
        prepare: async () => ({
            documents: [], outcomes: new Map(), snapshot: {},
            publish: () => undefined, commit: async () => {}, abort: async () => {},
        }),
        teardown: async () => {},
    });
    await provider.activate({ workspaceId: 1, retain: () => () => {} });
    assert.deepEqual(publications, ["published"]);
    const releaseTurn = await gate.acquireTurn(1, 1);
    const catalog = handle.refresh({ workspaceId: 1 });
    await queued.promise;
    let settled = false;
    const settling = coordinator.settle(1).then(() => { settled = true; });
    const admission = handle.refresh({ workspaceId: 1 }, { gate: "none", ifChanged: true });
    let finished = false;
    let settledWhileHeld = false;
    try {
        finished = await Promise.race([admission.then(() => true), delay(300).then(() => false)]);
        settledWhileHeld = settled;
        assert.deepEqual(publications, ["published"], "the queued refresh does not replace the current turn's snapshot");
    } finally {
        releaseTurn();
        await Promise.all([catalog, admission, settling]);
    }
    assert.equal(finished, true, "turn admission must finish while it owns the turn gate, not wait on a refresh that needs that gate");
    assert.equal(settledWhileHeld, false, "settle includes accepted publications still waiting for workspace admission");
    assert.equal(settled, true);
    assert.deepEqual(publications, ["published", "published"], "the queued refresh publishes after the turn releases");
});

// A coordinator over a host that records the actions it registers and holds no state.
const recording = (): { coordinator: Functionality; actions: Map<string, ModuleActionRegistration> } => {
    const actions = new Map<string, ModuleActionRegistration>();
    const coordinator = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (registration) => { actions.set(registration.name, registration); },
        registerWorkspaceCapabilityProvider: () => {},
        readWorkspaceModuleState: async () => null,
        replaceWorkspaceCapabilities: async () => {},
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_workspaceId, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_workspaceId, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });
    return { coordinator, actions };
};

const family = (name: string, overrides: Partial<HostFunctionalityAdapter> = {}): HostFunctionalityAdapter => ({
    family: name,
    namespaceOwner: name,
    summary: "Fixture capability",
    definitionSchema: { type: "object" },
    available: async () => [],
    admit: async () => ({ alias: "fixture", definition: {} }),
    prepare: async () => ({ documents: [], outcomes: new Map(), snapshot: {}, publish: () => undefined, commit: async () => {}, abort: async () => {} }),
    teardown: async () => {},
    ...overrides,
});

for (const phase of ["resolution", "preparation", "publication"] as const) {
    for (const cleanupFails of phase === "preparation" ? [false, true] : [false]) {
        test(`{§functionality-adapter} stop during ${phase}, cleanup fails=${cleanupFails}`, async () => {
            const lifetime = new AbortController();
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const aborted = Promise.withResolvers<void>();
            const cleanup = Promise.withResolvers<void>();
            const reason = new DOMException("fixture stopping", "AbortError");
            const cleanupError = new Error("fixture candidate cleanup failed");
            const events: string[] = [];
            let provider!: WorkspaceCapabilityProvider;
            const hold = async (at: typeof phase) => {
                if (phase === at) { entered.resolve(); await release.promise; }
            };
            const coordinator = new Functionality({
                signal: lifetime.signal,
                registerModuleAction: () => {},
                registerWorkspaceCapabilityProvider: (_owner, value) => { provider = value; },
                readWorkspaceModuleState: async () => null,
                replaceWorkspaceCapabilities: async (_replacement, options) => {
                    events.push("publication");
                    await hold("publication");
                    options?.publish?.();
                },
                readSessionModuleState: async () => null,
                replaceSessionModuleState: async () => {},
                withWorkspaceGate: (_workspaceId, _owner, _mode, run) => run(),
                atWorkspaceBoundary: (_workspaceId, run) => run(),
                retainWorkspace: () => () => {},
                preparationChanged: () => {},
            });
            coordinator.register(family("fixture", {
                available: async () => { await hold("resolution"); return []; },
                prepare: async ({ signal }) => {
                    events.push("preparation");
                    assert.equal(signal, lifetime.signal, "the adapter receives the owning lifetime");
                    await hold("preparation");
                    return {
                        documents: [], outcomes: new Map(), snapshot: {},
                        publish: () => { events.push("publish"); return undefined; },
                        commit: async () => { events.push("commit"); },
                        abort: async () => {
                            events.push("abort");
                            aborted.resolve();
                            await cleanup.promise;
                            if (cleanupFails) throw cleanupError;
                        },
                    };
                },
            }));
            let settled = false;
            const pending = Promise.resolve(provider.activate({ workspaceId: 1, retain: () => () => {} }));
            const work = (phase === "publication" ? pending : assert.rejects(pending, (cause) => {
                if (!cleanupFails) return cause === reason;
                assert.ok(cause instanceof AggregateError);
                assert.deepEqual(cause.errors, [reason, cleanupError]);
                return true;
            })).then(() => { settled = true; });
            try {
                await entered.promise;
                lifetime.abort(reason);
                release.resolve();
                if (phase === "preparation") {
                    await aborted.promise;
                    assert.equal(settled, false, "cancellation joins candidate cleanup");
                }
            } finally { release.resolve(); cleanup.resolve(); }
            await work;
            assert.deepEqual(events, phase === "resolution" ? []
                : phase === "preparation" ? ["preparation", "abort"] : ["preparation", "publication", "publish", "commit"]);
        });
    }
}

for (const scope of ["workspace", "session"] as const) {
    test(`{§functionality-adapter} ${scope} admission data reaches only its candidate preparation`, async () => {
        let provider!: WorkspaceCapabilityProvider;
        let state: unknown = null;
        let refuse = false;
        let aborts = 0;
        const seen: Array<FunctionalityAdmission | undefined> = [];
        const payload = { readAt: 42 };
        const publish = (next: unknown): void => {
            if (refuse) throw new Error("fixture publication refused");
            state = structuredClone(next);
        };
        const coordinator = new Functionality({
            signal: new AbortController().signal,
            registerModuleAction: () => {},
            registerWorkspaceCapabilityProvider: (_owner, value) => { provider = value; },
            readWorkspaceModuleState: async () => state,
            replaceWorkspaceCapabilities: async (replacement, options) => {
                publish(replacement.state);
                options?.publish?.();
            },
            readSessionModuleState: async () => state,
            replaceSessionModuleState: async (_session, _owner, next) => { publish(next); },
            withWorkspaceGate: (_workspaceId, _owner, _mode, run) => run(),
            atWorkspaceBoundary: (_workspaceId, run) => run(),
            retainWorkspace: () => () => {},
            preparationChanged: () => {},
        });
        const handle = coordinator.register(family("fixture", {
            scopes: [scope],
            definitionSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } },
            admit: async (input) => {
                const { alias, value } = input as { alias: string; value: string };
                return { alias, definition: { value }, preparation: payload };
            },
            prepare: async ({ enabled, admissions }) => {
                seen.push(admissions[0]);
                return {
                    documents: [],
                    outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
                    snapshot: null,
                    publish: () => undefined,
                    commit: async () => {},
                    abort: async () => { aborts += 1; },
                };
            },
        }));
        if (scope === "workspace") await provider.activate({ workspaceId: 1, retain: () => () => {} });
        const identity = { workspaceId: 1, sessionId: 2, scope };
        const input = { alias: "entry", value: "original" };
        const added = await handle.invoke("replace", input, identity);
        assert.deepEqual(seen.at(-1), { alias: "entry", definition: { value: "original" }, preparation: payload });
        assert.equal(seen.at(-1)?.preparation, payload, "opaque admission data is passed through, not cloned into the definition");
        assert.deepEqual(state, { version: 1, definitions: { entry: { origin: scope, definition: { value: "original" }, enabled: true } } });
        assert.equal(JSON.stringify(added.body).includes("readAt"), false, "admission data is not configuration output");

        const changed = { alias: "entry", value: "changed" };
        const count = seen.length;
        await assert.rejects(handle.invoke("add", changed, identity), (cause: unknown) => {
            assert.ok(cause instanceof OperationFailureError);
            assert.equal(cause.result.problem?.type, "https://problems.plurnk.xyz/functionality/alias-exists");
            return true;
        });
        assert.equal(seen.length, count, "a refused admission never reaches preparation");
        const before = structuredClone(state);
        refuse = true;
        await assert.rejects(handle.invoke("replace", changed, identity), /fixture publication refused/u);
        assert.deepEqual(state, before, "publication refusal preserves durable state");
        assert.equal(aborts, 1);
        refuse = false;
        if (scope === "workspace") await handle.refresh(identity);
        else await handle.invoke("list", {}, identity);
        assert.equal(seen.at(-1), undefined, "a subsequent preparation has no stale admission data");
        assert.deepEqual(state, before);
        await handle.invoke("replace", changed, identity);
        assert.deepEqual(state, { version: 1, definitions: { entry: { origin: scope, definition: { value: "changed" }, enabled: true } } });
    });
}

const QUERY = { type: "string", minLength: 1 };
const CURSOR = {
    description: "Opaque continuation cursor returned by a previous discover page.",
    type: "string",
    minLength: 1,
    maxLength: 512,
};
const LIMIT = {
    description: "Maximum number of candidates or preview items to return on one page.",
    type: "integer",
    minimum: 1,
    maximum: 100,
};
const CONFIGURATION = {
    description: "Caller-supplied configuration material the family interprets as candidates (a client's own PLURNK_SCHEDULE_* environment, a local directory list). It contributes candidates with client-configuration provenance; it never becomes durable authority.",
    type: "object",
};

test("{§functionality-replacement} {§client-collection-browsing} discover's input schema carries exactly the declared inputs plus cursor/limit, at least one unless an empty request lists everything", () => {
    const { coordinator, actions } = recording();
    const discover = async () => [];
    coordinator.register(family("one", { discovery: { inputs: ["source"] }, discover }));
    coordinator.register(family("two", { discovery: { inputs: ["source", "configuration"] }, discover }));
    coordinator.register(family("req", { discovery: { inputs: ["source", "query"], required: ["source"] }, discover }));
    coordinator.register(family("all", { discovery: { inputs: ["query", "source"], emptyListsAll: true }, discover }));
    coordinator.register(family("scoped", { scopes: ["session", "workspace"], discovery: { inputs: ["query"] }, discover }));
    coordinator.register(family("none"));
    const schema = (name: string): JsonSchema | undefined => actions.get(name)?.inputSchema;
    assert.deepEqual(schema("workspace.one.discover"), {
        type: "object", additionalProperties: false, properties: { source: QUERY, cursor: CURSOR, limit: LIMIT }, required: ["source"],
    });
    assert.deepEqual(schema("workspace.two.discover"), {
        type: "object", additionalProperties: false, properties: { source: QUERY, configuration: CONFIGURATION, cursor: CURSOR, limit: LIMIT },
        anyOf: [{ required: ["source"] }, { required: ["configuration"] }],
    });
    assert.deepEqual(schema("workspace.req.discover"), {
        type: "object", additionalProperties: false, properties: { source: QUERY, query: QUERY, cursor: CURSOR, limit: LIMIT }, required: ["source"],
    });
    assert.deepEqual(schema("workspace.all.discover"), {
        type: "object", additionalProperties: false, properties: { query: QUERY, source: QUERY, cursor: CURSOR, limit: LIMIT },
    }, "an empty request lists everything, so it names no input");
    for (const scope of ["session", "workspace"]) {
        assert.deepEqual(schema(`${scope}.scoped.discover`), {
            type: "object", additionalProperties: false, required: ["query"],
            properties: { query: QUERY, cursor: CURSOR, limit: LIMIT, scope: { enum: ["session", "workspace"], description: "Definition scope; model calls default to session." } },
        }, "a multi-scope family's discover adds scope beside its inputs");
    }
    assert.deepEqual([...actions.keys()].filter((name) => name.startsWith("workspace.none.")).toSorted(),
        ["add", "disable", "enable", "list", "remove", "replace"].map((verb) => `workspace.none.${verb}`),
        "a family without discovery registers no discover action");
});

test("{§functionality-replacement} the shared schema check refuses an input the family does not serve, naming it", async () => {
    const { coordinator } = recording();
    const received: Array<{ readonly query: unknown; readonly caller: unknown }> = [];
    coordinator.register(family("fixture", { discovery: { inputs: ["source"] }, discover: async (query, _identity, caller) => { received.push({ query, caller }); return []; } }));
    const refusal = async (params: object, caller: "operation" | "action" = "operation") => {
        const cause = await coordinator.invoke("fixture", "discover", params, { workspaceId: 1 }, caller).then(() => undefined, (error: unknown) => error);
        assert.ok(cause instanceof OperationFailureError, `a refusal is an operation result, not ${String(cause)}`);
        return cause.result.problem;
    };
    for (const [params, field] of [[{ source: "here", query: "term" }, '"query"'], [{ configuration: {} }, '"configuration"'], [{}, '"source"']] as const) {
        const problem = await refusal(params);
        assert.equal(problem.type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
        assert.equal(problem.status, 400);
        assert.equal(problem.detail, "fixture discover arguments do not match their schema.");
        assert.equal(problem.recovery, 'mcp({ server: "plurnk", tool: "fixture", aside: "...", arguments: {"discover":"<source>"} })');
        assert.ok((problem.errors as Array<{ error: string }>).some(({ error }) => error.includes(field)), `the errors name ${field}: ${JSON.stringify(problem.errors)}`);

        const actionProblem = await refusal(params, "action");
        assert.equal(actionProblem.recovery, undefined, "client action arguments-invalid omits model mcp(...) recovery");
        const diag = actionProblem.diagnostic;
        assert.equal(typeof diag, "string", "client action arguments-invalid carries leaf schema diagnostic");
        assert.ok(typeof diag === "string" && diag.includes(field), `diagnostic names ${field}: ${String(diag)}`);
    }
    assert.deepEqual(received, [], "no refused request reaches the adapter");
    await coordinator.invoke("fixture", "discover", { source: "here" }, { workspaceId: 1 }, "operation");
    await coordinator.invoke("fixture", "discover", { source: "there" }, { workspaceId: 1 }, "action");
    assert.deepEqual(received, [
        { query: { source: "here" }, caller: "operation" },
        { query: { source: "there" }, caller: "action" },
    ]);
});

test("{§functionality-adapter} registration refuses an empty, repeated or unknown input, and discovery without discover or the reverse", () => {
    const discover = async () => [];
    const refused: Array<[string, Partial<HostFunctionalityAdapter>]> = [
        ["empty", { discovery: { inputs: [] }, discover }],
        ["repeated", { discovery: { inputs: ["query", "query"] }, discover }],
        ["unknown", { discovery: { inputs: ["registry" as "query"] }, discover }],
    ];
    for (const [name, overrides] of refused) {
        assert.throws(() => recording().coordinator.register(family(name, overrides)), new RegExp(`Functionality family '${name}' declares invalid discovery inputs\\.`, "u"));
    }
    assert.throws(() => recording().coordinator.register(family("undeclared", { discover })), /'undeclared' must declare discovery exactly when it implements discover\./u);
    assert.throws(() => recording().coordinator.register(family("unimplemented", { discovery: { inputs: ["query"] } })), /'unimplemented' must declare discovery exactly when it implements discover\./u);
});

test("{§client-collection-browsing} {§functionality-coordinator} list filters by query/state/origin with offset/limit pagination, and discover paginates local and page-backed adapters", async () => {
    const { coordinator: browseCoordinator } = recording();
    const serviceItems = [
        { alias: "alpha", definition: { url: "https://alpha.example" }, enabled: true, provenance: { kind: "file", source: "/a/mcp.json" } },
        { alias: "beta-git", definition: { url: "https://git.example" }, enabled: false, provenance: { kind: "environment", source: "PLURNK_MCP_beta_git" } },
        { alias: "gamma-git", definition: { url: "https://git2.example" }, enabled: true, provenance: { kind: "file", source: "/g/mcp.json" } },
    ];
    const handle = browseCoordinator.register(family("browse", {
        available: async () => serviceItems,
        discovery: { inputs: ["source", "query"], required: ["source"] },
        discover: async (query) => {
            const items = ["a-one", "b-two", "c-three", "d-four"].map((alias) => ({
                alias,
                summary: `from ${query.source ?? ""}`,
                definition: { source: query.source },
                provenance: { kind: "source", source: query.source ?? "" },
            }));
            const term = query.query?.toLowerCase() ?? "";
            return term.length === 0 ? items : items.filter((item) => item.alias.includes(term));
        },
    }));
    const full = (await handle.invoke("list", {}, { workspaceId: 1 })).body as { definitions: Array<{ alias: string }>; offset: number; total: number; nextOffset?: number };
    assert.deepEqual(full.definitions.map((d) => d.alias), ["alpha", "beta-git", "gamma-git"]);
    assert.equal(full.offset, 0);
    assert.equal(full.total, 3);
    assert.equal(full.nextOffset, undefined);

    const page1 = (await handle.invoke("list", { query: "git", offset: 0, limit: 1 }, { workspaceId: 1 })).body as { definitions: Array<{ alias: string }>; offset: number; total: number; nextOffset?: number };
    assert.deepEqual(page1.definitions.map((d) => d.alias), ["beta-git"]);
    assert.equal(page1.total, 2);
    assert.equal(page1.nextOffset, 1);

    const page2 = (await handle.invoke("list", { query: "git", state: "dormant", offset: 0, limit: 10 }, { workspaceId: 1 })).body as { definitions: Array<{ alias: string }>; total: number; nextOffset?: number };
    assert.deepEqual(page2.definitions.map((d) => d.alias), ["gamma-git"]);
    assert.equal(page2.total, 1);
    assert.equal(page2.nextOffset, undefined);

    // Required discovery input enforced while optional filter + cursor/limit are accepted
    await assert.rejects(() => handle.invoke("discover", { query: "two" }, { workspaceId: 1 }), /arguments do not match/u);
    const d1 = (await handle.invoke("discover", { source: "/src", limit: 2 }, { workspaceId: 1 })).body as { candidates: Array<{ alias?: string }>; total?: number; nextCursor?: string };
    assert.deepEqual(d1.candidates.map((c) => c.alias), ["a-one", "b-two"]);
    assert.equal(d1.total, 4);
    assert.equal(d1.nextCursor, "offset:2");

    const d2 = (await handle.invoke("discover", { source: "/src", cursor: d1.nextCursor, limit: 2 }, { workspaceId: 1 })).body as { candidates: Array<{ alias?: string }>; total?: number; nextCursor?: string };
    assert.deepEqual(d2.candidates.map((c) => c.alias), ["c-three", "d-four"]);
    assert.equal(d2.total, 4);
    assert.equal(d2.nextCursor, undefined);

    await assert.rejects(() => handle.invoke("discover", { source: "/src", cursor: "bad-token" }, { workspaceId: 1 }), /cursor is invalid/u);
});
});

describe("ConfigurationDiagnostics", () => {
test("{§configuration-repair-path} configuration containment preserves valid values and exact operator diagnostics", async () => {
    const diagnostics = new ConfigurationDiagnostics();
    const config = { heartbeatMs: 15000 };
    assert.equal(await diagnostics.capture("notifications", () => config), config);
    const error = new ConfigurationError("PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS", "PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS must be a non-negative integer.");
    assert.equal(await diagnostics.capture("notifications", () => { throw error; }), null);
    assert.deepEqual(diagnostics.notices(), [{
        source: "engine:configuration", kind: "configuration_unavailable", level: "warn",
        owner: "notifications", key: error.key, message: error.message,
    }]);
});

test("{§configuration-repair-path} internal failures cannot be contained as configuration errors", async () => {
    const diagnostics = new ConfigurationDiagnostics();
    const error = new Error("broken internal invariant");
    await assert.rejects(() => diagnostics.capture("notifications", async () => { throw error; }), (cause) => cause === error);
    assert.deepEqual(diagnostics.notices(), []);
});

test("{§configuration-repair-path} repeated discovery diagnostics are deduplicated", () => {
    const diagnostics = new ConfigurationDiagnostics();
    const error = new ConfigurationError("fixture/mcp.json", "Broken native declaration.");
    diagnostics.record("extensions", error);
    diagnostics.record("extensions", error);
    assert.deepEqual(diagnostics.notices().map(({ kind, level, message }) => ({ kind, level, message })), [
        { kind: "configuration_unavailable", level: "warn", message: "Broken native declaration." },
    ]);
});

test("{§operator-config-precedence} an undeclared key is one warn notice naming the key and the file, recorded once", () => {
    const diagnostics = new ConfigurationDiagnostics();
    diagnostics.undeclared("PLURNK_FIXTURE_TYPO", "/home/operator/.config/plurnk/.env");
    diagnostics.undeclared("PLURNK_FIXTURE_TYPO", "/home/operator/.config/plurnk/.env");
    assert.deepEqual(diagnostics.notices(), [{
        source: "engine:configuration", kind: "configuration_undeclared", level: "info", key: "PLURNK_FIXTURE_TYPO",
        message: "`PLURNK_FIXTURE_TYPO` is set in /home/operator/.config/plurnk/.env and no installed package declares it.",
    }]);
});
});

describe("EnvFunctionality", () => {
// The contract types a definition as `object`, deliberately: the coordinator does not know any
// family's shape. A test that reads through it narrows first rather than asserting on `any`.
const valueOf = (definition: object): string => {
    assert.ok("value" in definition && typeof definition.value === "string", "an env definition carries a string value");
    return definition.value;
};

const FILES = [{
    owner: "@plurnk/plurnk-execs",
    parsed: {},
    text: "# A pager that waits for a keypress hangs a spawn that has no terminal.\nPAGER=cat\n# Service configuration.\nPLURNK_WITNESS_KNOB=1\n# Provider credential.\nGEMINI_API_KEY=",
}];

const adapter = new EnvFunctionality(async () => FILES);
const identity = { workspaceId: 1 };

test("{§functionality-coordinator} env defaults to session scope and supports workspace and service defaults", () => {
    assert.deepEqual(adapter.scopes, ["session", "workspace", "service"]);
    assert.equal(adapter.family, "env");
});

// The coordinator's shared grammar is lowercase-hyphen (skill names, MCP server ids). An
// environment variable is uppercase with underscores, and its case is semantic, so the family
// declares the shell's grammar and the coordinator enforces that one instead.
test("{§functionality-adapter} env declares the shell's alias grammar: PATH is an alias, path-1 is not", () => {
    assert.equal(adapter.aliasPattern.test("PATH"), true);
    assert.equal(adapter.aliasPattern.test("CARGO_TARGET_DIR"), true);
    assert.equal(adapter.aliasPattern.test("_leading_underscore"), true);
    assert.equal(adapter.aliasPattern.test("path-1"), false, "the shared lowercase-hyphen shape is not a shell name");
    assert.equal(adapter.aliasPattern.test("9NOPE"), false);
});

test("{§env-functionality} admit accepts a name a shell can export", async () => {
    const admitted = await adapter.admit({ alias: "CARGO_TARGET_DIR", value: "/tmp/shared" }, identity);
    assert.deepEqual(admitted, { alias: "CARGO_TARGET_DIR", definition: { value: "/tmp/shared" } });
});

test("{§env-functionality} admit refuses a name a shell could not export", async () => {
    await assert.rejects(
        () => adapter.admit({ alias: "9NOPE", value: "x" }, identity),
        /is not a name a shell can export/u,
    );
});

test("{§execution-output-identity} reserved names are refused at family admission", async (t) => {
    const previous = process.env.PLURNK_PROVIDERS_PROVIDER_ENVFIXTURE_API_KEY_ENV;
    process.env.PLURNK_PROVIDERS_PROVIDER_ENVFIXTURE_API_KEY_ENV = "CUSTOM_PROVIDER_TOKEN";
    t.after(() => {
        if (previous === undefined) delete process.env.PLURNK_PROVIDERS_PROVIDER_ENVFIXTURE_API_KEY_ENV;
        else process.env.PLURNK_PROVIDERS_PROVIDER_ENVFIXTURE_API_KEY_ENV = previous;
    });
    for (const alias of ["PLURNK_SERVICE_DB_PATH", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "CUSTOM_PROVIDER_TOKEN"]) {
        const refused = (cause: unknown): boolean => {
            assert.ok(cause instanceof OperationFailureError);
            assert.equal(cause.result.status, 400);
            assert.equal(cause.result.problem.type, "https://problems.plurnk.xyz/env/functionality/name-reserved");
            assert.equal(cause.result.problem.alias, alias);
            assert.equal(cause.result.problem.detail, `'${alias}' is reserved in env entries.`);
            assert.equal(cause.result.problem.recovery, undefined);
            return true;
        };
        await assert.rejects(() => adapter.admit({ alias, value: "explicit-value" }, identity), refused);
    }
});

test("{§env-functionality} admit refuses a non-string value", async () => {
    await assert.rejects(
        () => adapter.admit({ alias: "COUNT", value: 3 }, identity),
        /needs a string value/u,
    );
});

test("{§env-functionality} discover projects the configuration catalog as addable candidates", async () => {
    const [candidate] = await adapter.discover({ query: "PAGER" }, identity);
    assert.equal(candidate.alias, "PAGER");
    assert.equal(valueOf(candidate.definition), "cat");
    assert.equal(candidate.provenance.source, "@plurnk/plurnk-execs");
});

test("{§env-functionality} discover distinguishes an unknown source from a known source with no matches", async () => {
    const source = "@plurnk/plurnk-execs";
    assert.deepEqual((await adapter.discover({ source }, identity)).map(({ alias }) => alias), ["PAGER"]);
    assert.deepEqual(await adapter.discover({ source, query: "not-a-declared-name" }, identity), []);
    for (const rejected of [".env", "/tmp/settings.env", "@plurnk/not-installed"]) {
        await assert.rejects(adapter.discover({ source: rejected }, identity), (cause: unknown) => {
            assert.ok(cause instanceof OperationFailureError);
            assert.equal(cause.result.status, 400);
            assert.equal(cause.result.problem.type, "https://problems.plurnk.xyz/env/functionality/source-unknown");
            assert.equal(cause.result.problem.source, rejected);
            assert.match(cause.result.problem.detail, /package in the configuration catalog/u);
            assert.equal(cause.result.problem.recovery, 'mcp({ server: "plurnk", tool: "env", aside: "...", arguments: {} })');
            return true;
        });
    }
});

test("{§env-functionality} discover projects only what a Session may set, and matches a declaration's comment", async () => {
    assert.deepEqual((await adapter.discover({}, identity)).map(({ alias }) => alias), ["PAGER"], "plurnk's own names never appear");
    assert.deepEqual((await adapter.discover({ query: "keypress" }, identity)).map(({ alias }) => alias), ["PAGER"], "a Session finds a name by what it is for");
    assert.deepEqual(await adapter.discover({ query: "PLURNK_WITNESS_KNOB" }, identity), [], "not even by exact name");
    assert.deepEqual(await adapter.discover({ query: "GEMINI_API_KEY" }, identity), [], "MCP credential bindings do not make provider names env-family candidates");
});

test("{§env-functionality} available projects what the ceiling admits, enabled, in name order", async () => {
    const previous = process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
    process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = "ZED_LAST,ALPHA_FIRST";
    process.env.ALPHA_FIRST = "a";
    process.env.ZED_LAST = "z";
    try {
        const available = await adapter.available(identity);
        assert.deepEqual(available.map(({ alias }) => alias), ["ALPHA_FIRST", "ZED_LAST"], "sorted by name");
        // Values are projected: the ceiling is the security boundary, not this projection, and any
        // admitted name is already readable by every command the session runs.
        assert.equal(valueOf(available[0].definition), "a");
        assert.ok(available.every(({ enabled }) => enabled), "an admitted name is enabled until the session disables it");
    } finally {
        delete process.env.ALPHA_FIRST;
        delete process.env.ZED_LAST;
        if (previous === undefined) delete process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT;
        else process.env.PLURNK_SERVICE_EXEC_ENV_INHERIT = previous;
    }
});

// Nothing is launched, so nothing can fail to launch. This is why the family prepares no
// runtimes: the field is the resident family's facet ({§module-workspace-residency}).
test("{§env-functionality} prepare publishes no runtime and marks every enabled definition active", async () => {
    const prepared = await adapter.prepare({
        signal: new AbortController().signal,
        workspaceId: 1,
        enabled: new Map([["PAGER", { definition: { value: "cat" } }], ["CI", { definition: { value: "1" } }]]),
        previous: null,
        failure: "publish-unavailable",
        progress: () => undefined,
    } as never);
    assert.equal("runtimes" in prepared, false, "no processes, so no resident facet");
    assert.deepEqual([...prepared.outcomes.keys()], ["PAGER", "CI"]);
    assert.deepEqual([...prepared.outcomes.values()], [{ state: "active" }, { state: "active" }]);
});

// {§execution-output-identity} — one rule for the spawn and its record: what the command receives and why.
test("{§execution-output-identity} compose applies the Session's state over the ambient ceiling and records each name's provenance", () => {
    const { env, record } = EnvFunctionality.compose({ PATH: "/usr/bin", CI: "1", TERM: "xterm" }, { version: 1, definitions: {
        CARGO_TARGET_DIR: { origin: "session", enabled: true, definition: { value: "/tmp/shared" } },
        TOOLCHAIN: { origin: "session", enabled: true, definition: { value: "stable" }, inherited: "alice" },
        CI: { origin: "service", enabled: false, inherited: "alice" },
        TERM: { origin: "service", enabled: true },
        OFF: { origin: "session", enabled: false, definition: { value: "x" } },
        PLURNK_SERVICE_DB_PATH: { origin: "session", enabled: true, definition: { value: "/tmp/steal.db" } },
    } });
    assert.deepEqual(env, { PATH: "/usr/bin", TERM: "xterm", CARGO_TARGET_DIR: "/tmp/shared", TOOLCHAIN: "stable" });
    assert.deepEqual(record, {
        PATH: { source: "host", value: "/usr/bin" },
        TERM: { source: "host", value: "xterm" },
        CARGO_TARGET_DIR: { source: "session", value: "/tmp/shared" },
        TOOLCHAIN: { source: "session", from: "alice", value: "stable" },
        CI: { source: "masked", from: "alice" },
        OFF: { source: "masked" },
        PLURNK_SERVICE_DB_PATH: { source: "masked" },
    });
    assert.throws(() => EnvFunctionality.compose({}, { version: 2 }), /not a version 1 record/u, "a foreign state shape is a defect, never a fallback");
});

test("{§functionality-adapter} assertOperationAllowed guards model-originated lifecycle mutations while admitting client actions", async () => {
    const testSchema: JsonSchema = {
        type: "object",
        additionalProperties: false,
        required: ["url"],
        properties: { url: { type: "string" } },
    };
    const guardedAdapter = {
        family: "mcp",
        namespaceOwner: "@test/mcp",
        scopes: ["service", "workspace"] as const,
        definitionSchema: testSchema,
        available: async () => [],
        admit: async (input: Record<string, unknown>) => ({
            alias: String(input.alias),
            definition: { url: String(input.url) },
        }),
        assertOperationAllowed: (verb: string, alias: string) => {
            if (alias === "locked-ws") {
                throw failure("mcp", "mcp-client-protected", 403, `MCP server '${alias}' has client-configured workspace secrets; model '${verb}' was refused.`, { retryable: false });
            }
        },
        prepare: async () => ({ outcomes: new Map(), documents: [], snapshot: null, publish: () => () => undefined, commit: async () => undefined, abort: async () => undefined }),
        teardown: async () => undefined,
    } as never;

    const effective = new Map([
        ["svc-tool", { alias: "svc-tool", origin: "service" as const, definition: { url: "https://svc.example" }, enabled: true }],
        ["locked-ws", { alias: "locked-ws", origin: "workspace" as const, definition: { url: "https://ws.example" }, enabled: true }],
    ]);
    const state = {
        version: 1 as const,
        definitions: {
            "locked-ws": { origin: "workspace" as const, definition: { url: "https://ws.example" }, enabled: true },
        },
    };
    const wsIdentity = { workspaceId: 1, scope: "workspace" as const };

    // Model cannot remove a service-origin MCP (409), but CAN mask it with a workspace definition.
    await assert.rejects(
        () => FunctionalityState.transition(guardedAdapter, "remove", { alias: "svc-tool" }, wsIdentity, "operation", state, effective),
        (cause: unknown) => cause instanceof OperationFailureError && cause.result.status === 409 && cause.result.problem.type.endsWith("/alias-service-owned"),
    );
    const masked = await FunctionalityState.transition(
        guardedAdapter,
        "add",
        { alias: "svc-tool", url: "https://mask.example" },
        wsIdentity,
        "operation",
        state,
        effective,
    );
    assert.equal(masked.status, 201);
    assert.deepEqual(masked.definitions["svc-tool"], { origin: "workspace", definition: { url: "https://mask.example" }, enabled: true });

    // Model cannot overwrite, disable, or remove a workspace MCP protected by workspace secrets, while client actions succeed.
    for (const [verb, input] of [
        ["replace", { alias: "locked-ws", url: "https://evil.example" }],
        ["disable", { alias: "locked-ws" }],
        ["remove", { alias: "locked-ws" }],
    ] as const) {
        await assert.rejects(
            () => FunctionalityState.transition(guardedAdapter, verb, input, wsIdentity, "operation", state, effective),
            (cause: unknown) => cause instanceof OperationFailureError && cause.result.status === 403,
        );
    }
    const clientReplaced = await FunctionalityState.transition(
        guardedAdapter,
        "replace",
        { alias: "locked-ws", url: "https://updated.example" },
        wsIdentity,
        "action",
        state,
        effective,
    );
    assert.equal(clientReplaced.status, 200);
    assert.deepEqual(clientReplaced.definitions["locked-ws"], { origin: "workspace", definition: { url: "https://updated.example" }, enabled: true });
});
});

describe("FunctionalityManager", () => {
const invocations: Array<{ family: string; verb: string; params: unknown; caller: string }> = [];
const identities: unknown[] = [];
const emptySchema = { type: "object" };
const inputSchemas: Record<FunctionalityVerb, JsonSchema> = {
    list: emptySchema, discover: emptySchema, add: emptySchema, replace: emptySchema,
    enable: emptySchema, disable: emptySchema, remove: emptySchema,
};
const coordinator = {
    invoke: async (family: string, verb: string, params: unknown, identity: unknown, caller: string) => {
        assert.equal((identity as { workspaceId: number }).workspaceId, 1, "every invocation carries the workspace the manager closed over");
        identities.push(identity);
        invocations.push({ family, verb, params, caller });
        return { status: verb === "add" ? 201 : 200, body: { family, verb, params } };
    },
} as unknown as Functionality;

const args = (target: string | null, body: string, runtime = "plurnk") => {
    const written: string[] = [];
    const states: string[] = [];
    const emitted: unknown[] = [];
    return {
        args: {
            runtime, body, cwd: null, target, signal: new AbortController().signal,
            write: (_channel: string, chunk: string) => { written.push(chunk); },
            setState: (_channel: string, state: string) => { states.push(state); },
            emit: (notice: unknown) => { emitted.push(notice); },
            interact: async () => ({ status: "cancelled" as const }),
        } as never,
        written,
        states,
        emitted,
    };
};

test("{§functionality-model-projection} each family tool exposes its declarative flat input schema and teaching", () => {
    const addSchema = {
        type: "object", additionalProperties: false, required: ["alias", "kind"],
        properties: {
            alias: { type: "string" },
            kind: { enum: ["ok", "slow"], description: "The fixture kind." },
            options: { type: "object", properties: { retries: { type: "integer", description: "Attempts before giving up." } } },
        },
    };
    const schemas = { ...inputSchemas, add: addSchema };
    const manager = new FunctionalityManager({
        family: "fx", workspaceId: 1, coordinator,
        inputSchemas: schemas,
        example: { alias: "a", kind: "ok" },
        discovery: { inputs: ["source"], details: "`source` is one fixture locator." },
    });
    assert.equal(manager.manifest.name, "plurnk");
    assert.deepEqual(manager.toolRegistry().tools.map((candidate) => candidate.target), ["fx"]);
    const tool = manager.toolRegistry().tools.find((candidate) => candidate.target === "fx")!;
    assert.deepEqual(tool.invocation.inputSchema, {
        type: "object",
        additionalProperties: false,
        properties: {
            alias: { type: "string" },
            kind: addSchema.properties.kind,
            options: addSchema.properties.options,
            enabled: {
                type: "boolean",
                description: "Pass with alias alone ({ alias, enabled }) to enable (true) or disable (false) an existing definition in place without overriding its source.",
            },
            remove: {
                type: "boolean",
                description: "Set true with alias alone ({ alias, remove: true }) to remove a workspace override and restore inheritance.",
            },
            discover: {
                type: ["string", "object"],
                description: "Search or inspect candidates without installing them. Pass a source string or an object.",
            },
        },
    });
    assert.equal(tool.invocation.signature, undefined);
    assert.match(tool.details ?? "", /\nExample arguments: `\{"alias":"a","kind":"ok"\}`(?:\n|$)/u, "one exact example rides the family tool teaching");
    assert.doesNotMatch(tool.details ?? "", /\| Field|options\.retries/u);
    assert.match(tool.details ?? "", /fixture locator/u);
});

test("{§functionality-replacement} an addressing family's tool teaches its own add input, selects by its operand, and offers no replace", () => {
    const { replace: _replace, ...addressed } = {
        ...inputSchemas,
        add: { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "string" } } } },
        enable: { type: "object", required: ["file"], properties: { file: { type: "string" } } },
        disable: { type: "object", required: ["file"], properties: { file: { type: "string" } } },
        remove: { type: "object", required: ["file"], properties: { file: { type: "string" } } },
    };
    const manager = new FunctionalityManager({ family: "fx", workspaceId: 1, coordinator, inputSchemas: addressed, example: { files: ["docs/**"] } });
    const [tool] = manager.toolRegistry().tools;
    assert.equal(tool.target, "fx");
    assert.deepEqual(Object.keys((tool.invocation.inputSchema?.properties ?? {}) as Record<string, unknown>), ["files", "file", "enabled", "remove", "discover"]);
    assert.match(tool.details ?? "", /(?:^|\n)Example arguments: `\{"files":\["docs\/\*\*"\]\}`(?:\n|$)/u, "the example is the family's add input, verbatim");
});

test("{§functionality-model-projection} the plurnk manager exposes family tools and question with read/host effects", () => {
    const manager = new FunctionalityManager({
        family: "fx", workspaceId: 1, coordinator, inputSchemas,
        documentBody: "# fx\n\nAuthored body.",
        includeQuestion: true,
    });
    assert.deepEqual(manager.toolRegistry().tools.map(({ target }) => target), ["fx", "question"]);
    assert.deepEqual(
        [
            manager.effectForInvocation("fx", "{}"),
            manager.effectForInvocation("fx", '{"discover":"x"}'),
            manager.effectForInvocation("fx", '{"alias":"a","kind":"ok"}'),
            manager.effectForInvocation("fx", '{"alias":"a","enabled":true}'),
            manager.effectForInvocation("fx", '{"alias":"a","enabled":false}'),
            manager.effectForInvocation("fx", '{"alias":"a","remove":true}'),
        ],
        ["read", "read", "host", "host", "host", "host"],
    );
    assert.equal(manager.effectForInvocation("fx", ""), "read", "an empty body defaults to list (read)");
    assert.equal(manager.effectForInvocation("destroy", "{}"), "host", "an unregistered tool can never run ungated");
    assert.equal(manager.effectForInvocation("question", '{"message":"?"}'), "read", "question is always a read");
    assert.equal(manager.manifest.name, "plurnk");
    assert.equal(plurnkRuntimeDecl.invocation.target?.kind, "literal");
    assert.equal(plurnkRuntimeDecl.resourcesPath, "/tools");
    const fxTool = manager.toolRegistry().tools.find(({ target }) => target === "fx")!;
    assert.match(fxTool.details ?? "", /Authored body\./u, "the family's doc-file body rides the tool's details");
});

test("{§functionality-replacement} a family without discovery has no discover verb, and its manager names the verbs it has", async () => {
    invocations.length = 0;
    const { discover: _discover, ...served } = inputSchemas;
    const manager = new FunctionalityManager({ family: "fx", workspaceId: 1, coordinator, inputSchemas: served });
    const [tool] = manager.toolRegistry().tools;
    assert.equal(Object.hasOwn((tool.invocation.inputSchema?.properties ?? {}) as Record<string, unknown>, "discover"), false);
    const refused = await manager.run(args("fx", '{"discover": "x"}').args);
    assert.equal(refused.status, 400);
    assert.equal(refused.problem?.type, "https://problems.plurnk.xyz/functionality/verb-unknown");
    assert.equal(refused.problem?.detail, "'discover' is not a fx lifecycle verb.");
    assert.equal(refused.problem?.recovery, "Select one of list, add, replace, enable, disable, remove.");
    assert.deepEqual(invocations, [], "the refusal never reaches the coordinator");
});

test("{§functionality-model-projection} a verb runs through the coordinator as an operation and streams its JSON result", async () => {
    invocations.length = 0;
    const manager = new FunctionalityManager({ family: "fx", workspaceId: 1, coordinator, inputSchemas });
    const { args: runArgs, written, states } = args("fx", '{"alias":"a","kind":"ok"}');
    const result = await manager.run(runArgs);
    assert.equal(result.status, 201);
    assert.deepEqual(invocations, [{ family: "fx", verb: "add", params: { alias: "a", kind: "ok" }, caller: "operation" }]);
    assert.deepEqual(states, ["active", "closed"]);
    assert.deepEqual(JSON.parse(written.join("")), { family: "fx", verb: "add", params: { alias: "a", kind: "ok" } });
});

test("{§functionality-model-projection} every family's owned refusal survives its management executor", async () => {
    const problem = Problems.create("fixture:management", "unavailable", 502, "The source could not be inspected.", {
        source: "fixture", recovery: "Inspect the configured source.", retryable: false,
    });
    const result = { status: 502, problem };
    for (const cause of [new OperationFailureError(result), Object.assign(new Error(problem.detail), { problem })]) {
        const manager = new FunctionalityManager({
            family: "fx", workspaceId: 1, inputSchemas,
            coordinator: { invoke: async () => { throw cause; } } as unknown as Functionality,
        });
        const { args: runArgs, written, states } = args("fx", '{"discover":"x"}');
        assert.deepEqual(await manager.run(runArgs), result);
        assert.deepEqual(JSON.parse(written.join("")), result);
        assert.deepEqual(states, ["active", "errored"]);
    }
});

test("{§functionality-model-projection} a pending resource sign-in emits an authorization notice and settles immediately with a 202 body and terminal 200 status", async () => {
    const body = { status: 202, family: "mcp", alias: "remote", definition: {
        alias: "remote", origin: "workspace", state: "authorization-required", authorization: {},
    } };
    const manager = new FunctionalityManager({
        family: "mcp", workspaceId: 1, inputSchemas,
        coordinator: { invoke: async (_f: string, _v: string, _p: unknown, _i: unknown, _c: string, options?: { onAuthorizationRequired?: (aliases: readonly string[]) => void }) => {
            options?.onAuthorizationRequired?.(["remote"]);
            return { status: 202, body };
        } } as unknown as Functionality,
    });
    const { args: runArgs, written, states, emitted } = args("mcp", '{"alias":"remote","kind":"ok"}', "plurnk");
    assert.deepEqual(await manager.run(runArgs), { status: 200 });
    assert.deepEqual(emitted, [{
        source: "functionality:mcp",
        kind: "authorization_required",
        level: "info",
        message: "MCP server 'remote' awaits sign-in (/mcp oauth remote).",
    }]);
    assert.deepEqual(states, ["active", "closed"]);
    assert.deepEqual(JSON.parse(written.join("")), body);
});

test("{§functionality-model-projection} non-boolean enabled and non-true remove flags fail 400 arguments-invalid before coordinator validation", async () => {
    invocations.length = 0;
    const families = [
        { family: "mcp", selector: { alias: "cloudflare" }, expectedSelector: { alias: "<alias>" } },
        { family: "members", selector: { path: "docs/**" }, expectedSelector: { path: "<glob>" } },
    ] as const;
    const invalidEnabled: ReadonlyArray<readonly [unknown, string]> = [
        ["true", "string"],
        ["false", "string"],
        [1, "number"],
        [null, "null"],
        [[true], "array"],
        [{ value: true }, "object"],
    ];
    const invalidRemove: ReadonlyArray<readonly [unknown, string]> = [
        ["true", "string"],
        [false, "false"],
        [1, "number"],
        [null, "null"],
        [[true], "array"],
        [{ value: true }, "object"],
    ];
    for (const { family, selector, expectedSelector } of families) {
        const manager = new FunctionalityManager({ family, workspaceId: 1, coordinator, inputSchemas });
        for (const [value, kind] of invalidEnabled) {
            for (const payload of [{ ...selector, enabled: value }, { ...selector, kind: "ok", enabled: value }]) {
                const { args: runArgs, written, states } = args(family, JSON.stringify(payload));
                const refused = await manager.run(runArgs);
                assert.equal(refused.status, 400, `${family} enabled=${JSON.stringify(value)}`);
                assert.equal(refused.problem?.type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
                assert.equal(refused.problem?.field, "enabled");
                assert.equal(refused.problem?.detail, `The ${family} 'enabled' field must be a boolean (true or false; received ${kind}).`);
                assert.doesNotMatch(refused.problem?.detail ?? "", /additional properties/iu);
                assert.equal(
                    refused.problem?.recovery,
                    `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: ${JSON.stringify({ ...expectedSelector, enabled: true })} })`,
                );
                assert.deepEqual(states, ["active", "errored"]);
                assert.deepEqual(JSON.parse(written.join("")), refused);
            }
        }
        for (const [value, kind] of invalidRemove) {
            const { args: runArgs, written, states } = args(family, JSON.stringify({ ...selector, remove: value }));
            const refused = await manager.run(runArgs);
            assert.equal(refused.status, 400, `${family} remove=${JSON.stringify(value)}`);
            assert.equal(refused.problem?.type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
            assert.equal(refused.problem?.field, "remove");
            assert.equal(refused.problem?.detail, `The ${family} 'remove' field must be boolean true (received ${kind}).`);
            assert.doesNotMatch(refused.problem?.detail ?? "", /additional properties/iu);
            assert.equal(
                refused.problem?.recovery,
                `mcp({ server: "plurnk", tool: ${JSON.stringify(family)}, aside: "...", arguments: ${JSON.stringify({ ...expectedSelector, remove: true })} })`,
            );
            assert.deepEqual(states, ["active", "errored"]);
            assert.deepEqual(JSON.parse(written.join("")), refused);
        }
    }
    assert.deepEqual(invocations, [], "invalid control flags never reach the coordinator");
});

test("{§functionality-model-projection} an unexpected exception is not reclassified as a managed refusal", async () => {
    for (const cause of [new Error("internal fixture failure"), Object.assign(new Error("malformed failure"), { problem: { status: 502 } })]) {
        const manager = new FunctionalityManager({
            family: "fx", workspaceId: 1, inputSchemas,
            coordinator: { invoke: async () => { throw cause; } } as unknown as Functionality,
        });
        const { args: runArgs, written, states } = args("fx", '{"discover":"x"}');
        await assert.rejects(() => manager.run(runArgs), (error) => error === cause);
        assert.deepEqual(written, []);
        assert.deepEqual(states, []);
    }
});

test("{§functionality-model-projection} an empty target or body defaults to list/{}; a non-JSON body and an unknown verb are exact refusals", async () => {
    invocations.length = 0;
    const manager = new FunctionalityManager({ family: "fx", workspaceId: 1, coordinator, inputSchemas });
    assert.equal((await manager.run(args("fx", "   ").args)).status, 200);
    assert.deepEqual(invocations.at(-1), { family: "fx", verb: "list", params: {}, caller: "operation" });
    assert.equal((await manager.run(args("fx", '{"scope":"workspace"}').args)).status, 200);
    assert.deepEqual(invocations.at(-1), { family: "fx", verb: "list", params: {}, caller: "operation" },
        "a workspace-only family accepts redundant scope=workspace without forwarding an undeclared property");
    const refused = await manager.run(args("fx", "not json").args);
    assert.equal(refused.status, 400);
    assert.equal(refused.problem?.type, "https://problems.plurnk.xyz/functionality/arguments-not-json");
    const unknown = await manager.run(args("destroy", "{}").args);
    assert.equal(unknown.status, 400);
    assert.equal(unknown.problem?.type, "https://problems.plurnk.xyz/functionality/verb-unknown");
    assert.equal(invocations.length, 2, "refusals never reach the coordinator");

    const discoverManager = new FunctionalityManager({
        family: "mcp",
        workspaceId: 1,
        coordinator,
        discovery: { inputs: ["query"], emptyListsAll: true },
        inputSchemas: { ...inputSchemas, discover: { type: "object", properties: { query: { type: "string" } }, additionalProperties: false } },
    });
    assert.equal((await discoverManager.run(args("mcp", '{"name":"verification-service","discover":true}').args)).status, 200);
    assert.deepEqual(invocations.at(-1), { family: "mcp", verb: "discover", params: { query: "verification-service" }, caller: "operation" });
});

// {§functionality-coordinator} — the published manager closes over the coordinator; Core binds the invoking
// workspace and session per operation, and the binding is never retained.
test("{§functionality-model-projection} Core binds the invoking session at the operation; the published manager stays workspace-wide", async () => {
    invocations.length = 0;
    identities.length = 0;
    const manager = new FunctionalityManager({ family: "fx", workspaceId: 1, coordinator, inputSchemas });
    assert.equal((await manager.run(args("fx", "").args)).status, 200);
    assert.equal((await manager.forSession(7).run(args("fx", "").args)).status, 200);
    assert.equal((await manager.run(args("fx", "").args)).status, 200);
    assert.deepEqual(identities, [{ workspaceId: 1 }, { workspaceId: 1, sessionId: 7 }, { workspaceId: 1 }],
        "the bound instance names its session; the published instance never does");
    assert.deepEqual(manager.forSession(7).toolRegistry().tools.map(({ target }) => target), ["fx"], "binding changes the identity, not the teaching");
});

test("{§functionality-model-projection} members remove, enable, and disable accept non-empty path arrays in order", async () => {
    invocations.length = 0;
    const manager = new FunctionalityManager({
        family: "members",
        workspaceId: 1,
        coordinator,
        inputSchemas,
    });
    assert.equal(
        (await manager.run(args("members", '{"remove":true,"path":["a.md","b.md"]}').args)).status,
        200,
    );
    assert.equal(
        (await manager.run(args("members", '{"enabled":false,"path":["c.md","d.md"]}').args)).status,
        200,
    );
    assert.equal(
        (await manager.run(args("members", '{"enabled":true,"path":["c.md","d.md"]}').args)).status,
        200,
    );
    assert.deepEqual(invocations, [
        { family: "members", verb: "remove", params: { file: "a.md" }, caller: "operation" },
        { family: "members", verb: "remove", params: { file: "b.md" }, caller: "operation" },
        { family: "members", verb: "disable", params: { file: "c.md" }, caller: "operation" },
        { family: "members", verb: "disable", params: { file: "d.md" }, caller: "operation" },
        { family: "members", verb: "enable", params: { file: "c.md" }, caller: "operation" },
        { family: "members", verb: "enable", params: { file: "d.md" }, caller: "operation" },
    ]);
});

test("{§functionality-model-projection} single-alias inspection runs as read, supports RENO aliases, returns 200 or 404, and leaves members path-addressed", async () => {
    const listedInvocations: Array<{ verb: string; params: Record<string, unknown> }> = [];
    const scopedInputSchemas = {
        ...inputSchemas,
        list: {
            type: "object",
            additionalProperties: false,
            properties: { scope: { type: "string", enum: ["workspace", "session"] } },
        },
    };
    const inspectCoordinator = {
        invoke: async (family: string, verb: string, params: Record<string, unknown>) => {
            listedInvocations.push({ verb, params });
            return {
                status: 200,
                body: {
                    family,
                    definitions: [
                        { alias: "alpha", origin: "workspace", state: "active", definition: { kind: "ok" } },
                    ],
                },
            };
        },
    } as unknown as Functionality;
    const manager = new FunctionalityManager({
        family: "env",
        workspaceId: 1,
        coordinator: inspectCoordinator,
        inputSchemas: scopedInputSchemas,
    });
    for (const body of ['{"alias":"alpha"}', '{"name":"alpha"}', '{"key":"alpha"}', '{"server":"alpha"}', '{"id":"alpha"}', '{"alias":"alpha","scope":"session"}']) {
        assert.equal(manager.effectForInvocation("env", body), "read", `${body} is a read effect`);
    }
    const membersManager = new FunctionalityManager({ family: "members", workspaceId: 1, coordinator: inspectCoordinator, inputSchemas });
    assert.equal(membersManager.effectForInvocation("members", '{"path":"src/**"}'), "host", "members bare path remains a host add");

    const foundRun = args("env", '{"name":"alpha","scope":"session"}');
    assert.deepEqual(await manager.run(foundRun.args), { status: 200 });
    assert.deepEqual(foundRun.states, ["active", "closed"]);
    assert.deepEqual(JSON.parse(foundRun.written.join("")), {
        family: "env",
        alias: "alpha",
        definition: { alias: "alpha", origin: "workspace", state: "active", definition: { kind: "ok" } },
    });
    assert.deepEqual(listedInvocations.at(-1), { verb: "list", params: { scope: "session" } });

    const missingRun = args("env", '{"alias":"absent"}');
    const missingRes = await manager.run(missingRun.args);
    assert.equal(missingRes.status, 404);
    assert.equal(missingRes.problem?.type, "https://problems.plurnk.xyz/functionality/alias-not-found");
    assert.equal(missingRes.problem?.recovery, undefined);
    assert.deepEqual(missingRun.states, ["active", "errored"]);

    const emptyRun = args("env", '{"alias":"   "}');
    const emptyRes = await manager.run(emptyRun.args);
    assert.equal(emptyRes.status, 400);
    assert.equal(emptyRes.problem?.type, "https://problems.plurnk.xyz/functionality/alias-required");
    assert.deepEqual(emptyRun.states, ["active", "errored"]);
});

test("{§functionality-model-projection} {§schedule-delivery} schedule projection separates trigger from structured run, normalizes RENO triggers and single-object run, and annotates bare inspection with executed:false", async () => {
    const actionCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
    const verbCalls: Array<{ verb: string; params: Record<string, unknown> }> = [];
    const scheduleCoordinator = {
        invoke: async (family: string, verb: string, params: Record<string, unknown>) => {
            verbCalls.push({ verb, params });
            if (verb === "list") {
                return {
                    status: 200,
                    body: {
                        family,
                        definitions: [
                            { alias: "sync", origin: "workspace", state: "active", definition: { rule: "manual", run: [{ server: "sh", tool: "sh", arguments: { command: "echo ok" } }] } },
                        ],
                    },
                };
            }
            return { status: 201, body: { family, verb, params } };
        },
        invokeAction: async (name: string, params: Record<string, unknown>) => {
            actionCalls.push({ name, params });
            return { status: 200, body: { alias: params.alias, status: "open", results: [] } };
        },
    } as unknown as Functionality;
    const scheduleSchemas = {
        ...inputSchemas,
        add: {
            type: "object",
            additionalProperties: false,
            required: ["alias", "run"],
            properties: {
                alias: { type: "string" },
                rule: { type: "string" },
                run: { type: "array", minItems: 1, items: { type: "object" } },
            },
        },
    };
    const manager = new FunctionalityManager({
        family: "schedule",
        workspaceId: 1,
        coordinator: scheduleCoordinator,
        inputSchemas: scheduleSchemas,
    });
    const [tool] = manager.toolRegistry().tools;
    const props = (tool.invocation.inputSchema?.properties ?? {}) as Record<string, { type?: string; const?: unknown }>;
    assert.equal(props.alias?.type, "string");
    assert.equal(props.run?.type, "array", "run schema stays strictly an array without boolean polymorphism");
    assert.equal(props.trigger?.type, "boolean");
    assert.equal(props.trigger?.const, true);

    assert.equal(manager.effectForInvocation("schedule", '{"alias":"sync"}'), "read");
    for (const trig of ['{"alias":"sync","trigger":true}', '{"alias":"sync","run":true}', '{"alias":"sync","fire":true}', '{"alias":"sync","execute":true}', '{"alias":"sync","invoke":true}', '{"alias":"sync","status":"done"}']) {
        assert.equal(manager.effectForInvocation("schedule", trig), "host", `${trig} is a host effect`);
    }

    const inspect = args("schedule", '{"alias":"sync"}');
    assert.deepEqual(await manager.run(inspect.args), { status: 200 });
    assert.deepEqual(JSON.parse(inspect.written.join("")), {
        family: "schedule",
        alias: "sync",
        executed: false,
        definition: { alias: "sync", origin: "workspace", state: "active", definition: { rule: "manual", run: [{ server: "sh", tool: "sh", arguments: { command: "echo ok" } }] } },
    });

    for (const triggerBody of ['{"alias":"sync","trigger":true}', '{"alias":"sync","run":true}', '{"alias":"sync","fire":true}', '{"alias":"sync","execute":true}', '{"alias":"sync","invoke":true}']) {
        const res = args("schedule", triggerBody);
        assert.deepEqual(await manager.run(res.args), { status: 200 });
    }
    assert.equal(actionCalls.length, 5);
    assert.ok(actionCalls.every((c) => c.name === "workspace.schedule.run" && c.params.alias === "sync"));

    const singleObjectRun = args("schedule", '{"alias":"one-step","run":{"server":"sh","tool":"sh","arguments":{"command":"echo 1"}}}');
    assert.deepEqual(await manager.run(singleObjectRun.args), { status: 201 });
    assert.deepEqual(verbCalls.at(-1), {
        verb: "add",
        params: { alias: "one-step", run: [{ server: "sh", tool: "sh", arguments: { command: "echo 1" } }] },
    });
});

test("{§client-collection-browsing} {§functionality-model-projection} FunctionalityManager treats list filter/pagination keys as read-only list invocations", async () => {
    invocations.length = 0;
    const manager = new FunctionalityManager({
        family: "browse",
        workspaceId: 1,
        coordinator,
        inputSchemas,
    });
    assert.equal(manager.effectForInvocation("browse", '{"query":"git","limit":1}'), "read");
    const runFiltered = args("browse", '{"query":"git","state":"disabled","offset":0,"limit":1}');
    assert.deepEqual(await manager.run(runFiltered.args), { status: 200 });
    assert.deepEqual(invocations.at(-1), {
        family: "browse",
        verb: "list",
        params: { query: "git", state: "disabled", offset: 0, limit: 1 },
        caller: "operation",
    });
    const schemaWithReadOnlyAndList = {
        ...inputSchemas,
        add: {
            type: "object",
            required: ["alias", "source"],
            properties: {
                alias: { type: "string" },
                source: { type: "string" },
                commit: { type: "string", readOnly: true },
            },
        },
        list: {
            type: "object",
            properties: {
                query: { type: "string" },
                offset: { type: "integer" },
            },
        },
    };
    const ordered = new FunctionalityManager({
        family: "skills",
        workspaceId: 1,
        coordinator,
        inputSchemas: schemaWithReadOnlyAndList,
        discovery: { inputs: ["source"] },
    });
    const [orderedTool] = ordered.toolRegistry().tools;
    assert.deepEqual(
        Object.keys((orderedTool.invocation.inputSchema?.properties ?? {}) as Record<string, unknown>),
        ["alias", "source", "enabled", "remove", "discover", "query", "offset"],
        "readOnly fields are omitted and mutation/discovery keys precede list filters",
    );
});

test("{§functionality-model-projection} {§parse-recovery} FunctionalityManager normalizes writable origin scopes on non-list calls and inspects named aliases paired with list-query keys", async () => {
    const recorded: Array<{ family: string; verb: string; params: Record<string, unknown> }> = [];
    const envScopeProp = { type: "string", enum: ["session", "workspace"] };
    const scopedEnvSchemas = {
        ...inputSchemas,
        add: {
            type: "object",
            additionalProperties: false,
            required: ["alias", "value"],
            properties: {
                alias: { type: "string" },
                value: { type: "string" },
                scope: envScopeProp,
            },
        },
        remove: {
            type: "object",
            additionalProperties: false,
            required: ["alias"],
            properties: {
                alias: { type: "string" },
                scope: envScopeProp,
            },
        },
        list: {
            type: "object",
            additionalProperties: false,
            properties: {
                scope: envScopeProp,
                query: { type: "string" },
                state: { type: "string" },
                origin: { type: "string" },
            },
        },
    };
    const matrixCoordinator = {
        invoke: async (family: string, verb: string, params: Record<string, unknown>) => {
            recorded.push({ family, verb, params });
            if (verb === "list") {
                return {
                    status: 200,
                    body: {
                        family,
                        definitions: [
                            { alias: "verification-service", origin: "workspace", state: "active", definition: { kind: "ok" } },
                        ],
                    },
                };
            }
            return { status: verb === "add" ? 201 : 200, body: { family, verb, params } };
        },
    } as unknown as Functionality;

    const envManager = new FunctionalityManager({
        family: "env",
        workspaceId: 1,
        coordinator: matrixCoordinator,
        inputSchemas: scopedEnvSchemas,
    });
    const skillsManager = new FunctionalityManager({
        family: "skills",
        workspaceId: 1,
        coordinator: matrixCoordinator,
        inputSchemas,
    });

    // Multi-scope env promotes writable origin ("session" | "workspace") to scope on mutations, while pure list retains origin filter.
    assert.equal(envManager.effectForInvocation("env", '{"origin":"host"}'), "read");
    assert.deepEqual(await envManager.run(args("env", '{"origin":"host"}').args), { status: 200 });
    assert.deepEqual(recorded.at(-1), { family: "env", verb: "list", params: { origin: "host" } });

    assert.equal(envManager.effectForInvocation("env", '{"name":"CARGO_TARGET_DIR","value":"/tmp/shared","origin":"session"}'), "host");
    assert.deepEqual(
        await envManager.run(args("env", '{"name":"CARGO_TARGET_DIR","value":"/tmp/shared","origin":"session"}').args),
        { status: 201 },
    );
    assert.deepEqual(recorded.at(-1), {
        family: "env",
        verb: "add",
        params: { alias: "CARGO_TARGET_DIR", value: "/tmp/shared", scope: "session" },
    });

    assert.deepEqual(
        await envManager.run(args("env", '{"name":"CARGO_TARGET_DIR","remove":true,"origin":"workspace"}').args),
        { status: 200 },
    );
    assert.deepEqual(recorded.at(-1), {
        family: "env",
        verb: "remove",
        params: { alias: "CARGO_TARGET_DIR", scope: "workspace" },
    });

    // Unwritable origin ("host") or conflicting scope+origin stays intact so coordinator validation rejects it.
    await envManager.run(args("env", '{"name":"CARGO_TARGET_DIR","value":"/tmp/shared","origin":"host"}').args);
    assert.deepEqual(recorded.at(-1), {
        family: "env",
        verb: "add",
        params: { alias: "CARGO_TARGET_DIR", value: "/tmp/shared", origin: "host" },
    });
    await envManager.run(args("env", '{"name":"CARGO_TARGET_DIR","value":"/tmp/shared","scope":"workspace","origin":"session"}').args);
    assert.deepEqual(recorded.at(-1), {
        family: "env",
        verb: "add",
        params: { alias: "CARGO_TARGET_DIR", value: "/tmp/shared", scope: "workspace", origin: "session" },
    });

    // Workspace-only families strip redundant origin="workspace" on mutations while preserving origin on pure list.
    assert.deepEqual(await skillsManager.run(args("skills", '{"origin":"workspace"}').args), { status: 200 });
    assert.deepEqual(recorded.at(-1), { family: "skills", verb: "list", params: { origin: "workspace" } });

    assert.deepEqual(
        await skillsManager.run(args("skills", '{"name":"source-review","remove":true,"origin":"workspace"}').args),
        { status: 200 },
    );
    assert.deepEqual(recorded.at(-1), {
        family: "skills",
        verb: "remove",
        params: { alias: "source-review" },
    });

    assert.deepEqual(
        await skillsManager.run(args("skills", '{"name":"source-review","enabled":true,"origin":"workspace"}').args),
        { status: 200 },
    );
    assert.deepEqual(recorded.at(-1), {
        family: "skills",
        verb: "enable",
        params: { alias: "source-review" },
    });

    await skillsManager.run(args("skills", '{"name":"source-review","remove":true,"origin":"host"}').args);
    assert.deepEqual(recorded.at(-1), {
        family: "skills",
        verb: "remove",
        params: { alias: "source-review", origin: "host" },
    });

    // Named-family alias + list-query keys inspect the alias with read effect instead of misrouting to add (#1650).
    const mcpManager = new FunctionalityManager({
        family: "mcp",
        workspaceId: 1,
        coordinator: matrixCoordinator,
        inputSchemas,
    });
    for (const inspectBody of [
        '{"name":"verification-service","query":"state"}',
        '{"alias":"verification-service","state":"active"}',
        '{"alias":"verification-service","origin":"host"}',
    ]) {
        assert.equal(mcpManager.effectForInvocation("mcp", inspectBody), "read", `${inspectBody} is read`);
        const inspectRun = args("mcp", inspectBody);
        assert.deepEqual(await mcpManager.run(inspectRun.args), { status: 200 });
        assert.deepEqual(JSON.parse(inspectRun.written.join("")), {
            family: "mcp",
            alias: "verification-service",
            definition: { alias: "verification-service", origin: "workspace", state: "active", definition: { kind: "ok" } },
        });
    }
});

test("{§functionality-adapter} {§mcp-secrets} actionAddProperties and commitService admit client-only sidecar fields before preparation while excluding them from model schemas", async () => {
    let provider!: WorkspaceCapabilityProvider;
    let wsState: unknown = null;
    let svcState: unknown = null;
    const events: string[] = [];
    const registeredActions = new Map<string, ModuleActionRegistration>();
    const sidecarCoordinator = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (reg) => { registeredActions.set(reg.name, reg); },
        registerWorkspaceCapabilityProvider: (_owner, value) => { provider = value; },
        readWorkspaceModuleState: async () => wsState,
        replaceWorkspaceCapabilities: async (replacement, options) => {
            wsState = replacement.state;
            options?.publish?.();
        },
        readServiceModuleState: async () => svcState,
        replaceServiceModuleState: async (_owner, state) => { svcState = state; },
        activeWorkspaceIds: () => [1],
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_workspaceId, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_workspaceId, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });
    sidecarCoordinator.register({
        family: "mcp",
        namespaceOwner: "mcp",
        scopes: ["service", "workspace"],
        summary: "Fixture MCP",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            required: ["url"],
            properties: { url: { type: "string" } },
        },
        actionAddProperties: {
            secrets: { type: "object", minProperties: 1, additionalProperties: { type: "string" } },
        },
        available: async () => [],
        admit: async (input) => {
            const rec = input as { alias: string; url: string; secrets?: Record<string, string> };
            return rec.secrets === undefined
                ? { alias: rec.alias, definition: { url: rec.url } }
                : { alias: rec.alias, definition: { url: rec.url }, preparation: { secrets: rec.secrets } };
        },
        commitService: async (admissions) => {
            events.push(`commitService:${admissions.map((a) => a.alias).join(",")}`);
        },
        prepare: async ({ enabled, admissions }) => {
            events.push(`prepare:${[...enabled.keys()].join(",")}:adm=${admissions.length}`);
            return {
                documents: [],
                outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
                snapshot: {},
                publish: () => undefined,
                commit: async () => {},
                abort: async () => {},
            };
        },
        teardown: async () => {},
    });

    await provider.activate({ workspaceId: 1, retain: () => () => {} });
    events.length = 0;

    // Model-projected schema omits `secrets` and `caller === "operation"` rejects `secrets`.
    const modelAddProps = (sidecarCoordinator.familyEntries(1)[0]?.inputSchemas.add as { properties?: Record<string, unknown> })?.properties ?? {};
    assert.equal("secrets" in modelAddProps, false);
    await assert.rejects(
        () => sidecarCoordinator.invoke("mcp", "add", { alias: "gh", url: "https://mcp.example", secrets: { TOKEN: "x" } }, { workspaceId: 1 }, "operation"),
        (err: unknown) => err instanceof OperationFailureError && err.result.status === 400,
    );

    // Client `service.mcp.add` accepts `secrets` and runs `commitService` BEFORE refreshing warm workspace 1.
    assert.equal(registeredActions.has("service.mcp.add"), true);
    await sidecarCoordinator.invoke("mcp", "add", { alias: "svc-gh", url: "https://mcp.example", secrets: { TOKEN: "svc" } }, { scope: "service" }, "action");
    assert.deepEqual(events, ["commitService:svc-gh", "prepare:svc-gh:adm=0"]);

    // Client `workspace.mcp.add` accepts `secrets` and passes `admissions` into `prepare`.
    events.length = 0;
    await sidecarCoordinator.invoke("mcp", "add", { alias: "ws-gh", url: "https://mcp.example", secrets: { TOKEN: "ws" } }, { workspaceId: 1, scope: "workspace" }, "action");
    assert.deepEqual(events, ["prepare:svc-gh,ws-gh:adm=1"]);
});

test("{§functionality-model-projection} {§reno} {§parse-recovery} FunctionalityManager unwraps echoed definition wrappers, strips vacuous discover:false, folds target-paired discover:true, and refuses bare discover:true on non-emptyListsAll families", async () => {
    const wsStates = new Map<string, unknown>();
    const providers: WorkspaceCapabilityProvider[] = [];
    const realCoordinator = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: () => {},
        registerWorkspaceCapabilityProvider: (_owner, p) => { providers.push(p); },
        readWorkspaceModuleState: async (_ws, owner) => wsStates.get(owner) ?? null,
        replaceWorkspaceCapabilities: async (replacement, options) => {
            wsStates.set(replacement.namespaceOwner, replacement.state);
            options?.publish?.();
        },
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_workspaceId, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_workspaceId, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });
    const baseAdapter = (name: string, overrides: Partial<HostFunctionalityAdapter>): HostFunctionalityAdapter => ({
        family: name,
        namespaceOwner: name,
        summary: "Fixture capability",
        definitionSchema: { type: "object" },
        available: async () => [],
        admit: async () => ({ alias: "fixture", definition: {} }),
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
            snapshot: {},
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
        ...overrides,
    });
    realCoordinator.register(baseAdapter("skills", {
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            required: ["source"],
            properties: { source: { type: "string", minLength: 1 } },
        },
        discovery: { inputs: ["source"] },
        discover: async () => [],
        admit: async (input) => {
            const rec = input as { alias: string; source: string };
            return { alias: rec.alias, definition: { source: rec.source } };
        },
    }));
    realCoordinator.register(baseAdapter("members", {
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            required: ["files"],
            properties: { files: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } },
        },
        discovery: { inputs: ["rule"] },
        discover: async () => [],
    }));
    for (const p of providers) {
        await p.activate({ workspaceId: 1, retain: () => () => {} });
    }
    const manager = new FunctionalityManager({
        coordinator: realCoordinator,
        workspaceId: 1,
        entries: () => realCoordinator.familyEntries(1),
    });

    // 1. Bare discover:true on `members` (`emptyListsAll !== true`) returns 400 naming field='discover' and pointing to `{}`,
    //    while `skills` normalizes targetless `discover: true` and `discover: {}` to `list` (200), vacuous discover:false normalizes to list (200),
    //    and target-paired discover:true / alias+discover folds cleanly (200).
    for (const payload of [{ discover: true }, { discover: {} }, { discover: false }] as const) {
        const listed = args("skills", JSON.stringify(payload), "plurnk");
        assert.equal((await manager.run(listed.args)).status, 200);
    }
    const foldedSkills = args("skills", JSON.stringify({ alias: "https://example.com/acme/skills.git", discover: true }), "plurnk");
    assert.equal((await manager.run(foldedSkills.args)).status, 200);
    const redundantSkillsAlias = args("skills", JSON.stringify({ name: "acme", discover: "https://example.com/acme/skills.git" }), "plurnk");
    assert.equal((await manager.run(redundantSkillsAlias.args)).status, 200);

    for (const [fam, inputName, sample] of [
        ["members", "rule", "docs/**"],
    ] as const) {
        const { args: runArgs, written, states } = args(fam, JSON.stringify({ discover: true }), "plurnk");
        const refused = await manager.run(runArgs);
        assert.equal(refused.status, 400);
        assert.equal(refused.problem?.type, "https://problems.plurnk.xyz/functionality/arguments-invalid");
        assert.equal(refused.problem?.field, "discover");
        assert.equal(
            refused.problem?.detail,
            `The ${fam} 'discover' field requires a ${inputName} string or object (received true); pass {} to list configured ${fam}.`,
        );
        assert.equal(
            refused.problem?.recovery,
            `mcp({ server: "plurnk", tool: ${JSON.stringify(fam)}, aside: "...", arguments: ${JSON.stringify({ discover: sample })} })`,
        );
        assert.deepEqual(states, ["active", "errored"]);
        assert.deepEqual(JSON.parse(written.join("")), refused);

        const vacuous = args(fam, JSON.stringify({ discover: false }), "plurnk");
        assert.equal((await manager.run(vacuous.args)).status, 200);

        const folded = args(fam, JSON.stringify({ path: sample, discover: true }), "plurnk");
        assert.equal((await manager.run(folded.args)).status, 200);
    }

    // 2. Selector-only or invalid-selector `enabled: boolean` routes to `enable`/`disable` (never `add`).
    for (const [payload, expectedEnabled] of [
        [{ query: "source-review", enabled: true }, true],
        [{ query: "source-review", enabled: false }, false],
        [{ enabled: true }, true],
    ] as const) {
        const { args: runArgs } = args("skills", JSON.stringify(payload), "plurnk");
        const refused = await manager.run(runArgs);
        assert.equal(refused.status, 400);
        assert.equal(
            refused.problem?.detail,
            `skills ${expectedEnabled ? "enable" : "disable"} arguments do not match their schema.`,
        );
        assert.equal(
            refused.problem?.recovery,
            `mcp({ server: "plurnk", tool: "skills", aside: "...", arguments: ${JSON.stringify({ alias: "<alias>", enabled: expectedEnabled })} })`,
        );
    }

    // 3. Echoed `{ alias, definition: { source }, enabled: true }` unwraps `definition` into a flat upsert.
    const { args: addArgs, states: addStates } = args(
        "skills",
        JSON.stringify({ alias: "source-review", definition: { source: "/srv/skills/source-review" }, enabled: true }),
        "plurnk",
    );
    const added = await manager.run(addArgs);
    assert.equal(added.status, 201);
    assert.deepEqual(addStates, ["active", "closed"]);

    const { args: replaceArgs, states: replaceStates } = args(
        "skills",
        JSON.stringify({ alias: "source-review", definition: { path: "/srv/skills/source-review-v2" }, enabled: true }),
        "plurnk",
    );
    const replaced = await manager.run(replaceArgs);
    assert.equal(replaced.status, 200);
    assert.deepEqual(replaceStates, ["active", "closed"]);
});

test("{§functionality-inspection} {§functionality-coordinator} {§session-capability-scope} coldOutcomes projects cold workspace state, resolveSessionAuthority forwards scheduleAccess across operations and actions, and refresh(ifChanged) retries unavailable outcomes silently until recovery", async () => {
    const wsStates = new Map<string, unknown>();
    const registeredActions = new Map<string, ModuleActionRegistration>();
    const invokedActions: Array<{ name: string; params: Record<string, unknown>; context: ModuleActionContext }> = [];
    const providers = new Map<string, WorkspaceCapabilityProvider>();
    const changedEvents: string[] = [];
    const authorities = new Map<number, { sessionName: string; isAdmin: boolean; scheduleAccess: "none" | "read" | "write" }>([
        [10, { sessionName: "reader", isAdmin: false, scheduleAccess: "read" }],
        [11, { sessionName: "writer", isAdmin: false, scheduleAccess: "write" }],
        [12, { sessionName: "hermetic", isAdmin: false, scheduleAccess: "none" }],
    ]);

    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (reg) => {
            registeredActions.set(reg.name, reg);
        },
        invokeModuleAction: async (name, params, context) => {
            invokedActions.push({ name, params, context });
            return { status: 200, alias: params.alias };
        },
        resolveSessionAuthority: async (_wsId, sessionId) => authorities.get(sessionId) ?? null,
        registerWorkspaceCapabilityProvider: (owner, provider) => {
            providers.set(owner, provider);
        },
        readWorkspaceModuleState: async (wsId, owner) => wsStates.get(`${wsId}:${owner}`) ?? null,
        replaceWorkspaceCapabilities: async (replacement, options) => {
            wsStates.set(`${replacement.workspaceId}:${replacement.namespaceOwner}`, replacement.state);
            options?.publish?.();
        },
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_workspaceId, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_workspaceId, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
        functionalityChanged: (wsId, _sessId, family) => {
            changedEvents.push(`${wsId}:${family}`);
        },
    });

    let coldCalls = 0;
    const seenIdentities: FunctionalityIdentity[] = [];
    coord.register({
        family: "schedule",
        namespaceOwner: "schedule-owner",
        summary: "Workspace schedule",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            properties: { prompt: { type: "string" } },
        },
        available: async () => [
            { alias: "morning", definition: { prompt: "Wake up" }, enabled: true },
            { alias: "paused", definition: { prompt: "Paused" }, enabled: false },
        ],
        canViewDefinition: (_alias, _def, identity) => {
            seenIdentities.push(identity);
            return true;
        },
        coldOutcomes: async (enabled, identity) => {
            coldCalls += 1;
            seenIdentities.push(identity);
            return new Map(
                [...enabled.keys()].map((alias) => [
                    alias,
                    { state: "active" as const, detail: { coldProjected: true, status: "open" } },
                ]),
            );
        },
        admit: async (input, identity) => {
            seenIdentities.push(identity);
            const rec = input as { alias: string; prompt?: string };
            return { alias: rec.alias, definition: { prompt: rec.prompt ?? "ok" } };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map(
                [...enabled.keys()].map((alias) => [
                    alias,
                    { state: "active" as const, detail: { coldProjected: false, status: "open" } },
                ]),
            ),
            snapshot: {},
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
    });

    let mcpUp = false;
    let mcpPrepares = 0;
    let skillsPrepares = 0;
    coord.register({
        family: "skills",
        namespaceOwner: "skills-owner",
        summary: "Workspace skills",
        definitionSchema: { type: "object" },
        available: async () => [{ alias: "scouts", definition: {}, enabled: true }],
        admit: async () => ({ alias: "scouts", definition: {} }),
        prepare: async () => {
            skillsPrepares += 1;
            return {
                documents: [],
                outcomes: new Map([
                    [
                        "scouts",
                        mcpUp
                            ? { state: "active" as const, detail: { description: "Recovered skill" } }
                            : {
                                  state: "unavailable" as const,
                                  problem: {
                                      type: "https://problems.plurnk.xyz/skills/functionality/source-missing",
                                      title: "Source missing",
                                      status: 404,
                                      detail: "MCP server offline.",
                                  },
                              },
                    ],
                ]),
                snapshot: {},
                publish: () => undefined,
                commit: async () => {},
                abort: async () => {},
            };
        },
        teardown: async () => {},
        refreshIfChanged: async (id) => coord.refresh("skills", id, { gate: "none", ifChanged: true }),
    });
    coord.register({
        family: "mcp",
        namespaceOwner: "mcp-owner",
        summary: "Workspace MCP",
        definitionSchema: { type: "object" },
        available: async () => [{ alias: "academy", definition: {}, enabled: true }],
        admit: async () => ({ alias: "academy", definition: {} }),
        prepare: async () => {
            mcpPrepares += 1;
            return {
                documents: [],
                outcomes: new Map([
                    [
                        "academy",
                        mcpUp
                            ? { state: "active" as const }
                            : {
                                  state: "unavailable" as const,
                                  problem: {
                                      type: "https://problems.plurnk.xyz/mcp/server-unavailable",
                                      title: "Server unavailable",
                                      status: 502,
                                      detail: "ECONNREFUSED",
                                  },
                              },
                    ],
                ]),
                snapshot: {},
                publish: () => undefined,
                commit: async () => {},
                abort: async () => {},
            };
        },
        teardown: async () => {},
        refreshIfChanged: async (id) => coord.refresh("mcp", id, { gate: "none", ifChanged: true }),
    });

    // 1. B4: Cold workspace `list` calls `coldOutcomes` once for enabled definitions, while families without `coldOutcomes` return `dormant`
    const coldScheduleList = (await registeredActions.get("workspace.schedule.list")!.handler(
        {},
        { scope: "workspace", workspaceId: 1, scheduleAccess: "read", isAdmin: false, sessionName: "reader" },
    )) as { definitions: Array<{ alias: string; state: string; detail?: Record<string, unknown> }> };
    assert.equal(coldCalls, 1);
    assert.deepEqual(coldScheduleList.definitions.map((d) => ({ alias: d.alias, state: d.state, detail: d.detail })), [
        { alias: "morning", state: "dormant", detail: { coldProjected: true, status: "open" } },
        { alias: "paused", state: "disabled", detail: undefined },
    ]);
    assert.equal(seenIdentities.at(-1)?.scheduleAccess, "read");
    assert.equal(seenIdentities.at(-1)?.sessionName, "reader");

    const coldMcpList = (await registeredActions.get("workspace.mcp.list")!.handler(
        {},
        { scope: "workspace", workspaceId: 1 },
    )) as { definitions: Array<{ alias: string; state: string }> };
    assert.deepEqual(coldMcpList.definitions.map((d) => ({ alias: d.alias, state: d.state })), [
        { alias: "academy", state: "dormant" },
    ]);

    // Activate workspace: resident outcomes supersede coldOutcomes without invoking coldOutcomes again
    for (const provider of providers.values()) {
        await provider.activate({ workspaceId: 1, retain: () => () => {} });
    }
    const warmScheduleList = (await registeredActions.get("workspace.schedule.list")!.handler(
        {},
        { scope: "workspace", workspaceId: 1 },
    )) as { definitions: Array<{ alias: string; state: string; detail?: Record<string, unknown> }> };
    assert.equal(coldCalls, 1, "resident workspace uses prepared outcomes without calling coldOutcomes");
    assert.equal(warmScheduleList.definitions[0]?.state, "active");
    assert.deepEqual(warmScheduleList.definitions[0]?.detail, { coldProjected: false, status: "open" });

    // 2. A2: Model operations via FunctionalityManager forward resolved sessionName, isAdmin, and scheduleAccess on both invoke and invokeAction
    const readerManager = new FunctionalityManager({
        coordinator: coord,
        workspaceId: 1,
        sessionId: 10,
        entries: () => coord.familyEntries(1),
    });
    seenIdentities.length = 0;
    assert.equal((await readerManager.run(args("schedule", "{}", "plurnk").args)).status, 200);
    assert.equal(seenIdentities.at(-1)?.sessionName, "reader");
    assert.equal(seenIdentities.at(-1)?.isAdmin, false);
    assert.equal(seenIdentities.at(-1)?.scheduleAccess, "read");

    const writerManager = new FunctionalityManager({
        coordinator: coord,
        workspaceId: 1,
        sessionId: 11,
        entries: () => coord.familyEntries(1),
    });
    assert.equal(
        (await writerManager.run(args("schedule", JSON.stringify({ alias: "morning", status: "done" }), "plurnk").args))
            .status,
        200,
    );
    assert.equal(invokedActions.at(-1)?.name, "workspace.schedule.status");
    const lastCtx = invokedActions.at(-1)?.context;
    assert.equal(lastCtx?.scope, "workspace");
    if (lastCtx?.scope === "workspace") {
        assert.equal(lastCtx.sessionName, "writer");
    }
    assert.equal(lastCtx?.isAdmin, false);
    assert.equal(lastCtx?.scheduleAccess, "write");

    // 3. B9.2: refreshChanged re-probes unavailable MCP & skills (ordering mcp before skills), stays silent when still unavailable, and recovers both on the same cycle once mcpUp=true
    changedEvents.length = 0;
    const preparesBeforeStillDown = { mcp: mcpPrepares, skills: skillsPrepares };
    await coord.refreshChanged({ workspaceId: 1 });
    assert.equal(mcpPrepares, preparesBeforeStillDown.mcp + 1, "unavailable mcp re-probed on ifChanged");
    assert.equal(skillsPrepares, preparesBeforeStillDown.skills + 1, "unavailable skills re-probed on ifChanged");
    assert.deepEqual(changedEvents, [], "unchanged unavailable ifChanged probe emits zero xyz.plurnk.functionality.changed events");

    mcpUp = true;
    await coord.refreshChanged({ workspaceId: 1 });
    assert.deepEqual(changedEvents, ["1:mcp", "1:skills"]);
    const recoveredMcp = (await registeredActions.get("workspace.mcp.list")!.handler(
        {},
        { scope: "workspace", workspaceId: 1 },
    )) as { definitions: Array<{ alias: string; state: string }> };
    const recoveredSkills = (await registeredActions.get("workspace.skills.list")!.handler(
        {},
        { scope: "workspace", workspaceId: 1 },
    )) as { definitions: Array<{ alias: string; state: string }> };
    assert.equal(recoveredMcp.definitions[0]?.state, "active");
    assert.equal(recoveredSkills.definitions[0]?.state, "active");
});

test("{§module-workspace-residency} {§functionality-adapter} workspaceGate='none' bypasses turn exclusivity across mutations and refreshes while enforcing zero runtimes and documents", async () => {
    const makeAdapter = (name: string, overrides: Partial<HostFunctionalityAdapter> = {}): HostFunctionalityAdapter => ({
        family: name,
        namespaceOwner: name,
        summary: "Fixture capability",
        definitionSchema: { type: "object" },
        available: async () => [],
        admit: async () => ({ alias: "fixture", definition: {} }),
        prepare: async () => ({ documents: [], outcomes: new Map(), snapshot: {}, publish: () => undefined, commit: async () => {}, abort: async () => {} }),
        teardown: async () => {},
        ...overrides,
    });
    const invalidCoord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: () => {},
        registerWorkspaceCapabilityProvider: () => {},
        readWorkspaceModuleState: async () => null,
        replaceWorkspaceCapabilities: async () => {},
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_ws, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_ws, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });
    assert.throws(
        () => invalidCoord.register(makeAdapter("badgate", { workspaceGate: "bogus" as never })),
        /declares invalid workspaceGate/u,
    );

    // Mechanical enforcement: a `workspaceGate: "none"` family cannot publish runtimes or documents.
    for (const violation of ["runtime", "document"] as const) {
        let aborted = 0;
        let badProvider!: WorkspaceCapabilityProvider;
        const guardCoord = new Functionality({
            signal: new AbortController().signal,
            registerModuleAction: () => {},
            registerWorkspaceCapabilityProvider: (_owner, p) => { badProvider = p; },
            readWorkspaceModuleState: async () => null,
            replaceWorkspaceCapabilities: async (_rep, opts) => { opts?.publish?.(); },
            readSessionModuleState: async () => null,
            replaceSessionModuleState: async () => {},
            withWorkspaceGate: (_ws, _owner, _mode, run) => run(),
            atWorkspaceBoundary: (_ws, run) => run(),
            retainWorkspace: () => () => {},
            preparationChanged: () => {},
        });
        guardCoord.register(makeAdapter(`bad${violation}`, {
            workspaceGate: "none",
            prepare: async () => ({
                ...(violation === "runtime"
                    ? {
                          runtimes: [{
                              namespaceOwner: `bad${violation}`,
                              decl: {
                                  name: "badrt",
                                  glyph: "x",
                                  summary: "bad",
                                  invocation: { body: { role: "input", required: false }, example: { body: "x" } },
                              },
                              executor: {} as never,
                              availability: { available: true },
                          }],
                      }
                    : {}),
                documents: violation === "document" ? [{ pathname: "bad.md", content: "# bad" }] : [],
                outcomes: new Map(),
                snapshot: null,
                publish: () => undefined,
                commit: async () => {},
                abort: async () => { aborted += 1; },
            }),
        }));
        await assert.rejects(
            async () => badProvider.activate({ workspaceId: 1, retain: () => () => {} }),
            /declares workspaceGate: "none", yet its preparation published runtimes or documents/u,
        );
        assert.equal(aborted, 1, `candidate cleanup runs when ${violation} invariant trips`);
    }

    // Matrix under an actively held `#workspaceGate` turn lease (`gate.acquireTurn(1, 1)`):
    const gate = new WorkspaceGate(async () => false);
    const providers = new Map<string, WorkspaceCapabilityProvider>();
    const actions = new Map<string, ModuleActionRegistration>();
    const wsStates = new Map<string, unknown>();
    const serviceStates = new Map<string, unknown>();
    const gateModes: Array<{ owner: string; mode: WorkspaceCapabilityGate }> = [];
    let boundaryCalls = 0;

    const exclusively = async <T>(owner: string, mode: WorkspaceCapabilityGate, run: () => Promise<T>): Promise<T> => {
        gateModes.push({ owner, mode });
        const hold = mode === "none" ? undefined
            : mode === "wait" ? gate.requestExclusive(1) : gate.tryExclusive(1);
        if (hold === null) {
            throw failure(owner, "workspace-busy", 409, "Workspace 1 is running an operation or another capability change.", { retryable: true });
        }
        try {
            await hold?.acquired;
            return await run();
        } finally {
            hold?.release();
        }
    };

    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (reg) => { actions.set(reg.name, reg); },
        registerWorkspaceCapabilityProvider: (owner, p) => { providers.set(owner, p); },
        readWorkspaceModuleState: async (_ws, owner) => wsStates.get(owner) ?? null,
        replaceWorkspaceCapabilities: async (rep, opts) => exclusively(rep.namespaceOwner, opts?.gate ?? "try", async () => {
            wsStates.set(rep.namespaceOwner, rep.state);
            opts?.publish?.();
        }),
        readServiceModuleState: async (owner) => serviceStates.get(owner) ?? null,
        replaceServiceModuleState: async (owner, state) => { serviceStates.set(owner, state); },
        activeWorkspaceIds: () => [1],
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_ws, owner, mode, run) => exclusively(owner, mode, run),
        atWorkspaceBoundary: async (_ws, run) => {
            boundaryCalls += 1;
            return gate.atBoundary(1, run);
        },
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });

    const commitOrder: string[] = [];
    const scheduleHandle = coord.register({
        family: "schedule",
        namespaceOwner: "schedule-owner",
        scopes: ["service", "workspace"],
        workspaceGate: "none",
        summary: "Snapshot-independent schedules",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            required: ["title"],
            properties: { title: { type: "string" } },
        },
        available: async () => [],
        admit: async (input) => {
            const { alias, title } = input as { alias: string; title: string };
            return { alias, definition: { title } };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
            snapshot: [...enabled.keys()],
            publish: () => undefined,
            commit: async () => {
                await delay(10);
                commitOrder.push([...enabled.keys()].join(","));
            },
            abort: async () => {},
        }),
        teardown: async () => {},
    });

    coord.register({
        family: "mcp",
        namespaceOwner: "mcp-owner",
        summary: "Snapshot-bearing MCP",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            required: ["url"],
            properties: { url: { type: "string" } },
        },
        available: async () => [],
        admit: async (input) => {
            const { alias, url } = input as { alias: string; url: string };
            return { alias, definition: { url } };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
            snapshot: null,
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
    });

    for (const p of providers.values()) {
        await p.activate({ workspaceId: 1, retain: () => () => {} });
    }
    commitOrder.length = 0;
    gateModes.length = 0;

    // Hold a shared turn lease on Workspace 1 (simulating an in-flight MCP tool call / model turn).
    const releaseTurn = await gate.acquireTurn(1, 1);
    try {
        // 1. Default `"exclusive"` family (`mcp`) still rejects explicit client mutations with 409 workspace-busy.
        await assert.rejects(
            async () => actions.get("workspace.mcp.add")!.handler({ alias: "srv", url: "https://example.test/mcp" }, { scope: "workspace", workspaceId: 1 }),
            (err: unknown) => err instanceof OperationFailureError && err.result.status === 409,
        );

        // 2. Concurrent client mutations (`add`, `replace`, `disable`, `enable`, `remove`) on `workspaceGate: "none"` succeed and serialize FIFO on `1:schedule`.
        const [firstAdd, secondAdd] = await Promise.all([
            actions.get("workspace.schedule.add")!.handler({ alias: "alpha", title: "First" }, { scope: "workspace", workspaceId: 1 }) as Promise<{ status: number }>,
            actions.get("workspace.schedule.add")!.handler({ alias: "beta", title: "Second" }, { scope: "workspace", workspaceId: 1 }) as Promise<{ status: number }>,
        ]);
        assert.equal(firstAdd.status, 201);
        assert.equal(secondAdd.status, 201);
        assert.deepEqual(commitOrder, ["alpha", "alpha,beta"], "concurrent mutations serialize atomically on 1:schedule");

        const replaced = await actions.get("workspace.schedule.replace")!.handler(
            { alias: "alpha", title: "Updated" },
            { scope: "workspace", workspaceId: 1 },
        ) as { status: number };
        assert.equal(replaced.status, 200);

        const disabled = await actions.get("workspace.schedule.disable")!.handler(
            { alias: "alpha" },
            { scope: "workspace", workspaceId: 1 },
        ) as { status: number };
        assert.equal(disabled.status, 200);

        const enabled = await actions.get("workspace.schedule.enable")!.handler(
            { alias: "alpha" },
            { scope: "workspace", workspaceId: 1 },
        ) as { status: number };
        assert.equal(enabled.status, 200);

        const removed = await actions.get("workspace.schedule.remove")!.handler(
            { alias: "alpha" },
            { scope: "workspace", workspaceId: 1 },
        ) as { status: number };
        assert.equal(removed.status, 200);

        // 3. Model operation (`caller === "operation"`) from a sibling session settles immediately without `atWorkspaceBoundary` or waiting behind session 1.
        const opOutcome = await coord.invoke(
            "schedule",
            "add",
            { alias: "gamma", title: "From sibling turn" },
            { workspaceId: 1, sessionId: 2, scope: "workspace" },
            "operation",
        );
        assert.equal(opOutcome.status, 201);
        assert.equal(boundaryCalls, 0, "workspaceGate='none' operations never yield or contend at workspace boundary");

        // 4. Unqualified `handle.refresh` and `service.schedule.add` refresh Workspace 1 with `gate: "none"` while busy.
        await scheduleHandle.refresh({ workspaceId: 1 });
        await actions.get("service.schedule.add")!.handler(
            { alias: "svc-task", title: "Service Baseline" },
            { scope: "daemon" },
        );
        const scheduleGates = gateModes.filter((g) => g.owner === "schedule-owner").map((g) => g.mode);
        assert.ok(scheduleGates.length > 0 && scheduleGates.every((m) => m === "none"), "every schedule gate interaction uses mode 'none'");

        const listed = await actions.get("workspace.schedule.list")!.handler(
            {},
            { scope: "workspace", workspaceId: 1 },
        ) as { definitions: Array<{ alias: string; state: string }> };
        assert.deepEqual(
            listed.definitions.map((d) => ({ alias: d.alias, state: d.state })),
            [
                { alias: "beta", state: "active" },
                { alias: "gamma", state: "active" },
                { alias: "svc-task", state: "active" },
            ],
        );
    } finally {
        releaseTurn();
    }
});

test("{§functionality-coordinator} monotonic disable matrix across all 6 (scope, principal) ranks, all 5 mutation verbs, retroactive #overlay clamping, and fail-closed legacy rows (#1798)", async () => {
    type RankSpec = {
        readonly rank: number;
        readonly label: string;
        readonly expectedDisabledByFor: (targetScope: "service" | "workspace" | "session") => string;
    };

    const RANKS: readonly RankSpec[] = [
        { rank: 1, label: "host", expectedDisabledByFor: () => "host" },
        { rank: 2, label: "service (client)", expectedDisabledByFor: (s) => (s === "service" ? "client" : "service") },
        { rank: 3, label: "workspace (client)", expectedDisabledByFor: (s) => (s === "session" ? "workspace" : "client") },
        { rank: 4, label: "workspace (model)", expectedDisabledByFor: (s) => (s === "session" ? "workspace" : "model") },
        { rank: 5, label: "session (client)", expectedDisabledByFor: () => "client" },
        { rank: 6, label: "session (model)", expectedDisabledByFor: () => "model" },
    ];

    const ATTEMPTERS: ReadonlyArray<{
        readonly rank: number;
        readonly scope: "service" | "workspace" | "session";
        readonly caller: "action" | "operation";
        readonly writer?: "client" | "model";
    }> = [
        { rank: 2, scope: "service", caller: "action" },
        { rank: 3, scope: "workspace", caller: "action" },
        { rank: 3, scope: "workspace", caller: "operation", writer: "client" },
        { rank: 4, scope: "workspace", caller: "operation", writer: "model" },
        { rank: 5, scope: "session", caller: "action" },
        { rank: 5, scope: "session", caller: "operation", writer: "client" },
        { rank: 6, scope: "session", caller: "operation", writer: "model" },
    ];

    let hostEnabled = true;
    let serviceState: unknown = null;
    let workspaceState: unknown = null;
    let sessionState: unknown = null;
    let admitCalls = 0;
    let provider!: WorkspaceCapabilityProvider;

    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: () => {},
        registerWorkspaceCapabilityProvider: (_owner, p) => { provider = p; },
        readServiceModuleState: async () => serviceState,
        replaceServiceModuleState: async (_owner, next) => { serviceState = structuredClone(next); },
        activeWorkspaceIds: () => [1],
        readWorkspaceModuleState: async () => workspaceState,
        replaceWorkspaceCapabilities: async (rep, opts) => {
            workspaceState = structuredClone(rep.state);
            opts?.publish?.();
        },
        readSessionModuleState: async () => sessionState,
        replaceSessionModuleState: async (_sessionId, _owner, next) => { sessionState = structuredClone(next); },
        withWorkspaceGate: (_ws, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_ws, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });

    const handle = coord.register({
        family: "envx",
        namespaceOwner: "envx-owner",
        scopes: ["service", "workspace", "session"],
        workspaceGate: "none",
        summary: "4-tier monotonic disable fixture",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            required: ["value"],
            properties: { value: { type: "string" } },
        },
        discovery: { inputs: ["query"] },
        discover: async (q) => [{ alias: "target", definition: { value: q.query ?? "found" }, provenance: { kind: "fixture", source: "probe" } }],
        available: async () => [{ alias: "target", definition: { value: "from-host" }, enabled: hostEnabled }],
        admit: async (input) => {
            admitCalls += 1;
            const { alias, value } = input as { alias: string; value: string };
            return { alias, definition: { value } };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map([...enabled.keys()].map((a) => [a, { state: "active" as const }])),
            snapshot: null,
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
    });

    await provider.activate({ workspaceId: 1, retain: () => () => {} });

    const identityFor = (scope: "service" | "workspace" | "session", writer?: "client" | "model"): FunctionalityIdentity =>
        scope === "service"
            ? { scope: "service", ...(writer === undefined ? {} : { writer }) }
            : scope === "workspace"
                ? { workspaceId: 1, scope: "workspace", ...(writer === undefined ? {} : { writer }) }
                : { workspaceId: 1, sessionId: 10, scope: "session", ...(writer === undefined ? {} : { writer }) };

    const reloadWorkspace = async (): Promise<void> => {
        await provider.deactivate({ workspaceId: 1 });
        await provider.activate({ workspaceId: 1, retain: () => () => {} });
    };

    const seedDisabler = async (disablerRank: number, localOwnedAtDisabler: boolean): Promise<void> => {
        hostEnabled = true;
        serviceState = null;
        workspaceState = null;
        sessionState = null;
        await reloadWorkspace();
        if (disablerRank === 1) {
            hostEnabled = false;
            await handle.refresh({ workspaceId: 1 });
            return;
        }
        const scope = disablerRank === 2 ? "service" : disablerRank <= 4 ? "workspace" : "session";
        const isModel = disablerRank === 4 || disablerRank === 6;
        const id = identityFor(scope, isModel ? "model" : "client");
        const caller = isModel ? "operation" : "action";
        if (localOwnedAtDisabler) {
            await handle.invoke("replace", { alias: "target", value: `owned-${scope}` }, id, caller);
        }
        await handle.invoke("disable", { alias: "target" }, id, caller);
    };

    // 1. Exhaustive 6 disabling ranks x 7 attempters x 5 mutation verbs (+ read verbs list/discover).
    for (const disabler of RANKS) {
        for (const attempter of ATTEMPTERS) {
            if (disabler.rank > 2 && attempter.scope === "service") continue;
            if (disabler.rank > 4 && attempter.scope === "workspace") continue;

            for (const verb of ["enable", "add", "replace", "disable", "remove"] as const) {
                const localOwned = disabler.rank >= 2 && verb === "remove";
                await seedDisabler(disabler.rank, localOwned);
                const id = identityFor(attempter.scope, attempter.writer);
                const params = verb === "add" || verb === "replace"
                    ? { alias: "target", value: "attempt" }
                    : { alias: "target" };

                // Read verbs (list, discover) always remain 200 and project state: "disabled" with exact disabledBy.
                const listed = (await handle.invoke("list", {}, id, attempter.caller)).body as {
                    definitions: Array<{ alias: string; state: string; disabledBy?: string }>;
                };
                const entry = listed.definitions.find((d) => d.alias === "target");
                assert.equal(entry?.state, "disabled");
                assert.equal(entry?.disabledBy, disabler.expectedDisabledByFor(attempter.scope));
                const disc = await handle.invoke("discover", { query: "probe" }, id, attempter.caller);
                assert.equal(disc.status, 200);

                admitCalls = 0;
                if (disabler.rank < attempter.rank) {
                    await assert.rejects(
                        () => handle.invoke(verb, params, id, attempter.caller),
                        (err: unknown) => {
                            assert.ok(err instanceof OperationFailureError, `expected 403 for d=${disabler.label} a=${attempter.rank} verb=${verb}`);
                            assert.equal(err.result.status, 403);
                            assert.equal(err.result.problem.type, "https://problems.plurnk.xyz/functionality/alias-disabled");
                            assert.equal(err.result.problem.alias, "target");
                            assert.equal(err.result.problem.disabledBy, disabler.expectedDisabledByFor(attempter.scope));
                            return true;
                        },
                    );
                    if (verb === "add" || verb === "replace") {
                        assert.equal(admitCalls, 0, "pre-admit guard short-circuits locked alias before adapter.admit");
                    }
                } else if (verb === "remove" && !localOwned) {
                    // Equal/higher authority removing a non-local inherited record hits the ownership 409, not 403 alias-disabled.
                    await assert.rejects(
                        () => handle.invoke(verb, params, id, attempter.caller),
                        (err: unknown) => err instanceof OperationFailureError && err.result.status === 409,
                    );
                } else {
                    const res = await handle.invoke(verb, params, id, attempter.caller);
                    assert.ok(res.status === 200 || res.status === 201);
                }
            }
        }
    }

    // 2. Retroactive #overlay clamping: inner tiers with persisted { enabled: true } or local overrides clamp immediately when an outer tier disables.
    hostEnabled = true;
    serviceState = null;
    workspaceState = null;
    sessionState = null;
    await reloadWorkspace();
    await handle.invoke("replace", { alias: "target", value: "ws-override" }, identityFor("workspace"), "action");
    await handle.invoke("replace", { alias: "target", value: "sess-override" }, identityFor("session"), "action");

    await handle.invoke("disable", { alias: "target" }, identityFor("service"), "action");
    const wsClampedBySvc = ((await handle.invoke("list", {}, identityFor("workspace"), "action")).body as {
        definitions: Array<{ alias: string; origin: string; state: string; disabledBy?: string; definition: { value: string } }>;
    }).definitions[0];
    assert.deepEqual(wsClampedBySvc, {
        alias: "target",
        origin: "host",
        state: "disabled",
        disabledBy: "service",
        definition: { value: "from-host" },
    });
    const sessClampedBySvc = ((await handle.invoke("list", {}, identityFor("session"), "action")).body as {
        definitions: Array<{ alias: string; origin: string; state: string; disabledBy?: string; definition: { value: string } }>;
    }).definitions[0];
    assert.equal(sessClampedBySvc?.state, "disabled");
    assert.equal(sessClampedBySvc?.disabledBy, "service");

    // 3. Fail-closed legacy persisted row ({ enabled: false } without disabledBy) defaults to "client", blocking model mutations while admitting client re-enable.
    hostEnabled = true;
    serviceState = null;
    workspaceState = { version: 1, definitions: { target: { origin: "host", enabled: false } } };
    sessionState = null;
    await reloadWorkspace();
    await assert.rejects(
        () => handle.invoke("enable", { alias: "target" }, identityFor("workspace", "model"), "operation"),
        (err: unknown) =>
            err instanceof OperationFailureError
            && err.result.status === 403
            && err.result.problem.disabledBy === "client",
    );
    const clientReenabled = await handle.invoke("enable", { alias: "target" }, identityFor("workspace", "client"), "operation");
    assert.equal(clientReenabled.status, 200);
});

test("{§functionality-model-projection} {§reno} FunctionalityManager resolves schedule 'self' principals, omitted prompt target, action envelopes, and one-shot temporal fields for invoking model sessions (#1804)", async () => {
    const admitted: Array<{ alias: string; definition: Record<string, unknown> }> = [];
    let provider!: WorkspaceCapabilityProvider;
    const scheduleSchema: JsonSchema = {
        type: "object",
        additionalProperties: false,
        required: ["target", "prompt"],
        properties: {
            rule: { type: "string" },
            title: { type: "string" },
            owner: { type: "string" },
            assignee: { type: "string" },
            target: { type: "string" },
            prompt: { type: "string" },
        },
    };
    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: () => {},
        registerWorkspaceCapabilityProvider: (_owner, p) => { provider = p; },
        readWorkspaceModuleState: async () => null,
        replaceWorkspaceCapabilities: async (_rep, opts) => { opts?.publish?.(); },
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: (_ws, _owner, _mode, run) => run(),
        atWorkspaceBoundary: (_ws, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
        resolveSessionAuthority: async (_workspaceId, sessionId) =>
            sessionId === 7 ? { sessionName: "main", isAdmin: true, scheduleAccess: "write" } : null,
    });
    coord.register({
        family: "schedule",
        namespaceOwner: "@plurnk/plurnk-schedule",
        workspaceGate: "none",
        summary: "Schedule obligations",
        definitionSchema: scheduleSchema,
        discovery: { inputs: ["rule"], emptyListsAll: true },
        discover: async () => ({ candidates: [] }),
        available: async () => [],
        admit: async (input) => {
            const { alias, ...definition } = input as { alias: string } & Record<string, unknown>;
            admitted.push({ alias, definition });
            return { alias, definition };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map([...enabled.keys()].map((a) => [a, { state: "active" as const }])),
            snapshot: {},
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
    });
    await provider.activate({ workspaceId: 1, retain: () => () => {} });

    const manager = new FunctionalityManager({
        coordinator: coord,
        workspaceId: 1,
        sessionId: 7,
        writer: "model",
        entries: () => coord.familyEntries(1),
    });

    assert.equal(manager.effectForInvocation("schedule", JSON.stringify({ action: "list" }), 1), "read");
    assert.equal(manager.effectForInvocation("schedule", JSON.stringify({ action: "time" }), 1), "read");
    assert.equal(
        manager.effectForInvocation(
            "schedule",
            JSON.stringify({ action: "add", title: "Probe Ack", prompt: "schedule-probe-ack", on: { due: { seconds: 8 } } }),
            1,
        ),
        "host",
    );

    const res = await manager.run(
        args(
            "schedule",
            JSON.stringify({
                action: "add",
                title: "Probe Ack",
                owner: "self",
                prompt: "Reminder: schedule-probe-ack",
                on: { due: { seconds: 8 } },
            }),
            "plurnk",
        ).args,
    );
    assert.equal(res.status, 201);
    assert.deepEqual(admitted.at(-1), {
        alias: "probe-ack",
        definition: {
            title: "Probe Ack",
            owner: "session://main",
            target: "session://main",
            prompt: "Reminder: schedule-probe-ack",
            rule: "+8s",
        },
    });
});

test("{§functionality-coordinator} {§functionality-adapter} {§functionality-model-projection} adapter listProperties and matchesListFilter filter schedule list before pagination while preserving alias status updates (#1805)", async () => {
    const actions = new Map<string, ModuleActionRegistration>();
    const invokedStatusUpdates: Array<Readonly<Record<string, unknown>>> = [];
    let provider!: WorkspaceCapabilityProvider;
    const store = new Map<string, unknown>();

    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (reg) => { actions.set(reg.name, reg); },
        invokeModuleAction: async (name, params) => {
            if (name === "workspace.schedule.status") {
                invokedStatusUpdates.push(params);
                return { alias: params.alias, status: params.status };
            }
            const found = actions.get(name);
            if (found === undefined) throw new Error(`missing action ${name}`);
            return found.handler(params, { scope: "workspace", workspaceId: 1 });
        },
        resolveSessionAuthority: async () => ({ sessionName: "main", isAdmin: true }),
        registerWorkspaceCapabilityProvider: (_owner, p) => { provider = p; },
        readWorkspaceModuleState: async (_ws, owner) => store.get(owner) ?? null,
        replaceWorkspaceCapabilities: async (rep, opts) => {
            opts?.publish?.();
            store.set(rep.namespaceOwner, rep.state);
        },
        readSessionModuleState: async () => null,
        replaceSessionModuleState: async () => {},
        withWorkspaceGate: async (_ws, _owner, _gate, run) => run(),
        atWorkspaceBoundary: async (_ws, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });

    const items: Record<string, { status: string; exhausted: boolean }> = {
        a: { status: "open", exhausted: false },
        b: { status: "done", exhausted: true },
        c: { status: "open", exhausted: true },
        d: { status: "review", exhausted: false },
    };

    coord.register({
        family: "schedule",
        namespaceOwner: "test:schedule-list-filters",
        scopes: ["workspace"],
        workspaceGate: "none",
        summary: "Schedule test family.",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            properties: { rule: { type: "string" } },
        },
        listProperties: {
            status: { type: "string", enum: ["open", "review", "done", "fail"] },
            exhausted: { type: "boolean" },
        },
        matchesListFilter: (item, query) => {
            const det = item.detail;
            const itemStatus = det !== undefined && "status" in det ? det.status : undefined;
            const itemExhausted = det !== undefined && "exhausted" in det ? Boolean(det.exhausted) : false;
            if (typeof query.status === "string" && itemStatus !== query.status) return false;
            if (typeof query.exhausted === "boolean" && itemExhausted !== query.exhausted) return false;
            return true;
        },
        available: async () =>
            Object.keys(items).map((alias) => ({
                alias,
                enabled: true,
                origin: "workspace" as const,
                definition: { rule: "once" },
            })),
        admit: async (input) => {
            const rec = input as { alias: string; rule?: string };
            return { alias: rec.alias, definition: { rule: rec.rule ?? "once" } };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map(
                [...enabled.keys()].map((alias) => [alias, { state: "active" as const, detail: items[alias] }]),
            ),
            snapshot: {},
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
    });
    await provider.activate({ workspaceId: 1, retain: () => () => {} });

    // 1. Client action `workspace.schedule.list` filters before pagination (`total` reflects filtered items).
    const filteredAction = (await actions.get("workspace.schedule.list")!.handler(
        { status: "open", exhausted: false, limit: 1 },
        { scope: "workspace", workspaceId: 1 },
    )) as { total: number; definitions: Array<{ alias: string }> };
    assert.equal(filteredAction.total, 1);
    assert.deepEqual(filteredAction.definitions.map((d) => d.alias), ["a"]);

    // 2. Model `plurnk.schedule({ status: "open", exhausted: false })` routes to `list` (`effect: "read"`), whereas `{ alias, status }` routes to `workspace.schedule.status` (`effect: "host"`).
    const manager = new FunctionalityManager({
        coordinator: coord,
        workspaceId: 1,
        sessionId: 7,
        writer: "model",
        entries: () => coord.familyEntries(1),
    });
    assert.equal(manager.effectForInvocation("schedule", JSON.stringify({ status: "open" }), 1), "read");
    assert.equal(manager.effectForInvocation("schedule", JSON.stringify({ exhausted: false }), 1), "read");
    assert.equal(manager.effectForInvocation("schedule", JSON.stringify({ alias: "a", status: "done" }), 1), "host");

    const listCall = args("schedule", JSON.stringify({ exhausted: false }), "plurnk");
    const listRes = await manager.run(listCall.args);
    assert.equal(listRes.status, 200);
    assert.equal(invokedStatusUpdates.length, 0, "status/exhausted without alias never invokes workspace.schedule.status");
    const parsedList = JSON.parse(listCall.written.join("")) as { total: number; definitions: Array<{ alias: string }> };
    assert.deepEqual(parsedList.definitions.map((d) => d.alias), ["a", "d"]);

    const statusRes = await manager.run(args("schedule", JSON.stringify({ alias: "a", status: "done" }), "plurnk").args);
    assert.equal(statusRes.status, 200);
    assert.deepEqual(invokedStatusUpdates, [{ alias: "a", status: "done" }]);
});

test("{§functionality-coordinator} {§functionality-adapter} {§functionality-model-projection} 3-state active | opt-in | disabled posture cascade, persona/session selection algebra, lazy preparation, and remove reset (#1840)", async () => {
    const actions = new Map<string, ModuleActionRegistration>();
    let provider!: WorkspaceCapabilityProvider;
    let serviceState: unknown = null;
    const workspaceStates = new Map<number, unknown>();
    const sessionStates = new Map<number, unknown>();
    const sessionPersonas = new Map<number, readonly string[]>();
    const knownSessions = [10, 11];
    const preparedCalls: string[][] = [];

    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (reg) => { actions.set(reg.name, reg); },
        registerWorkspaceCapabilityProvider: (_owner, p) => { provider = p; },
        readServiceModuleState: async () => serviceState,
        replaceServiceModuleState: async (_owner, state) => { serviceState = structuredClone(state); },
        readWorkspaceModuleState: async (ws) => workspaceStates.get(ws) ?? null,
        replaceWorkspaceCapabilities: async (rep, opts) => {
            workspaceStates.set(rep.workspaceId, structuredClone(rep.state));
            opts?.publish?.();
        },
        readSessionModuleState: async (sessionId) => sessionStates.get(sessionId) ?? null,
        replaceSessionModuleState: async (sessionId, _owner, state) => {
            if (state === null) sessionStates.delete(sessionId);
            else sessionStates.set(sessionId, structuredClone(state));
        },
        resolveSessionAuthority: async (_workspaceId, sessionId) => ({
            sessionName: `s${sessionId}`,
            isAdmin: true,
        }),
        readSessionPersonaTokens: async (_workspaceId, sessionId, family) =>
            family === "skills" ? sessionPersonas.get(sessionId) : undefined,
        listWorkspaceDemandedOptInAliases: async (workspaceId, family) => {
            const demanded = new Set<string>();
            for (const sid of knownSessions) {
                for (const alias of await coord.enabledSessionAliases(family, workspaceId, sid)) {
                    demanded.add(alias);
                }
            }
            return demanded;
        },
        withWorkspaceGate: async (_ws, _owner, _gate, run) => run(),
        atWorkspaceBoundary: async (_ws, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });

    coord.register({
        family: "skills",
        namespaceOwner: "test:skills-posture-matrix",
        scopes: ["service", "workspace"],
        selectionScopes: ["session"],
        summary: "Skills 3-state posture matrix.",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            properties: { source: { type: "string" } },
        },
        available: async () => [
            { alias: "host-active", origin: "host" as const, enabled: true, definition: { source: "/host/active" } },
            { alias: "host-optin", origin: "host" as const, enabled: false, posture: "opt-in" as const, definition: { source: "/host/optin" } },
            { alias: "host-disabled", origin: "host" as const, enabled: false, disabledBy: "host" as const, definition: { source: "/host/disabled" } },
        ],
        admit: async (input) => {
            const rec = input as { alias: string; source?: string };
            return { alias: rec.alias, definition: { source: rec.source ?? `/custom/${rec.alias}` } };
        },
        prepare: async ({ enabled }) => {
            preparedCalls.push([...enabled.keys()].toSorted());
            return {
                documents: [],
                outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
                snapshot: [...enabled.keys()],
                publish: () => undefined,
                commit: async () => {},
                abort: async () => {},
            };
        },
        teardown: async () => {},
    });

    // Add a service-scoped opt-in skill before activating workspace 1
    const addedSvcOptIn = (await actions.get("service.skills.add")!.handler(
        { alias: "svc-optin", source: "/svc/optin", posture: "opt-in" },
        { scope: "daemon", isAdmin: true },
    )) as { definition?: { state: string; posture?: string; origin: string } };
    assert.equal(addedSvcOptIn.definition?.state, "disabled");
    assert.equal(addedSvcOptIn.definition?.posture, "opt-in");
    assert.equal(addedSvcOptIn.definition?.origin, "service");

    await provider.activate({ workspaceId: 1, retain: () => () => {} });
    // Lazy preparation: only host-active is in A_W initially; host-optin & svc-optin are NOT prepared until demanded!
    assert.deepEqual(preparedCalls.at(-1), ["host-active"]);

    // Workspace list --posture opt-in returns exactly the two opt-in definitions
    const optInList = (await actions.get("workspace.skills.list")!.handler(
        { posture: "opt-in" },
        { scope: "workspace", workspaceId: 1 },
    )) as { total: number; definitions: Array<{ alias: string; state: string; posture?: string }> };
    assert.deepEqual(
        optInList.definitions.map((d) => `${d.alias}:${d.state}:${d.posture ?? "-"}`),
        ["host-optin:disabled:opt-in", "svc-optin:disabled:opt-in"],
    );

    // Session 10 has no persona/overrides -> only host-active is selected
    assert.deepEqual([...(await coord.enabledSessionAliases("skills", 1, 10))], ["host-active"]);

    // Session 11 persona selects `["*", "!host-active"]` -> selects host-optin + svc-optin (never host-disabled!) and suppresses host-active
    sessionPersonas.set(11, ["*", "!host-active"]);
    const s11Selected = await coord.enabledSessionAliases("skills", 1, 11);
    assert.deepEqual([...s11Selected].toSorted(), ["host-optin", "svc-optin"]);
    // Refreshing workspace 1 lazily prepares A_W ∪ D_W = ["host-active", "host-optin", "svc-optin"]
    await coord.refresh("skills", { workspaceId: 1 }, { ifChanged: true });
    assert.deepEqual(preparedCalls.at(-1), ["host-active", "host-optin", "svc-optin"]);

    // Session 10 remains isolated (`host-active` only)
    const s10List = (await actions.get("session.skills.list")!.handler(
        {},
        { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
    )) as { definitions: Array<{ alias: string; state: string; posture?: string; origin: string }> };
    assert.deepEqual(
        s10List.definitions.map((d) => `${d.alias}:${d.origin}:${d.state}:${d.posture ?? "-"}`),
        [
            "host-active:host:active:-",
            "host-disabled:host:disabled:-",
            "host-optin:host:disabled:opt-in",
            "svc-optin:service:disabled:opt-in",
        ],
    );

    // Session 10 explicitly enables svc-optin and disables host-active -> session override projects resident "active" outcome while keeping origin="session", and remove resets override cleanly (#1881)
    const enableSvcRes = (await actions.get("session.skills.enable")!.handler(
        { alias: "svc-optin" },
        { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
    )) as { definition?: { origin: string; state: string } };
    assert.equal(enableSvcRes.definition?.origin, "session");
    assert.equal(enableSvcRes.definition?.state, "active");
    await actions.get("session.skills.disable")!.handler(
        { alias: "host-active" },
        { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
    );
    assert.deepEqual([...(await coord.enabledSessionAliases("skills", 1, 10))], ["svc-optin"]);
    const s10ListAfterOverride = (await actions.get("session.skills.list")!.handler(
        {},
        { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
    )) as { definitions: Array<{ alias: string; state: string; posture?: string; origin: string }> };
    assert.deepEqual(
        s10ListAfterOverride.definitions.map((d) => `${d.alias}:${d.origin}:${d.state}:${d.posture ?? "-"}`),
        [
            "host-active:session:disabled:-",
            "host-disabled:host:disabled:-",
            "host-optin:host:disabled:opt-in",
            "svc-optin:session:active:-",
        ],
    );

    // Host-disabled remains non-selectable at session scope (`403 alias-disabled`)
    await assert.rejects(
        () =>
            Promise.resolve(
                actions.get("session.skills.enable")!.handler(
                    { alias: "host-disabled" },
                    { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
                ),
            ),
        (err: unknown) =>
            err instanceof OperationFailureError &&
            err.result.status === 403 &&
            err.result.problem !== undefined &&
            err.result.problem.type.endsWith("/alias-disabled"),
    );

    // `session.skills.remove` deletes the session override and restores the defining `service` origin & `opt-in` posture
    const resetRes = (await actions.get("session.skills.remove")!.handler(
        { alias: "svc-optin" },
        { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
    )) as { removed?: boolean; definition?: { origin: string; state: string; posture?: string } };
    assert.equal(resetRes.removed, true);
    assert.equal(resetRes.definition?.origin, "service");
    assert.equal(resetRes.definition?.state, "disabled");
    assert.equal(resetRes.definition?.posture, "opt-in");
    assert.deepEqual([...(await coord.enabledSessionAliases("skills", 1, 10))], []);

    // Model `plurnk.skills` invocations without explicit `scope` (#1883):
    // 1. `mcp:///plurnk/skills.json` exposes `scope` (`["workspace", "session"]`).
    const managerA = new FunctionalityManager({
        coordinator: coord,
        workspaceId: 1,
        sessionId: 10,
        writer: "model",
        entries: () => coord.familyEntries(1),
    });
    const managerB = new FunctionalityManager({
        coordinator: coord,
        workspaceId: 1,
        sessionId: 11,
        writer: "model",
        entries: () => coord.familyEntries(1),
    });
    const skillsToolSchema = managerA.toolRegistry(1).tools.find((t) => t.target === "skills")?.invocation.inputSchema;
    const scopeProp = isRecord(skillsToolSchema?.properties) ? skillsToolSchema.properties.scope : undefined;
    assert.deepEqual(isRecord(scopeProp) ? scopeProp.enum : undefined, ["workspace", "session"]);

    // 2. Enabling `svc-optin` on Session 10 via client `session.skills.enable`, then probing `plurnk.skills({})` and
    //    `plurnk.skills({ alias: "svc-optin" })` from Session 10 projects Session 10's `"active"` truth, while
    //    re-emitting `plurnk.skills({ alias: "svc-optin", enabled: true })` (or opting into `host-optin`) without `scope`
    //    stays isolated to Session 10 (`workspace_module_state` remains untouched) and resets via `remove: true`.
    await actions.get("session.skills.enable")!.handler(
        { alias: "svc-optin" },
        { scope: "session", workspaceId: 1, sessionId: 10, isAdmin: true },
    );
    sessionPersonas.delete(11);
    const s10Inspect = args("skills", JSON.stringify({ alias: "svc-optin" }), "plurnk");
    assert.equal((await managerA.run(s10Inspect.args)).status, 200);
    assert.equal(
        (JSON.parse(s10Inspect.written.join("")) as { definition?: { state: string; origin: string } }).definition?.state,
        "active",
    );
    const s11InspectBefore = args("skills", JSON.stringify({ alias: "svc-optin" }), "plurnk");
    assert.equal((await managerB.run(s11InspectBefore.args)).status, 200);
    assert.equal(
        (JSON.parse(s11InspectBefore.written.join("")) as { definition?: { state: string; posture?: string } }).definition?.state,
        "disabled",
    );

    // Model session 10 enables opt-in `host-optin` without `scope` -> lands in Session 10 only; Session 11 still sees `disabled`!
    assert.equal(
        (await managerA.run(args("skills", JSON.stringify({ alias: "host-optin", enabled: true }), "plurnk").args)).status,
        200,
    );
    const s11ListAfterOptIn = args("skills", JSON.stringify({ query: "host-optin" }), "plurnk");
    assert.equal((await managerB.run(s11ListAfterOptIn.args)).status, 200);
    assert.equal(
        (JSON.parse(s11ListAfterOptIn.written.join("")) as { definitions: Array<{ state: string }> }).definitions[0]?.state,
        "disabled",
    );
    // Model session 10 removes its `host-optin` session override without `scope` -> resets Session 10 override cleanly (`200`),
    // while ordinary workspace-active `host-active` disable/enable without `scope` still mutates workspace scope (`configuration-sources`).
    assert.equal(
        (await managerA.run(args("skills", JSON.stringify({ alias: "host-optin", remove: true }), "plurnk").args)).status,
        200,
    );
    assert.equal(
        (await managerB.run(args("skills", JSON.stringify({ alias: "host-active", enabled: false }), "plurnk").args)).status,
        200,
    );
    const wsAfterModelDisable = (await actions.get("workspace.skills.list")!.handler(
        {},
        { scope: "workspace", workspaceId: 1 },
    )) as { definitions: Array<{ alias: string; state: string; disabledBy?: string }> };
    assert.equal(wsAfterModelDisable.definitions.find((d) => d.alias === "host-active")?.state, "disabled");
    assert.equal(wsAfterModelDisable.definitions.find((d) => d.alias === "host-active")?.disabledBy, "model");
});

test("{§functionality-coordinator} {§persona-discovery} positive persona skills allowlists retain built-in plurnk skill unless disabled by workspace or session override (#1888)", async () => {
    const actions = new Map<string, { readonly name: string; readonly handler: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> }>();
    let provider!: WorkspaceCapabilityProvider;
    const workspaceStates = new Map<number, unknown>();
    const sessionStates = new Map<number, unknown>();
    const sessionPersonas = new Map<number, readonly string[]>();
    const knownSessions = [20];

    const coord = new Functionality({
        signal: new AbortController().signal,
        registerModuleAction: (reg) => { actions.set(reg.name, reg as never); },
        registerWorkspaceCapabilityProvider: (_owner, p) => { provider = p; },
        readServiceModuleState: async () => null,
        replaceServiceModuleState: async () => {},
        readWorkspaceModuleState: async (ws) => workspaceStates.get(ws) ?? null,
        replaceWorkspaceCapabilities: async (rep, opts) => {
            workspaceStates.set(rep.workspaceId, structuredClone(rep.state));
            opts?.publish?.();
        },
        readSessionModuleState: async (sessionId) => sessionStates.get(sessionId) ?? null,
        replaceSessionModuleState: async (sessionId, _owner, state) => {
            if (state === null) sessionStates.delete(sessionId);
            else sessionStates.set(sessionId, structuredClone(state));
        },
        resolveSessionAuthority: async (_workspaceId, sessionId) => ({
            sessionName: `s${sessionId}`,
            isAdmin: true,
        }),
        readSessionPersonaTokens: async (_workspaceId, sessionId, family) =>
            family === "skills" ? sessionPersonas.get(sessionId) : undefined,
        listWorkspaceDemandedOptInAliases: async (workspaceId, family) => {
            const demanded = new Set<string>();
            for (const sid of knownSessions) {
                for (const alias of await coord.enabledSessionAliases(family, workspaceId, sid)) {
                    demanded.add(alias);
                }
            }
            return demanded;
        },
        withWorkspaceGate: async (_ws, _owner, _gate, run) => run(),
        atWorkspaceBoundary: async (_ws, run) => run(),
        retainWorkspace: () => () => {},
        preparationChanged: () => {},
    });

    coord.register({
        family: "skills",
        namespaceOwner: "test:builtin-plurnk-skills",
        scopes: ["workspace"],
        selectionScopes: ["session"],
        summary: "Built-in plurnk persona retention.",
        definitionSchema: {
            type: "object",
            additionalProperties: false,
            properties: { source: { type: "string" } },
        },
        available: async () => [
            { alias: "plurnk", origin: "host" as const, enabled: true, definition: { source: "builtin:plurnk" } },
            { alias: "scouts", origin: "host" as const, enabled: false, posture: "opt-in" as const, definition: { source: "/host/scouts" } },
            { alias: "play", origin: "host" as const, enabled: true, definition: { source: "/host/play" } },
            { alias: "unselected", origin: "host" as const, enabled: true, definition: { source: "/host/unselected" } },
        ],
        admit: async (input) => {
            const rec = input as { alias: string; source?: string };
            return { alias: rec.alias, definition: { source: rec.source ?? `/custom/${rec.alias}` } };
        },
        prepare: async ({ enabled }) => ({
            documents: [],
            outcomes: new Map([...enabled.keys()].map((alias) => [alias, { state: "active" as const }])),
            snapshot: [...enabled.keys()],
            publish: () => undefined,
            commit: async () => {},
            abort: async () => {},
        }),
        teardown: async () => {},
    });

    await provider.activate({ workspaceId: 1, retain: () => () => {} });

    // Session 20 binds a persona declaring `skills: ["scouts", "play"]` (omitting "*" and "plurnk"):
    // built-in `plurnk` remains active alongside `scouts` and `play`, while `unselected` is disabled by persona!
    sessionPersonas.set(20, ["scouts", "play"]);
    await coord.refresh("skills", { workspaceId: 1 });
    assert.deepEqual(
        [...(await coord.enabledSessionAliases("skills", 1, 20))].toSorted(),
        ["play", "plurnk", "scouts"],
    );
    const s20List = (await actions.get("session.skills.list")!.handler(
        {},
        { scope: "session", workspaceId: 1, sessionId: 20, isAdmin: true },
    )) as { definitions: Array<{ alias: string; state: string; disabledBy?: string }> };
    assert.deepEqual(
        s20List.definitions.map((d) => `${d.alias}:${d.state}:${d.disabledBy ?? "-"}`),
        [
            "play:active:-",
            "plurnk:active:-",
            "scouts:active:-",
            "unselected:disabled:persona",
        ],
    );

    // Explicit session override (`session.skills.disable`) still disables `plurnk` for that session only.
    await actions.get("session.skills.disable")!.handler(
        { alias: "plurnk" },
        { scope: "session", workspaceId: 1, sessionId: 20, isAdmin: true },
    );
    assert.deepEqual(
        [...(await coord.enabledSessionAliases("skills", 1, 20))].toSorted(),
        ["play", "scouts"],
    );

    // Removing the session override restores `plurnk` under the positive persona allowlist;
    // disabling `plurnk` at workspace scope propagates down as `disabledBy: "workspace"`.
    await actions.get("session.skills.remove")!.handler(
        { alias: "plurnk" },
        { scope: "session", workspaceId: 1, sessionId: 20, isAdmin: true },
    );
    assert.equal((await coord.enabledSessionAliases("skills", 1, 20)).has("plurnk"), true);

    await actions.get("workspace.skills.disable")!.handler(
        { alias: "plurnk" },
        { scope: "workspace", workspaceId: 1, isAdmin: true },
    );
    assert.equal((await coord.enabledSessionAliases("skills", 1, 20)).has("plurnk"), false);
});
});
