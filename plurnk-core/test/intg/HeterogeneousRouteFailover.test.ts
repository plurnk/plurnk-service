import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EFFORTS, type Effort, type Notice } from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import {
    Mock,
    ProviderError,
    resolveActiveRoute,
    validateProviderRequestAccounting,
    type ChatMessage,
    type InputModality,
    type MockResponse,
    type Provider,
    type ProviderErrorKind,
    type ProviderRequestCapacity,
    type ProviderResponse,
    type ProviderSpec,
} from "@plurnk/plurnk-providers";
import LoopLifecycle from "../../src/core/LoopLifecycle.ts";
import ProviderInstantiate from "../../src/core/ProviderInstantiate.ts";
import Daemon from "../../src/server/Daemon.ts";
import Service from "../../src/service.ts";
import { openMigrated } from "./_db.ts";
import { mcpMockTurn } from "./_mock.ts";
import { waitForDb } from "./_rpc.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";

// Valid 1x1 transparent PNG.
const TINY_PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
);

type ScriptedStep =
    | { readonly kind: "response"; readonly response: MockResponse; readonly responseModel?: string }
    | { readonly kind: "error"; readonly errorKind: ProviderErrorKind; readonly message: string; readonly status?: number };

class RouteCandidateMock implements Provider {
    readonly #base: Mock;
    readonly #providerName: string;
    readonly #modelName: string;
    readonly #efforts: readonly Effort[];
    readonly #steps: ScriptedStep[];
    readonly #failAssessCapacity: ProviderError | null;
    readonly calls: ChatMessage[][] = [];

    constructor(options: {
        readonly provider: string;
        readonly model: string;
        readonly contextWindow: number;
        readonly inputModalities?: Iterable<InputModality>;
        readonly supportedEfforts?: readonly Effort[];
        readonly steps: ScriptedStep[];
        readonly failAssessCapacity?: ProviderError;
    }) {
        this.#base = new Mock({
            contextWindow: options.contextWindow,
            responses: [],
            inputModalities: options.inputModalities ?? [],
        });
        this.#providerName = options.provider;
        this.#modelName = options.model;
        this.#efforts = options.supportedEfforts ?? EFFORTS;
        this.#steps = [...options.steps];
        this.#failAssessCapacity = options.failAssessCapacity ?? null;
    }

    get contextWindow(): number | null { return this.#base.contextWindow; }
    get inputModalities(): ReadonlySet<InputModality> { return this.#base.inputModalities; }
    get maxInputTokens(): number | null { return null; }
    get maxOutputTokens(): number | null { return null; }
    get outputBudget(): number | null { return this.#base.outputBudget; }
    get outputFloor(): number | null { return this.#base.outputFloor; }
    get reasoningBudget(): number | null { return this.#base.reasoningBudget; }
    get supportedEfforts(): readonly Effort[] { return this.#efforts; }
    get inputCapacity(): number | null { return this.#base.inputCapacity; }
    get inputWall(): number | null { return this.#base.inputWall; }
    get model(): string { return this.#modelName; }
    get temperature(): number | null | undefined { return this.#base.temperature; }
    get seed(): number | undefined { return this.#base.seed; }

    countPromptTokens(messages: readonly ChatMessage[]) {
        return this.#base.countPromptTokens(messages);
    }

    async assessRequestCapacity(messages: readonly ChatMessage[], maxOutputTokens?: number): Promise<ProviderRequestCapacity> {
        if (this.#failAssessCapacity !== null) throw this.#failAssessCapacity;
        return this.#base.assessRequestCapacity(messages, maxOutputTokens);
    }

    async generate(args: Parameters<Provider["generate"]>[0]): Promise<ProviderResponse> {
        args.signal?.throwIfAborted();
        this.calls.push(args.messages.map((m) => ({ ...m })));
        const capacity = args.capacity ?? await this.assessRequestCapacity(args.messages, args.maxOutputTokens);
        const providerTag = `provider:${this.#providerName}`;
        const settle = await args.observeRequest?.({ provider: providerTag, model: this.#modelName });
        const step = this.#steps.shift();
        if (step === undefined || step.kind === "error") {
            const errorKind = step?.kind === "error" ? step.errorKind : "server_error";
            const message = step?.kind === "error" ? step.message : "candidate queue exhausted";
            const accounting = validateProviderRequestAccounting({
                provider: providerTag,
                model: this.#modelName,
                outcome: "error",
                cost: { kind: "unknown", reason: message },
            });
            await settle?.(accounting);
            throw new ProviderError(
                this.#providerName,
                errorKind,
                message,
                {
                    ...(step?.kind === "error" && step.status !== undefined ? { status: step.status } : {}),
                    accounting: [accounting],
                    capacity,
                },
            );
        }
        const { response } = step;
        const a = response.assistant;
        const usage = {
            inputTokens: 100,
            outputTokens: 25,
            totalTokens: 125,
            ...response.usage,
        };
        const responseModel = step.responseModel ?? a.model ?? this.#modelName;
        const accounting = validateProviderRequestAccounting({
            provider: providerTag,
            model: this.#modelName,
            ...(responseModel === this.#modelName ? {} : { responseModel }),
            outcome: "response",
            usage,
            cost: response.cost ?? {
                kind: "charged",
                amount: { amount: "0.0025", currency: "USD" },
                source: this.#providerName,
            },
        });
        await settle?.(accounting);
        return {
            assistant: {
                content: a.content,
                reasoning: a.reasoning,
                finishReason: a.finishReason ?? (a.toolCalls && a.toolCalls.length > 0 ? "tool_calls" : "stop"),
                model: responseModel,
                ...(a.toolCalls === undefined
                    ? {}
                    : {
                        toolCalls: a.toolCalls.map((tc, index) => ({
                            index: tc.index ?? index,
                            id: tc.id ?? `call_${index}`,
                            type: tc.type ?? "function",
                            name: tc.name,
                            arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments),
                        })),
                    }),
            },
            assistantRaw: response.assistantRaw ?? null,
            accounting: [accounting],
            capacity,
        };
    }
}

const withEnv = async (overrides: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> => {
    const prior = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    ProviderInstantiate.advanceGeneration();
    try {
        await run();
    } finally {
        for (const [key, value] of prior) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        ProviderInstantiate.advanceGeneration();
    }
};

const registerForEfforts = (provider: Provider, spec: ProviderSpec, efforts: readonly Effort[]): void => {
    for (const effort of efforts) {
        ProviderInstantiate.registerInstance(provider, spec, process.env, effort);
    }
};

test("{§engine-rails} {§session-model-selection} {§alias-parse} heterogeneous route failover spills over immediately on availability errors, resolves candidate effort, and records truthful ModelCall and ProviderRequest provenance (#1684)", async (t) => {
    const rtxSpec: ProviderSpec = {
        alias: "rtx5070fx",
        provider: "openai",
        model: "qwen3-coder-local",
        baseUrl: "http://127.0.0.1:11435/v1",
    };
    const dsSpec: ProviderSpec = {
        alias: "deepseekfx",
        provider: "deepseek",
        model: "deepseek-reasoner",
    };

    await withEnv({
        PLURNK_SERVICE_PROVIDER_RECOVERY_MS: "0",
        PLURNK_MODEL_rtx5070fx: "openai/qwen3-coder-local",
        PLURNK_BASEURL_rtx5070fx: "http://127.0.0.1:11435/v1",
        PLURNK_PROVIDERS_EFFORT_RTX5070FX: "xhigh",
        PLURNK_MODEL_deepseekfx: "deepseek/deepseek-reasoner",
        PLURNK_PROVIDERS_EFFORT_DEEPSEEKFX: "high",
        PLURNK_MODEL_autofx: "rtx5070fx, deepseekfx",
        PLURNK_MODEL: "autofx",
        OPENAI_API_KEY: "test-local-key",
        DEEPSEEK_API_KEY: "test-deepseek-key",
    }, async () => {
        const localGpu = new RouteCandidateMock({
            provider: "openai",
            model: "qwen3-coder-local",
            contextWindow: 32_768,
            supportedEfforts: ["low", "high", "xhigh"],
            steps: [
                { kind: "error", errorKind: "network_failure", message: "connect ECONNREFUSED 127.0.0.1:11435", status: 503 },
            ],
        });
        // Cloud fallback does NOT support 'xhigh' — SessionModels falls back cleanly to PLURNK_PROVIDERS_EFFORT_DEEPSEEKFX ('high').
        const cloud = new RouteCandidateMock({
            provider: "deepseek",
            model: "deepseek-reasoner",
            contextWindow: 131_072,
            supportedEfforts: ["low", "medium", "high"],
            steps: [
                {
                    kind: "response",
                    responseModel: "deepseek-reasoner-served",
                    response: mcpMockTurn('plurnk.done({ text: "Served by cloud spillover." })', {
                        cost: { kind: "charged", amount: { amount: "0.0042", currency: "USD" }, source: "deepseek" },
                    }),
                },
            ],
        });

        registerForEfforts(localGpu, rtxSpec, EFFORTS);
        registerForEfforts(cloud, dsSpec, EFFORTS);

        const db = await openMigrated();
        const daemon = new Daemon({ db, provider: localGpu });
        const notices: Notice[] = [];
        daemon.subscribeToEvents((_wsId, method, params) => {
            if (method === "notice/event" && typeof params === "object" && params !== null && "notice" in params) {
                notices.push((params as { notice: Notice }).notice);
            }
        });
        await daemon.start();
        t.after(async () => {
            await daemon.stop();
            await db.close();
        });

        const { workspaceId } = await daemon.createWorkspace({ name: "failover-ws", projectRoot: null });
        const { sessionId } = await daemon.createSession({ workspaceId, name: "main" });
        const lifecycle = new LoopLifecycle(db);
        const started = await daemon.runLoop({ workspaceId, sessionId, prompt: "Answer even if local GPU is down." });
        await waitForDb(() => lifecycle.status(started.loopId), (s) => s === 200 || s >= 400);
        assert.equal(await lifecycle.status(started.loopId), 200);
        assert.equal(localGpu.calls.length, 1);
        assert.equal(cloud.calls.length, 1);

        // Verify truthful SQLite provenance across inference_calls, provider_requests, and usageStatus.
        const calls = await db.test_inference_calls_by_workspace.all<{
            turn_id: number;
            request_model: string;
            state: string;
        }>({ workspace_id: workspaceId });
        assert.equal(calls.length, 2);
        assert.deepEqual(calls.map((c) => c.request_model), ["qwen3-coder-local", "deepseek-reasoner"]);

        const requests = await db.test_provider_requests.all<{
            provider: string;
            model: string;
            outcome: string;
            cost_kind: string;
            cost_amount: string | null;
        }>({ turn_id: calls[0].turn_id });
        assert.deepEqual(
            requests.map((r) => ({
                provider: r.provider,
                model: r.model,
                outcome: r.outcome,
                costKind: r.cost_kind,
                costAmount: r.cost_amount,
            })),
            [
                {
                    provider: "provider:openai",
                    model: "qwen3-coder-local",
                    outcome: "error",
                    costKind: "unknown",
                    costAmount: null,
                },
                {
                    provider: "provider:deepseek",
                    model: "deepseek-reasoner",
                    outcome: "response",
                    costKind: "charged",
                    costAmount: "0.0042",
                },
            ],
        );

        const usage = await daemon.usageStatus({ workspaceId, days: 7, timeZone: "UTC" });
        assert.equal(usage.lifetime.costUsd, null, "partial cost knowledge because failed local attempt has unknown billing");
        assert.equal(usage.lifetime.knownCostUsd, "0.0042");
        assert.equal(usage.lifetime.requests, 2);
        assert.equal(usage.models.length, 2, "failed primary and successful fallback attributed to distinct model rows");

        const providerNotices = notices.filter((n) => n.source === "engine:provider");
        assert.ok(providerNotices.some((n) => n.kind === "provider_unavailable" && (n.message?.includes("failing over") ?? false)));
        assert.ok(providerNotices.some((n) => n.kind === "provider_recovered"));
        for (const n of providerNotices) {
            assert.doesNotMatch(n.message ?? "", /\d+\s*ms/u, "notices must not leak internal recovery millisecond budgets");
        }
    });
});

test("{§engine-rails} {§alias-parse} deterministic rejections never fail over, while capability/capacity checks skip incompatible fallbacks and tokenize network failures spill over (#1684)", async (t) => {
    const pPrimary: ProviderSpec = { alias: "p1", provider: "openai", model: "primary-v1" };
    const pTinyCtx: ProviderSpec = { alias: "ptiny", provider: "openai", model: "tiny-ctx-v1" };
    const pTextOnly: ProviderSpec = { alias: "ptext", provider: "openai", model: "text-only-v1" };
    const pVisionBig: ProviderSpec = { alias: "pvision", provider: "anthropic", model: "claude-vision-v1" };

    await withEnv({
        PLURNK_SERVICE_PROVIDER_RECOVERY_MS: "0",
        PLURNK_MEMBERS_task: "**",
        PLURNK_MEMBERS_ENABLED: "1",
        PLURNK_MODEL_p1: "openai/primary-v1",
        PLURNK_MODEL_ptiny: "openai/tiny-ctx-v1",
        PLURNK_MODEL_ptext: "openai/text-only-v1",
        PLURNK_MODEL_pvision: "anthropic/claude-vision-v1",
        PLURNK_MODEL: "p1, ptiny, ptext, pvision",
        OPENAI_API_KEY: "test-openai",
        ANTHROPIC_API_KEY: "test-anthropic",
    }, async () => {
        // 1. Capability + capacity gating + /tokenize ECONNREFUSED spillover:
        //    - p1 fails assessRequestCapacity (/tokenize offline) -> skipped
        //    - ptiny has tiny 256-token window -> skipped
        //    - ptext lacks 'image' modality when prompt carries PNG attachment -> skipped
        //    - pvision has 128k window + 'image' modality -> serves!
        const primaryOffline = new RouteCandidateMock({
            provider: "openai",
            model: "primary-v1",
            contextWindow: 65_536,
            inputModalities: ["image"],
            failAssessCapacity: new ProviderError("openai", "network_failure", "tokenize ECONNREFUSED"),
            steps: [],
        });
        const tinyFallback = new RouteCandidateMock({
            provider: "openai",
            model: "tiny-ctx-v1",
            contextWindow: 1400,
            inputModalities: ["image"],
            steps: [],
        });
        const textOnlyFallback = new RouteCandidateMock({
            provider: "openai",
            model: "text-only-v1",
            contextWindow: 65_536,
            inputModalities: [],
            steps: [],
        });
        const visionFallback = new RouteCandidateMock({
            provider: "anthropic",
            model: "claude-vision-v1",
            contextWindow: 131_072,
            inputModalities: ["image"],
            steps: [
                {
                    kind: "response",
                    response: mcpMockTurn('plurnk.done({ text: "Handled image on vision fallback." })'),
                },
            ],
        });

        registerForEfforts(primaryOffline, pPrimary, EFFORTS);
        registerForEfforts(tinyFallback, pTinyCtx, EFFORTS);
        registerForEfforts(textOnlyFallback, pTextOnly, EFFORTS);
        registerForEfforts(visionFallback, pVisionBig, EFFORTS);

        const root = await mkdtemp(join(tmpdir(), "plurnk-route-failover-"));
        await writeFile(join(root, "pixel.png"), TINY_PNG);

        const db = await openMigrated();
        const daemon = new Daemon({ db, mimetypes: DEFAULT_MIMETYPES, provider: primaryOffline });
        await daemon.start();
        t.after(async () => {
            await daemon.stop();
            await db.close();
            await rm(root, { recursive: true, force: true });
        });

        const { workspaceId } = await daemon.createWorkspace({ name: "cap-gate-ws", projectRoot: root });
        const { sessionId } = await daemon.createSession({ workspaceId, name: "vision-sess" });
        const lifecycle = new LoopLifecycle(db);
        const visionRun = await daemon.runLoop({
            workspaceId,
            sessionId,
            prompt: `Inspect this PNG attachment.\n${"context ".repeat(1500)}`,
            openPaths: ["pixel.png"],
        });
        await waitForDb(() => lifecycle.status(visionRun.loopId), (s) => s === 200 || s >= 400);
        assert.equal(await lifecycle.status(visionRun.loopId), 200);
        assert.equal(primaryOffline.calls.length, 0, "failed during assessRequestCapacity before generate");
        assert.equal(tinyFallback.calls.length, 0, "tiny-window candidate skipped");
        assert.equal(textOnlyFallback.calls.length, 0, "text-only candidate skipped for image turn");
        assert.equal(visionFallback.calls.length, 1, "compatible vision candidate served turn");
        const imageParts = visionFallback.calls[0].flatMap((msg) =>
            Array.isArray(msg.content) ? msg.content.filter((part) => part.type === "file" && part.mediaType === "image/png") : [],
        );
        assert.equal(imageParts.length, 1, "vision fallback received native PNG file part");

        // 2. Deterministic errors (401 unauthorized, 400 request_rejected, 402 quota_exceeded, 422 model_refused) NEVER fail over.
        for (const [errorKind, expectedStatus] of [
            ["unauthorized", 401],
            ["request_rejected", 400],
            ["quota_exceeded", 402],
            ["model_refused", 422],
        ] as const) {
            const detPrimary = new RouteCandidateMock({
                provider: "openai",
                model: "primary-v1",
                contextWindow: 65_536,
                steps: [{ kind: "error", errorKind, message: `deterministic ${errorKind}`, status: expectedStatus }],
            });
            const detBackup = new RouteCandidateMock({
                provider: "anthropic",
                model: "claude-vision-v1",
                contextWindow: 131_072,
                steps: [{ kind: "response", response: mcpMockTurn('plurnk.done({ text: "Should never run." })') }],
            });
            registerForEfforts(detPrimary, pPrimary, EFFORTS);
            registerForEfforts(detBackup, pVisionBig, EFFORTS);

            const { sessionId: detSessionId } = await daemon.createSession({
                workspaceId,
                name: `det-${errorKind.replaceAll("_", "-")}`,
            });
            await daemon.setSessionModel({ workspaceId, sessionId: detSessionId, selector: "p1, pvision" });
            const detRun = await daemon.runLoop({ workspaceId, sessionId: detSessionId, prompt: "Trigger deterministic failure." });
            await waitForDb(() => lifecycle.status(detRun.loopId), (s) => s === 200 || s >= 400);
            const finalLoopStatus = await lifecycle.status(detRun.loopId);
            assert.ok(finalLoopStatus !== null && finalLoopStatus >= 400, `loop must fail for ${errorKind}`);
            const rows = await db.test_log_entries_by_loop.all<{ op: string; status_rx: number }>({ loop_id: detRun.loopId });
            const errorRow = rows.find((r) => r.op === "error");
            assert.equal(errorRow?.status_rx, expectedStatus, `expected ${expectedStatus} error receipt for ${errorKind}`);
            assert.equal(detPrimary.calls.length, 1);
            assert.equal(detBackup.calls.length, 0, `fallback must not be called on ${errorKind}`);
        }
    });
});

test("{§alias-parse} {§operator-config-precedence} Service.assertRouteReady validates credentials across every candidate in a route chain (#1684)", () => {
    const env = {
        ...process.env,
        PLURNK_MODEL_rtx: "openai/qwen3-coder",
        PLURNK_BASEURL_rtx: "http://127.0.0.1:11435/v1",
        PLURNK_MODEL_ds: "deepseek/deepseek-reasoner",
        PLURNK_MODEL: "rtx, ds",
        OPENAI_API_KEY: "local-ok",
    } as NodeJS.ProcessEnv;
    delete env.DEEPSEEK_API_KEY;

    const active = resolveActiveRoute(env);
    assert.ok(active !== null);
    assert.throws(
        () => Service.assertRouteReady(active, env, "PLURNK_MODEL"),
        (err: unknown) =>
            err instanceof ConfigurationError
            && err.key === "PLURNK_MODEL"
            && err.message.includes("ds (deepseek/deepseek-reasoner)")
            && err.message.includes("DEEPSEEK_API_KEY"),
    );

    env.DEEPSEEK_API_KEY = "sk-deepseek-ready";
    assert.doesNotThrow(() => Service.assertRouteReady(active, env, "PLURNK_MODEL"));
});
