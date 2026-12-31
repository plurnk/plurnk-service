import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseEnv } from "node:util";
import { compatibleProviderFromEnv } from "./compatibleProvider.ts";
import { instantiateProvider } from "./ProviderRegistry.ts";
import { UnsupportedEffortError, type AssistantMessageReplay } from "./types.ts";
import { requestBody, requestUrl } from "../../scripts/lib/test-fetch.ts";
import { ollamaProviderFromEnv } from "./ollama.ts";
import { type Effort } from "@plurnk/plurnk-contracts";

{
const env = {
    PLURNK_PROVIDERS_MAX_CONCURRENCY: "-1",
    PLURNK_PROVIDERS_LANE_BURST_MS: "300000",
    PLURNK_PROVIDERS_LANE_HANDOFF_MS: "15000",
    OPENAI_BASE_URL: "http://local.test/v1",
    PLURNK_PROVIDERS_FETCH_TIMEOUT_MS: "1000",
    PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS: "3000",
    PLURNK_PROVIDERS_EFFORT: "off",
    PLURNK_PROVIDERS_TEMPERATURE: "0.2",
    PLURNK_PROVIDERS_REPEAT_PENALTY: "1.15",
    PLURNK_PROVIDERS_FREQUENCY_PENALTY: "0",
    PLURNK_PROVIDERS_OUTPUT_BUDGET: "35%",
    PLURNK_PROVIDERS_OUTPUT_FLOOR: "10%",
    PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT: "512",
    PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
    PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
    PLURNK_PROVIDERS_CACHE_AFFINITY: "1",
    PLURNK_PROVIDERS_CACHE_WRITE_POLICY: "stable-system",
};

const streamedChatResponse = (content: string) => new Response([
    `data: ${JSON.stringify({
        id: "test-completion",
        object: "chat.completion.chunk",
        created: 1,
        model: "local",
        choices: [{ index: 0, delta: { content }, finish_reason: "stop" }],
    })}`,
    "data: [DONE]",
].join("\n\n"), { headers: { "content-type": "text/event-stream" } });

test.afterEach(() => mock.restoreAll());

test("{§provider-interface} repeated text and reasoning retain the provider finish and final usage", async (t) => {
    const defaults = parseEnv(await readFile(new URL("../.env.defaults", import.meta.url), "utf8"));
    for (const channel of ["content", "reasoning_content"] as const) {
        for (const finishReason of ["stop", "length"] as const) {
            await t.test(`{§provider-interface} ${channel}: ${finishReason}`, async () => {
                const repeated = "if app_configs is None:\n";
                const fragments = Array.from({ length: 40 }, (_, index) => `${repeated}    candidate_${index}()\n`);
                const chunk = (delta: Record<string, string>, finish: string | null = null) => `data: ${JSON.stringify({
                    id: "repeated-code", object: "chat.completion.chunk", created: 1, model: "local",
                    choices: [{ index: 0, delta, finish_reason: finish }],
                })}\n\n`;
                const usage = { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110,
                    completion_tokens_details: { reasoning_tokens: channel === "reasoning_content" ? 80 : 0 } };
                let requests = 0;
                let settled = 0;
                const observed: string[] = [];
                mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
                    if (requestUrl(input).endsWith("/models")) {
                        return Response.json({ data: [{ id: "local", n_ctx: 100_000 }] });
                    }
                    requests++;
                    return new Response(fragments.map((text) => chunk({ [channel]: text })).join("")
                        + chunk({ content: "final answer" }, finishReason)
                        + `data: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`,
                    { headers: { "content-type": "text/event-stream" } });
                });
                const provider = await compatibleProviderFromEnv({ ...defaults, ...env }, "local");
                const response = await provider.generate({
                    sessionId: "repeated-code", messages: [{ role: "user", content: "compare these candidates" }],
                    observeReasoning: (delta) => { observed.push(delta); },
                    observeRequest: async () => async () => { settled++; },
                });
                assert.equal(response.assistant.finishReason, finishReason);
                assert.equal(response.assistant.content, (channel === "content" ? fragments.join("") : "") + "final answer");
                assert.equal(response.assistant.reasoning ?? "", channel === "reasoning_content" ? fragments.join("") : "");
                assert.equal(observed.join(""), channel === "reasoning_content" ? fragments.join("") : "");
                assert.equal(requests, 1);
                assert.equal(settled, 1);
                assert.equal(response.accounting.length, 1);
                assert.equal(response.accounting[0]?.outcome, "response");
                assert.equal(response.accounting[0]?.usage?.inputTokens, 10);
                assert.equal(response.accounting[0]?.usage?.outputTokens, 100);
                assert.equal(response.accounting[0]?.usage?.outputTokenDetails?.reasoningTokens, usage.completion_tokens_details.reasoning_tokens);
            });
        }
    }
});

test("{§provider-sdk-boundary} an undifferentiated compatible endpoint receives no guessed prompt-cache field", async () => {
    let body: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input).endsWith("/models")) {
            return new Response(JSON.stringify({ data: [{ id: "local", n_ctx: 8192 }] }));
        }
        body = JSON.parse(requestBody(init)) as Record<string, unknown>;
        return streamedChatResponse("ok");
    });

    const provider = await compatibleProviderFromEnv(env, "local");
    await provider.generate({
        sessionId: "session-affinity",
        messages: [{ role: "user", content: "hello" }],
    });

    assert.equal("prompt_cache_key" in (body ?? {}), false);
});

test("{§provider-configuration} the server-wide DRY-off floor emits no DRY request fields", async () => {
    let body: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input).endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [{ id: "local", meta: { n_ctx: 8192 } }],
            }));
        }
        body = JSON.parse(requestBody(init)) as Record<string, unknown>;
        return streamedChatResponse("ok");
    });

    const provider = await compatibleProviderFromEnv({
        ...env,
        PLURNK_PROVIDERS_DRY_MULTIPLIER: "0",
        // Stale or independently supplied shape values cannot activate DRY.
        PLURNK_PROVIDERS_DRY_BASE: "1.75",
        PLURNK_PROVIDERS_DRY_ALLOWED_LENGTH: "32",
    }, "local");
    await provider.generate({
        sessionId: "session-dry-off",
        messages: [{ role: "user", content: "repeat exactly" }],
    });

    assert.equal(body?.repeat_penalty, 1.15);
    assert.equal("dry_multiplier" in (body ?? {}), false);
    assert.equal("dry_base" in (body ?? {}), false);
    assert.equal("dry_allowed_length" in (body ?? {}), false);
});

// {§provider-effort} What a llama-server rail admits, and what each admitted effort sends.
const TEMPLATE_EFFORTS: ReadonlyArray<{
    name: string;
    declared: Record<string, string>;
    effort: Effort;
    admits?: readonly Effort[];
    sends?: Record<string, unknown>;
    refused?: RegExp;
}> = [
    { name: "off, nothing declared", declared: {}, effort: "off", admits: ["off", "adaptive"], sends: { enable_thinking: false } },
    { name: "adaptive, nothing declared", declared: {}, effort: "adaptive", admits: ["off", "adaptive"], sends: { enable_thinking: true } },
    {
        name: "a fixed effort, nothing declared", declared: {}, effort: "medium",
        refused: /effort 'medium' is unsupported; supported efforts: off, adaptive\. Declare each effort the served chat template distinguishes: PLURNK_PROVIDERS_REASONING_EFFORTS=medium /,
    },
    {
        name: "a declared fixed effort", declared: { PLURNK_PROVIDERS_REASONING_EFFORTS: "low,medium,xhigh" }, effort: "medium",
        admits: ["off", "adaptive", "low", "medium", "xhigh"], sends: { enable_thinking: true, reasoning_effort: "medium" },
    },
    {
        name: "adaptive beside a declaration", declared: { PLURNK_PROVIDERS_REASONING_EFFORTS: "low" }, effort: "adaptive",
        admits: ["off", "adaptive", "low"], sends: { enable_thinking: true },
    },
    {
        name: "a fixed effort outside the declaration", declared: { PLURNK_PROVIDERS_REASONING_EFFORTS: "low,xhigh" }, effort: "high",
        refused: /effort 'high' is unsupported; supported efforts: off, adaptive, low, xhigh\./,
    },
    {
        name: "the provider-wide declaration", declared: { PLURNK_PROVIDERS_PROVIDER_OPENAI_REASONING_EFFORTS: "max" }, effort: "max",
        admits: ["off", "adaptive", "max"], sends: { enable_thinking: true, reasoning_effort: "max" },
    },
];

for (const row of TEMPLATE_EFFORTS) {
    test(`{§provider-effort} a llama-server rail, ${row.name}`, async () => {
        let sent: Record<string, unknown> | undefined;
        mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
            const url = requestUrl(input);
            if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "served.gguf", meta: { n_ctx: 8192 } }] }));
            if (url.endsWith("/props")) return new Response(JSON.stringify({ total_slots: 1 }));
            if (url.endsWith("/chat/completions")) {
                sent = JSON.parse(requestBody(init)) as Record<string, unknown>;
                return streamedChatResponse("ok");
            }
            throw new Error(`unexpected request ${url}`);
        });
        const configured = { ...env, ...row.declared, PLURNK_PROVIDERS_EFFORT: row.effort };
        if (row.refused !== undefined) {
            const refused = row.refused;
            await assert.rejects(compatibleProviderFromEnv(configured, "local"),
                (error: unknown) => error instanceof UnsupportedEffortError && refused.test(error.message));
            return;
        }
        const provider = await compatibleProviderFromEnv(configured, "local");
        assert.deepEqual(provider.supportedEfforts, row.admits, "the rail admits off, adaptive and what the operator declared");
        await provider.generate({ sessionId: "session-effort", messages: [{ role: "user", content: "hello" }] });
        assert.deepEqual(sent?.chat_template_kwargs, row.sends, "a fixed effort rides as the template's own variable");
    });
}

test("{§provider-effort} a compatible route without declared reasoning efforts refuses a fixed effort", async () => {
    mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "local", n_ctx: 8192 }] }));
        throw new Error(`unexpected request ${url}`);
    });
    await assert.rejects(
        compatibleProviderFromEnv({ ...env, PLURNK_PROVIDERS_EFFORT: "high" }, "local"),
        (error: unknown) => error instanceof UnsupportedEffortError
            && error.message.endsWith("effort 'high' is unsupported; supported efforts: off, adaptive. This route sends no fixed-effort control."),
    );
});

test("{§model-fact-resolution} {§provider-request-authority} detected llama-server measures the complete chat request through input_tokens", async () => {
    let countUrl: string | undefined;
    let countBody: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [{ id: "served.gguf", meta: { n_ctx: 8192 } }],
            }));
        }
        if (url.endsWith("/props")) {
            return new Response(JSON.stringify({ total_slots: 1 }));
        }
        if (url.endsWith("/chat/completions/input_tokens")) {
            countUrl = url;
            countBody = JSON.parse(requestBody(init)) as Record<string, unknown>;
            return new Response(JSON.stringify({ input_tokens: 37 }), {
                headers: { "content-type": "application/json" },
            });
        }
        throw new Error(`unexpected request ${url}`);
    });

    const provider = await compatibleProviderFromEnv(env, "local");
    const messages = [
        { role: "system" as const, content: "system slot" },
        { role: "user" as const, content: "漢漢漢" },
    ];
    assert.deepEqual(await provider.countPromptTokens(messages), {
        kind: "exact",
        tokens: 37,
        source: "llama-server:/v1/chat/completions/input_tokens",
    });
    assert.equal(countUrl, "http://local.test/v1/chat/completions/input_tokens");
    assert.deepEqual(countBody?.messages, messages, "measurement receives the exact dispatched message slots");
    assert.equal(countBody?.model, "local");
    assert.deepEqual(countBody?.chat_template_kwargs, { enable_thinking: false });
    assert.equal("tool_choice" in (countBody ?? {}), false);
    assert.equal(Array.isArray(countBody?.tools) && countBody.tools.length === 1, true);

    const directUrls: string[] = [];
    mock.restoreAll();
    mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = requestUrl(input);
        directUrls.push(url);
        if (url === "http://local.test/models") {
            return new Response(JSON.stringify({ data: [{ id: "served.gguf", meta: { n_ctx: 8192 } }] }));
        }
        if (url === "http://local.test/props") {
            return new Response(JSON.stringify({ total_slots: 1 }));
        }
        if (url === "http://local.test/tokenize") {
            return new Response(JSON.stringify({ tokens: [1, 2] }));
        }
        if (url === "http://local.test/v1/chat/completions/input_tokens") {
            return new Response(JSON.stringify({ input_tokens: 19 }));
        }
        throw new Error(`unexpected request ${url}`);
    });
    const directChatProvider = await compatibleProviderFromEnv(
        { ...env, OPENAI_BASE_URL: "http://local.test/chat/completions" },
        "local",
    );
    assert.deepEqual(await directChatProvider.tokenize!("hi"), [1, 2]);
    assert.deepEqual(await directChatProvider.countPromptTokens(messages), {
        kind: "exact",
        tokens: 19,
        source: "llama-server:/v1/chat/completions/input_tokens",
    });
    assert.deepEqual(directUrls, [
        "http://local.test/models",
        "http://local.test/props",
        "http://local.test/tokenize",
        "http://local.test/v1/chat/completions/input_tokens",
    ]);
});

test("{§model-fact-resolution} {§provider-inference-admission} {§provider-request-authority} detected llama-server bounds in-flight concurrency from total_slots while omitting id_slot across sessions", async () => {
    const sentBodies: Array<Record<string, unknown>> = [];
    const openStreams: Array<() => void> = [];
    let inFlight = 0;
    let peakInFlight = 0;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [{ id: "served.gguf", meta: { n_ctx: 32_768 } }],
            }));
        }
        if (url.endsWith("/props")) {
            return new Response(JSON.stringify({ total_slots: 2 }));
        }
        if (url.endsWith("/chat/completions/input_tokens")) {
            return new Response(JSON.stringify({ input_tokens: 16 }));
        }
        if (url.endsWith("/chat/completions")) {
            inFlight += 1;
            peakInFlight = Math.max(peakInFlight, inFlight);
            sentBodies.push(JSON.parse(requestBody(init)) as Record<string, unknown>);
            return new Response(new ReadableStream<Uint8Array>({
                start(controller) {
                    openStreams.push(() => {
                        inFlight -= 1;
                        controller.enqueue(new TextEncoder().encode(
                            `data: ${JSON.stringify({
                                id: "slot-router",
                                object: "chat.completion.chunk",
                                created: 1,
                                model: "served.gguf",
                                choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
                            })}\n\ndata: [DONE]\n\n`,
                        ));
                        controller.close();
                    });
                },
            }), { headers: { "content-type": "text/event-stream" } });
        }
        throw new Error(`unexpected request ${url}`);
    });

    const provider = await compatibleProviderFromEnv(env, "local");
    const runs = ["session-a", "session-b", "session-c"].map((sessionId) =>
        provider.generate({
            sessionId,
            messages: [{ role: "user", content: sessionId }],
            sampling: { id_slot: 0, temperature: 0.1 },
        }),
    );
    while (openStreams.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(peakInFlight, 2, "probed total_slots bounds in-flight requests per daemon");
    openStreams.shift()!();
    while (openStreams.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    while (openStreams.length > 0) {
        openStreams.shift()!();
    }
    await Promise.all(runs);
    assert.equal(sentBodies.length, 3);
    for (const body of sentBodies) {
        assert.equal("id_slot" in body, false, "llama-server routes omit client-side id_slot pins and strip sampling overrides");
        assert.equal(body.temperature, 0.1);
    }
});

test("{§provider-request-authority} detected llama-server and unprobed compatible routes project mcp on emission and omit tools on BARE", async () => {
    let llamaModelMeta = true;
    let sentChatBody: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [llamaModelMeta ? { id: "served.gguf", meta: { n_ctx: 8192 } } : { id: "local", n_ctx: 8192 }],
            }));
        }
        if (url.endsWith("/props")) return new Response(JSON.stringify({ total_slots: 1 }));
        if (url.endsWith("/chat/completions/input_tokens")) return new Response(JSON.stringify({ input_tokens: 12 }));
        if (url.endsWith("/chat/completions")) {
            sentChatBody = JSON.parse(requestBody(init)) as Record<string, unknown>;
            return streamedChatResponse("ok");
        }
        throw new Error(`unexpected request ${url}`);
    });

    const llamaProvider = await compatibleProviderFromEnv(env, "local");
    for (const callKind of ["emission", "bare"] as const) {
        await llamaProvider.generate({ sessionId: "llama-mcp", messages: [{ role: "user", content: "hi" }], callKind });
        assert.equal("tool_choice" in (sentChatBody ?? {}), false);
        assert.equal("tools" in (sentChatBody ?? {}), callKind === "emission");
    }

    llamaModelMeta = false;
    const genericProvider = await compatibleProviderFromEnv(env, "local");
    for (const callKind of ["emission", "bare"] as const) {
        await genericProvider.generate({ sessionId: "generic-mcp", messages: [{ role: "user", content: "hi" }], callKind });
        assert.equal("tool_choice" in (sentChatBody ?? {}), false);
        assert.equal("tools" in (sentChatBody ?? {}), callKind === "emission");
    }
});

test("{§provider-capacity-admission} a missing llama-server input-token endpoint degrades explicitly, never to a claimed bound", async () => {
    mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [{ id: "served.gguf", meta: { n_ctx: 8192 } }],
            }));
        }
        if (url.endsWith("/props")) return new Response(JSON.stringify({ total_slots: 1 }));
        if (url.endsWith("/chat/completions/input_tokens")) return new Response("missing", { status: 404 });
        throw new Error(`unexpected request ${url}`);
    });

    const provider = await compatibleProviderFromEnv(env, "local");
    assert.deepEqual(await provider.countPromptTokens([{ role: "user", content: "漢漢漢" }]), {
        kind: "estimate",
        tokens: 2,
        source: "heuristic:chars2",
        detail: "llama-server input-token endpoint returned HTTP 404",
    });
});

test("{§provider-monetary-evidence} {§provider-configuration} llama-server compatible route sends include_usage and settles reasoning breakdown and scalar cost overrides", async () => {
    let sentBody: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [{ id: "served.gguf", meta: { n_ctx: 40_960 } }],
            }));
        }
        if (url.endsWith("/props")) {
            return new Response(JSON.stringify({ total_slots: 1 }));
        }
        if (url.endsWith("/chat/completions/input_tokens")) {
            return new Response(JSON.stringify({ input_tokens: 1_000 }));
        }
        if (url.endsWith("/chat/completions")) {
            sentBody = JSON.parse(requestBody(init)) as Record<string, unknown>;
            const includeUsage = (sentBody.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
            const chunk = (delta: Record<string, string>, finish: string | null = null) =>
                `data: ${JSON.stringify({
                    id: "llama-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "served.gguf",
                    choices: [{ index: 0, delta, finish_reason: finish }],
                })}\n\n`;
            return new Response(
                chunk({ reasoning_content: "step 1 " })
                    + chunk({ reasoning_content: "step 2" })
                    + chunk({ content: "done" }, "stop")
                    + (includeUsage
                        ? `data: ${JSON.stringify({
                            id: "llama-1",
                            object: "chat.completion.chunk",
                            created: 1,
                            model: "served.gguf",
                            choices: [],
                            usage: {
                                prompt_tokens: 1_000,
                                completion_tokens: 10,
                                total_tokens: 1_010,
                            },
                            timings: {
                                cache_n: 400,
                                prompt_n: 600,
                                predicted_n: 10,
                            },
                        })}\n\n`
                        : "")
                    + "data: [DONE]\n\n",
                { headers: { "content-type": "text/event-stream" } },
            );
        }
        throw new Error(`unexpected request ${url}`);
    });

    await assert.rejects(
        () =>
            compatibleProviderFromEnv(
                {
                    ...env,
                    PLURNK_PROVIDERS_COST_INPUT: "0.28",
                },
                "local",
            ),
        /PLURNK_PROVIDERS_COST_INPUT and PLURNK_PROVIDERS_COST_OUTPUT must both be set/,
    );

    const provider = await compatibleProviderFromEnv(
        {
            ...env,
            PLURNK_PROVIDERS_EFFORT: "adaptive",
            PLURNK_PROVIDERS_COST_INPUT: "0.28",
            PLURNK_PROVIDERS_COST_OUTPUT: "0.42",
            PLURNK_PROVIDERS_COST_REASONING: "0.84",
            PLURNK_PROVIDERS_COST_CACHE_READ: "0.028",
            PLURNK_PROVIDERS_COST_CACHE_WRITE: "0.28",
        },
        "local",
    );
    const response = await provider.generate({
        sessionId: "llama-cost",
        messages: [{ role: "user", content: "solve" }],
    });

    assert.deepEqual(sentBody?.stream_options, { include_usage: true });
    assert.deepEqual(response.accounting[0]?.usage, {
        inputTokens: 1_000,
        outputTokens: 10,
        totalTokens: 1_010,
        inputTokenDetails: {
            noCacheTokens: 600,
            cacheReadTokens: 400,
            cacheWriteTokens: 0,
        },
        outputTokenDetails: {
            textTokens: 8,
            reasoningTokens: 2,
        },
    });
    assert.equal(response.accounting[0]?.cost.kind, "estimated");
    if (response.accounting[0]?.cost.kind === "estimated") {
        // 600 * 0.28/1M + 400 * 0.028/1M + 8 * 0.42/1M + 2 * 0.84/1M
        // = (168 + 11.2 + 3.36 + 1.68) / 1M = 184.24 / 1M = 0.00018424
        assert.equal(response.accounting[0].cost.amount.amount, "0.00018424");
    }
});

test("{§provider-monetary-evidence} {§provider-request-accounting} compatible stream normalization covers include_usage gate, timings-only fallback with reasoning_content, and unknown cost without rate overrides", async () => {
    let mode: "usage-only" | "timings-only" = "usage-only";
    let sentBody: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({
                data: [{ id: "served.gguf", meta: { n_ctx: 40_960 } }],
            }));
        }
        if (url.endsWith("/props")) {
            return new Response(JSON.stringify({ total_slots: 1 }));
        }
        if (url.endsWith("/chat/completions/input_tokens")) {
            return new Response(JSON.stringify({ input_tokens: 800 }));
        }
        if (url.endsWith("/chat/completions")) {
            sentBody = JSON.parse(requestBody(init)) as Record<string, unknown>;
            const includeUsage = (sentBody.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;
            const chunk = (delta: Record<string, string>, finish: string | null = null) =>
                `data: ${JSON.stringify({
                    id: "compat-stream",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "served.gguf",
                    choices: [{ index: 0, delta, finish_reason: finish }],
                })}\n\n`;
            const trailing = mode === "usage-only"
                ? (includeUsage
                    ? `data: ${JSON.stringify({
                        id: "compat-stream",
                        object: "chat.completion.chunk",
                        created: 1,
                        model: "served.gguf",
                        choices: [],
                        usage: {
                            prompt_tokens: 800,
                            completion_tokens: 12,
                            total_tokens: 812,
                            prompt_tokens_details: {
                                cached_tokens: 300,
                                cache_write_tokens: 0,
                            },
                        },
                    })}\n\n`
                    : "")
                : `data: ${JSON.stringify({
                    id: "compat-stream",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "served.gguf",
                    choices: [],
                    timings: {
                        cache_n: 250,
                        prompt_n: 550,
                        predicted_n: 9,
                    },
                })}\n\n`;
            return new Response(
                chunk({ reasoning_content: "think 1 " })
                    + chunk({ reasoning_content: "think 2 " })
                    + chunk({ reasoning_content: "think 3" })
                    + chunk({ content: "answer" }, "stop")
                    + trailing
                    + "data: [DONE]\n\n",
                { headers: { "content-type": "text/event-stream" } },
            );
        }
        throw new Error(`unexpected request ${url}`);
    });

    const provider = await compatibleProviderFromEnv(
        {
            ...env,
            PLURNK_PROVIDERS_EFFORT: "adaptive",
        },
        "local",
    );

    const withUsageChunk = await provider.generate({
        sessionId: "compat-usage-only",
        messages: [{ role: "user", content: "first" }],
    });
    assert.deepEqual(sentBody?.stream_options, { include_usage: true });
    assert.deepEqual(withUsageChunk.accounting[0]?.usage, {
        inputTokens: 800,
        outputTokens: 12,
        totalTokens: 812,
        inputTokenDetails: {
            noCacheTokens: 500,
            cacheReadTokens: 300,
            cacheWriteTokens: 0,
        },
    });
    assert.equal(withUsageChunk.accounting[0]?.cost.kind, "unknown");

    mode = "timings-only";
    const withTimingsFallback = await provider.generate({
        sessionId: "compat-timings-only",
        messages: [{ role: "user", content: "second" }],
    });
    assert.deepEqual(withTimingsFallback.accounting[0]?.usage, {
        inputTokens: 800,
        outputTokens: 9,
        totalTokens: 809,
        inputTokenDetails: {
            noCacheTokens: 550,
            cacheReadTokens: 250,
            cacheWriteTokens: 0,
        },
        outputTokenDetails: {
            textTokens: 6,
            reasoningTokens: 3,
        },
    });
    assert.equal(withTimingsFallback.accounting[0]?.cost.kind, "unknown");
});
}

{
const env = Object.freeze({
    PLURNK_PROVIDERS_MAX_CONCURRENCY: "-1",
    PLURNK_PROVIDERS_LANE_BURST_MS: "300000",
    PLURNK_PROVIDERS_LANE_HANDOFF_MS: "15000",
    PLURNK_PROVIDERS_FETCH_TIMEOUT_MS: "1000",
    PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS: "3000",
    PLURNK_PROVIDERS_EFFORT: "off",
    PLURNK_PROVIDERS_TEMPERATURE: "0.2",
    PLURNK_PROVIDERS_REPEAT_PENALTY: "1.15",
    PLURNK_PROVIDERS_FREQUENCY_PENALTY: "0",
    PLURNK_PROVIDERS_OUTPUT_BUDGET: "35%",
    PLURNK_PROVIDERS_OUTPUT_FLOOR: "10%",
    PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT: "512",
    PLURNK_PROVIDERS_CACHE_AFFINITY: "1",
    PLURNK_PROVIDERS_CACHE_WRITE_POLICY: "stable-system",
});

test.afterEach(() => mock.restoreAll());

// {§model-fact-resolution}
test("{§model-fact-resolution} #126: Ollama always probes model physics and applies an operator context-window ceiling", async () => {
    const calls: string[] = [];
    mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        calls.push(requestUrl(input));
        return new Response(JSON.stringify({
            model_info: { "qwen.context_length": 32_768 },
        }));
    });

    const windows: Array<number | null> = [];
    for (const operatorCap of [undefined, "8192", "65536"] as const) {
        const provider = await ollamaProviderFromEnv({
            ...env,
            ...(operatorCap === undefined ? {} : { PLURNK_PROVIDERS_CONTEXT_WINDOW: operatorCap }),
        }, "qwen2.5-coder", { baseUrl: "http://ollama.test:11434/v1" });
        windows.push(provider.contextWindow);
    }

    assert.deepEqual(windows, [32_768, 8_192, 32_768]);
    assert.deepEqual(calls, Array.from({ length: 3 }, () => "http://ollama.test:11434/api/show"));
});

test("{§model-fact-resolution} #126: an operator ceiling does not hide an Ollama probe HTTP failure", async () => {
    mock.method(globalThis, "fetch", async () => new Response(null, { status: 503 }));
    await assert.rejects(
        () => ollamaProviderFromEnv({
            ...env,
            PLURNK_PROVIDERS_CONTEXT_WINDOW: "8192",
        }, "qwen2.5-coder", { baseUrl: "http://ollama.test:11434" }),
        /ollama provider: \/api\/show returned 503/,
    );
});

test("{§model-fact-resolution} #126: an operator ceiling does not hide a missing Ollama model fact", async () => {
    mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ model_info: {} })));
    await assert.rejects(
        () => ollamaProviderFromEnv({
            ...env,
            PLURNK_PROVIDERS_CONTEXT_WINDOW: "8192",
        }, "qwen2.5-coder", { baseUrl: "http://ollama.test:11434" }),
        /ollama provider: \/api\/show has no \*\.context_length key for "qwen2\.5-coder"/,
    );
});

test("{§provider-configuration} {§model-fact-resolution} {§provider-effort} custom PLURNK_PROVIDERS_PROVIDER_<ID> llama-server and compatible declarations isolate credentials from cloud openai/* and probe /models, /props, /tokenize, and /input_tokens (#1596)", async () => {
    const seenRequests: Array<{ readonly url: string; readonly auth: string | null; readonly body?: Record<string, unknown> }> = [];
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        const auth = new Headers(input instanceof Request ? input.headers : init?.headers).get("Authorization");
        const rawBody = init?.body !== undefined ? requestBody(init) : "";
        const parsedBody = rawBody.length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : undefined;
        seenRequests.push({ url, auth, ...(parsedBody === undefined ? {} : { body: parsedBody }) });

        if (url === "http://rtx.internal:11435/v1/models") {
            return Response.json({ data: [{ id: "qwen3-coder.gguf", meta: { n_ctx: 32_768 } }] });
        }
        if (url === "http://rtx.internal:11435/props") {
            return Response.json({ total_slots: 2, eos_token: "<|im_end|>" });
        }
        if (url === "http://rtx.internal:11435/tokenize") {
            return Response.json({ tokens: [10, 20, 30] });
        }
        if (url === "http://rtx.internal:11435/v1/chat/completions/input_tokens") {
            return Response.json({ input_tokens: 42 });
        }
        if (url === "http://rtx.internal:11435/v1/chat/completions") {
            return new Response([
                `data: ${JSON.stringify({
                    id: "rtx-chat",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3-coder.gguf",
                    choices: [{ index: 0, delta: { content: "rtx-ok<|im_end|>" }, finish_reason: "stop" }],
                })}`,
                "data: [DONE]",
            ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
        }

        if (url === "http://127.0.0.1:18080/v1/models") {
            return Response.json({ data: [{ id: "localbox.gguf", meta: { n_ctx: 16_384 } }] });
        }
        if (url === "http://127.0.0.1:18080/props") {
            return Response.json({ total_slots: 1 });
        }
        if (url === "http://127.0.0.1:18080/v1/chat/completions") {
            return new Response([
                `data: ${JSON.stringify({
                    id: "localbox-chat",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "localbox.gguf",
                    choices: [{ index: 0, delta: { content: "localbox-ok" }, finish_reason: "stop" }],
                })}`,
                "data: [DONE]",
            ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
        }

        if (url === "https://cloud.openai.test/v1/chat/completions") {
            return new Response([
                `data: ${JSON.stringify({
                    id: "cloud-chat",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "gpt-4.1-mini",
                    choices: [{ index: 0, delta: { content: "cloud-ok" }, finish_reason: "stop" }],
                })}`,
                "data: [DONE]",
            ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
        }

        throw new Error(`unexpected request ${url}`);
    });

    const sharedEnv: NodeJS.ProcessEnv = {
        ...env,
        OPENAI_API_KEY: "sk-cloud-openai-secret",
        OPENAI_BASE_URL: "https://cloud.openai.test/v1",
        PLURNK_PROVIDERS_PROVIDER_RTX_ADAPTER: "llama-server",
        PLURNK_PROVIDERS_PROVIDER_RTX_BASE_URL: "http://rtx.internal:11435",
        PLURNK_PROVIDERS_PROVIDER_RTX_API_KEY_ENV: "RTX_BEARER_TOKEN",
        PLURNK_PROVIDERS_PROVIDER_RTX_REASONING_EFFORTS: "low,high",
        RTX_BEARER_TOKEN: "rtx-gateway-secret",
        PLURNK_PROVIDERS_CONTEXT_WINDOW_rtx: "16384",
        PLURNK_PROVIDERS_EFFORT_rtx: "high",
        PLURNK_PROVIDERS_PROVIDER_LOCALBOX_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_LOCALBOX_BASE_URL: "http://127.0.0.1:18080/v1",
    };

    // 1. Missing declared custom credential fails before any network probe.
    const envMissingKey = { ...sharedEnv };
    delete envMissingKey.RTX_BEARER_TOKEN;
    await assert.rejects(
        () => instantiateProvider("rtx", envMissingKey, "qwen3-coder", async () => ({}), async () => ({ registry: new Map() }), undefined, "rtx"),
        /rtx provider: RTX_BEARER_TOKEN must be set/u,
    );
    assert.equal(seenRequests.length, 0, "missing custom credential fails before probing /models");

    // 2. Authenticated custom llama-server provider uses RTX_BEARER_TOKEN across all 5 endpoints, caps contextWindow, strips eos_token, and sends template effort.
    const rtxProvider = await instantiateProvider(
        "rtx",
        sharedEnv,
        "qwen3-coder",
        async () => ({}),
        async () => ({ registry: new Map() }),
        undefined,
        "rtx",
    );
    assert.equal(rtxProvider.contextWindow, 16_384);
    assert.equal(rtxProvider.servedModel, "qwen3-coder.gguf");
    assert.deepEqual(rtxProvider.supportedEfforts, ["off", "adaptive", "low", "high"]);
    assert.deepEqual(await rtxProvider.tokenize!("hello"), [10, 20, 30]);
    assert.deepEqual(await rtxProvider.countPromptTokens([{ role: "user", content: "hi" }]), {
        kind: "exact",
        tokens: 42,
        source: "llama-server:/v1/chat/completions/input_tokens",
    });
    const rtxResp = await rtxProvider.generate({
        sessionId: "rtx-sess",
        messages: [{ role: "user", content: "solve" }],
    });
    assert.equal(rtxResp.assistant.content, "rtx-ok");

    const rtxSeen = seenRequests.filter((r) => r.url.startsWith("http://rtx.internal:11435"));
    assert.deepEqual(
        rtxSeen.map((r) => r.url),
        [
            "http://rtx.internal:11435/v1/models",
            "http://rtx.internal:11435/props",
            "http://rtx.internal:11435/tokenize",
            "http://rtx.internal:11435/v1/chat/completions/input_tokens",
            "http://rtx.internal:11435/v1/chat/completions/input_tokens",
            "http://rtx.internal:11435/v1/chat/completions",
        ],
    );
    for (const req of rtxSeen) {
        assert.equal(req.auth, "Bearer rtx-gateway-secret", `isolated RTX auth on ${req.url}`);
    }
    assert.deepEqual(rtxSeen.at(-1)?.body?.chat_template_kwargs, {
        enable_thinking: true,
        reasoning_effort: "high",
    });

    // 3. Unauthenticated custom openai-compatible provider auto-detects llama-server without bleeding OPENAI_API_KEY.
    const localboxProvider = await instantiateProvider(
        "localbox",
        sharedEnv,
        "qwen-local",
        async () => ({}),
        async () => ({ registry: new Map() }),
    );
    assert.equal(localboxProvider.contextWindow, 16_384);
    assert.equal(localboxProvider.servedModel, "localbox.gguf");
    const localboxResp = await localboxProvider.generate({
        sessionId: "localbox-sess",
        messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(localboxResp.assistant.content, "localbox-ok");
    const localboxSeen = seenRequests.filter((r) => r.url.startsWith("http://127.0.0.1:18080"));
    assert.ok(localboxSeen.length >= 3);
    for (const req of localboxSeen) {
        assert.equal(req.auth, null, `zero OPENAI_API_KEY bleed on ${req.url}`);
    }

    // 4. Cloud openai/gpt-4.1-mini coexists in the exact same env with its own OPENAI_API_KEY and OPENAI_BASE_URL.
    const cloudOpenAi = await instantiateProvider(
        "openai",
        sharedEnv,
        "gpt-4.1-mini",
        async () => ({}),
        async () => ({ registry: new Map() }),
    );
    const cloudResp = await cloudOpenAi.generate({
        sessionId: "cloud-sess",
        messages: [{ role: "user", content: "hi cloud" }],
    });
    assert.equal(cloudResp.assistant.content, "cloud-ok");
    const cloudSeen = seenRequests.filter((r) => r.url.startsWith("https://cloud.openai.test"));
    assert.equal(cloudSeen.length, 1);
    assert.equal(cloudSeen[0]?.auth, "Bearer sk-cloud-openai-secret");
});

test("{§model-fact-resolution} {§provider-configuration} {§provider-interface} compatible and llama-server routes probe inputModalities from /models and /props and honor PLURNK_PROVIDERS_INPUT_MODALITIES overrides (#1692)", async () => {
    let modelsPayload: unknown = {
        data: [{
            id: "vlm-local",
            context_length: 32_768,
            architecture: { input_modalities: ["text", "image"] },
        }],
    };
    let propsPayload: unknown = {
        total_slots: 2,
        modalities: { vision: true, audio: true },
    };

    mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) return Response.json(modelsPayload);
        if (url.endsWith("/props")) return Response.json(propsPayload);
        throw new Error(`unexpected request ${url}`);
    });

    const probeEnv = {
        ...env,
        OPENAI_BASE_URL: "http://local.test/v1",
        PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
        PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
    };

    // 1. OpenAI-compatible /v1/models architecture.input_modalities
    const compatVlm = await compatibleProviderFromEnv(probeEnv, "vlm-local");
    assert.deepEqual([...compatVlm.inputModalities], ["image"]);

    // 2. /v1/models modalities.input normalizing "vision" -> "image"
    modelsPayload = {
        data: [{
            id: "vlm-gateway",
            max_model_len: 65_536,
            modalities: { input: ["text", "vision", "audio", "pdf"] },
        }],
    };
    const gatewayVlm = await compatibleProviderFromEnv(probeEnv, "vlm-gateway");
    assert.deepEqual([...gatewayVlm.inputModalities], ["image", "audio", "pdf"]);

    // 3. llama-server /props modalities: { vision: true, audio: true }
    modelsPayload = {
        data: [{
            id: "qwen-vl.gguf",
            meta: { n_ctx: 32_768 },
        }],
    };
    const llamaMmproj = await compatibleProviderFromEnv(probeEnv, "qwen-vl.gguf");
    assert.deepEqual([...llamaMmproj.inputModalities], ["image", "audio"]);

    propsPayload = { total_slots: 1, modalities: { vision: true, audio: false } };
    const llamaVisionOnly = await compatibleProviderFromEnv(probeEnv, "qwen-vl.gguf");
    assert.deepEqual([...llamaVisionOnly.inputModalities], ["image"]);

    // 4. Explicit PLURNK_PROVIDERS_INPUT_MODALITIES (including "none", alias scoping, and provider scoping) overrides probed metadata
    const forcedNone = await compatibleProviderFromEnv(
        { ...probeEnv, PLURNK_PROVIDERS_INPUT_MODALITIES: "none" },
        "qwen-vl.gguf",
    );
    assert.deepEqual([...forcedNone.inputModalities], []);

    const aliasScoped = await instantiateProvider(
        "openai",
        {
            ...probeEnv,
            PLURNK_PROVIDERS_INPUT_MODALITIES_vlmbox: "vision, pdf",
        },
        "text-only-row",
        async () => ({}),
        async () => ({ registry: new Map() }),
        "http://local.test/v1",
        "vlmbox",
    );
    assert.deepEqual([...aliasScoped.inputModalities], ["image", "pdf"]);

    const providerScoped = await compatibleProviderFromEnv(
        {
            ...probeEnv,
            PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_ACME_BASE_URL: "http://local.test/v1",
            PLURNK_PROVIDERS_PROVIDER_ACME_INPUT_MODALITIES: "audio,video",
        },
        "acme-model",
        undefined,
        "acme",
    );
    assert.deepEqual([...providerScoped.inputModalities], ["audio", "video"]);

    // 5. Malformed declarations fail closed
    await assert.rejects(
        () => compatibleProviderFromEnv({ ...probeEnv, PLURNK_PROVIDERS_INPUT_MODALITIES: "smell" }, "qwen-vl.gguf"),
        /PLURNK_PROVIDERS_INPUT_MODALITIES has invalid value "smell"; declarable input modalities: none, image, pdf, audio, video/u,
    );
    await assert.rejects(
        () => compatibleProviderFromEnv({ ...probeEnv, PLURNK_PROVIDERS_INPUT_MODALITIES: "none,image" }, "qwen-vl.gguf"),
        /cannot combine "none" with input modalities/u,
    );
});

test("{§model-fact-resolution} {§provider-capacity-admission} PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS caps uncataloged output budgets and admits whole-window physical caps", async () => {
    const defaults = parseEnv(await readFile(new URL("../.env.defaults", import.meta.url), "utf8"));
    const baseEnv = {
        ...defaults,
        OPENAI_BASE_URL: "http://local.test/v1",
        PLURNK_PROVIDERS_EFFORT: "off",
        PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
        PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
        PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    };
    let sentBody: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input).endsWith("/models")) {
            return Response.json({ data: [{ id: "glm-custom", n_ctx: 1_048_576 }] });
        }
        sentBody = JSON.parse(requestBody(init)) as Record<string, unknown>;
        return new Response([
            `data: ${JSON.stringify({
                id: "test-completion",
                object: "chat.completion.chunk",
                created: 1,
                model: "glm-custom",
                choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
            })}`,
            "data: [DONE]",
        ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    });

    const capped = await compatibleProviderFromEnv(
        { ...baseEnv, PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS: "131072" },
        "glm-custom",
    );
    assert.equal(capped.contextWindow, 1_048_576);
    assert.equal(capped.maxOutputTokens, 131_072);
    assert.equal(capped.outputBudget, 131_072);
    await capped.generate({
        sessionId: "max-out-cap",
        messages: [{ role: "user", content: "hello" }],
    });
    assert.equal(sentBody?.max_tokens, 131_072);

    const wholeWindow = await compatibleProviderFromEnv(
        {
            ...baseEnv,
            PLURNK_PROVIDERS_CONTEXT_WINDOW: "262144",
            PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS: "262144",
        },
        "glm-custom",
    );
    assert.equal(wholeWindow.contextWindow, 262_144);
    assert.equal(wholeWindow.maxOutputTokens, 262_144);
    assert.equal(wholeWindow.outputBudget, Math.round(262_144 * 0.35));
});

test("{§provider-sdk-boundary} custom openai-compatible proxies replay reasoning_content on DeepSeek zero-thought tool turns and tool_stream on Z.ai without disabling adaptive thinking", async () => {
    const defaults = parseEnv(await readFile(new URL("../.env.defaults", import.meta.url), "utf8"));
    const bodies: Array<Record<string, unknown>> = [];
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        if (requestUrl(input).endsWith("/models")) {
            return Response.json({ data: [{ id: "proxied", n_ctx: 131_072 }] });
        }
        bodies.push(JSON.parse(requestBody(init)) as Record<string, unknown>);
        return new Response([
            `data: ${JSON.stringify({
                id: "proxy-completion",
                object: "chat.completion.chunk",
                created: 1,
                model: "proxied",
                choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }],
            })}`,
            "data: [DONE]",
        ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    });

    const deepseekProxy = await compatibleProviderFromEnv(
        {
            ...defaults,
            PLURNK_PROVIDERS_PROVIDER_HLB_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_HLB_BASE_URL: "http://127.0.0.1:8787/v1",
            PLURNK_PROVIDERS_EFFORT: "adaptive",
            PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
            PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        },
        "deepseek-ai/DeepSeek-V4.1-Flash:deepinfra",
        undefined,
        "hlb",
    );
    await deepseekProxy.generate({
        sessionId: "ds-proxy-session",
        messages: [
            { role: "user", content: "Read README.md" },
            {
                role: "assistant",
                content: "",
                toolCalls: [
                    {
                        id: "call_1",
                        name: "mcp",
                        arguments: { server: "plurnk", tool: "read", arguments: { path: "README.md" } },
                    },
                ],
            },
            { role: "tool", toolCallId: "call_1", toolName: "mcp", content: "### log:///1/1/1/read\nok" },
            { role: "user", content: "Summarize it." },
        ],
    });
    const dsBody = bodies[0];
    assert.ok(dsBody);
    const dsMessages = dsBody.messages as Array<Record<string, unknown>>;
    const replayedAssistant = dsMessages.find((m) => m.role === "assistant");
    assert.equal(replayedAssistant?.reasoning_content, "");
    assert.notDeepEqual(dsBody.thinking, { type: "disabled" });

    const zaiProxy = await compatibleProviderFromEnv(
        {
            ...defaults,
            PLURNK_PROVIDERS_PROVIDER_HLB_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_HLB_BASE_URL: "http://127.0.0.1:8787/v1",
            PLURNK_PROVIDERS_EFFORT: "adaptive",
            PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
            PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        },
        "zai-org/GLM-5.3-Flash:zai-org",
        undefined,
        "hlb",
    );
    await zaiProxy.generate({
        sessionId: "zai-proxy-session",
        messages: [{ role: "user", content: "Hello" }],
    });
    const zaiBody = bodies[1];
    assert.ok(zaiBody);
    assert.equal(zaiBody.tool_stream, true);
    assert.notDeepEqual(zaiBody.thinking, { type: "disabled" });
});

test("{§provider-effort} {§provider-request-authority}: non-llama-server compatibleProvider honors PLURNK_PROVIDERS_REASONING_EFFORTS across off, fixed efforts, and adaptive fallback without llama.cpp or think fields (#1843)", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) {
            return new Response(
                JSON.stringify({
                    data: [{ id: "thinkingmachines/Inkling-2-Mini@deepinfra", max_model_len: 131_072 }],
                }),
                { headers: { "content-type": "application/json" } },
            );
        }
        assert.ok(url.endsWith("/chat/completions"), `unexpected fetch url: ${url}`);
        bodies.push(JSON.parse(requestBody(init)) as Record<string, unknown>);
        return new Response(
            [
                `data: ${JSON.stringify({
                    id: "chatcmpl-1843",
                    object: "chat.completion.chunk",
                    choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
                })}`,
                "data: [DONE]",
            ].join("\n\n"),
            { headers: { "content-type": "text/event-stream" } },
        );
    });

    const defaults = parseEnv(await readFile(new URL("../.env.defaults", import.meta.url), "utf8"));
    const baseEnv: NodeJS.ProcessEnv = {
        ...defaults,
        PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
        PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
        PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    };
    const baseUrl = "http://127.0.0.1:8899/v1";
    const model = "thinkingmachines/Inkling-2-Mini@deepinfra";

    // Undeclared fixed effort still rejects cleanly when REASONING_EFFORTS omits it
    await assert.rejects(
        () =>
            compatibleProviderFromEnv(
                {
                    ...baseEnv,
                    PLURNK_PROVIDERS_REASONING_EFFORTS: "low,high",
                    PLURNK_PROVIDERS_EFFORT: "xhigh",
                },
                model,
                baseUrl,
            ),
        (err: unknown) => err instanceof UnsupportedEffortError,
    );

    const cases: ReadonlyArray<{
        readonly label: string;
        readonly efforts: string;
        readonly effort: string;
        readonly fallback?: string;
        readonly expectedEffort: string | undefined;
        readonly expectedSupported: readonly string[];
    }> = [
        {
            label: "fixed low",
            efforts: "low,high,max",
            effort: "low",
            expectedEffort: "low",
            expectedSupported: ["off", "adaptive", "low", "high", "max"],
        },
        {
            label: "fixed max",
            efforts: "low,high,max",
            effort: "max",
            expectedEffort: "max",
            expectedSupported: ["off", "adaptive", "low", "high", "max"],
        },
        {
            label: "off without none declared omits reasoning_effort",
            efforts: "low,high",
            effort: "off",
            expectedEffort: undefined,
            expectedSupported: ["off", "adaptive", "low", "high"],
        },
        {
            label: "off with none declared sends reasoning_effort=none",
            efforts: "none,low,high",
            effort: "off",
            expectedEffort: "none",
            expectedSupported: ["off", "adaptive", "low", "high"],
        },
        {
            label: "adaptive with supported fallback sends fallback",
            efforts: "low,high",
            effort: "adaptive",
            fallback: "high",
            expectedEffort: "high",
            expectedSupported: ["off", "adaptive", "low", "high"],
        },
        {
            label: "adaptive with empty or unsupported fallback omits reasoning_effort",
            efforts: "low,medium",
            effort: "adaptive",
            fallback: "high",
            expectedEffort: undefined,
            expectedSupported: ["off", "adaptive", "low", "medium"],
        },
    ];

    for (const c of cases) {
        const p = await compatibleProviderFromEnv(
            {
                ...baseEnv,
                PLURNK_PROVIDERS_REASONING_EFFORTS: c.efforts,
                PLURNK_PROVIDERS_EFFORT: c.effort,
                ...(c.fallback !== undefined ? { PLURNK_PROVIDERS_EFFORT_FALLBACK: c.fallback } : {}),
            },
            model,
            baseUrl,
        );
        assert.deepEqual(p.supportedEfforts, c.expectedSupported, c.label);
        bodies.length = 0;
        await p.generate({
            sessionId: `sess-1843-${c.effort}`,
            messages: [{ role: "user", content: "Solve" }],
        });
        const wire = bodies[0];
        assert.ok(wire, c.label);
        assert.equal(wire.reasoning_effort, c.expectedEffort, c.label);
        assert.equal(wire.chat_template_kwargs, undefined, `${c.label}: must not emit llama.cpp chat_template_kwargs`);
        assert.equal(wire.think, undefined, `${c.label}: must not emit ollama think field`);
    }
});

test("{§provider-effort} {§provider-request-authority} {§model-fact-resolution} BYO openai-compatible omits stray think:true, replays interleaved reasoning_content across tool turns, guards multi-row /v1/models, and falls back to offline canonical limits without pricing (#1856)", async () => {
    const defaults = parseEnv(await readFile(new URL("../.env.defaults", import.meta.url), "utf8"));
    const sentBodies: Array<Record<string, unknown>> = [];
    const seenUrls: string[] = [];
    let turn = 0;

    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        seenUrls.push(url);
        if (url === "http://127.0.0.1:8787/v1/models") {
            return Response.json({
                data: [
                    { id: "unrelated-tiny", context_length: 4096, modalities: { input: ["text"] } },
                    { id: "Qwen/Qwen3-VL-Plus-FP8", object: "model", top_provider: { max_completion_tokens: 16_384 } },
                    { id: "moonshotai/kimi-k2.6", context_length: 262_144 },
                ],
            });
        }
        assert.equal(url, "http://127.0.0.1:8787/v1/chat/completions");
        sentBodies.push(JSON.parse(requestBody(init)) as Record<string, unknown>);
        turn += 1;
        if (turn === 1) {
            return new Response([
                `data: ${JSON.stringify({
                    id: "kimi-t1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "moonshotai/Kimi-K2.6",
                    choices: [{
                        index: 0,
                        delta: {
                            reasoning_content: "First inspect README.md before answering.",
                            tool_calls: [{
                                index: 0,
                                id: "call_t1",
                                type: "function",
                                function: {
                                    name: "mcp",
                                    arguments: JSON.stringify({ server: "plurnk", tool: "read", arguments: { path: "README.md" } }),
                                },
                            }],
                        },
                        finish_reason: "tool_calls",
                    }],
                    usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
                })}`,
                "data: [DONE]",
            ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
        }
        return new Response([
            `data: ${JSON.stringify({
                id: "kimi-t2",
                object: "chat.completion.chunk",
                created: 2,
                model: "moonshotai/Kimi-K2.6",
                choices: [{ index: 0, delta: { content: "Done." }, finish_reason: "stop" }],
                usage: { prompt_tokens: 150, completion_tokens: 10, total_tokens: 160 },
            })}`,
            "data: [DONE]",
        ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    });

    // 1a. Custom BASE_URL-only declaration with explicit CONTEXT_WINDOW constructs synchronously with zero /v1/models probes,
    // normalizes bare origin URLs to /v1/chat/completions, and emits zero `think` / `chat_template_kwargs` / `reasoning_effort`.
    const explicitWindowKimi = await instantiateProvider(
        "byovllm",
        {
            ...defaults,
            PLURNK_PROVIDERS_PROVIDER_BYOVLLM_BASE_URL: "http://127.0.0.1:8787",
            PLURNK_PROVIDERS_CONTEXT_WINDOW: "131072",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        },
        "moonshotai/Kimi-K2.6:fastest",
        async () => ({}),
        async () => ({ registry: new Map() }),
    );
    assert.equal(explicitWindowKimi.contextWindow, 131_072);
    assert.equal(seenUrls.length, 0, "explicit PLURNK_PROVIDERS_CONTEXT_WINDOW avoids unsolicited GET /v1/models probes");

    // 1b. Without CONTEXT_WINDOW, custom BASE_URL-only declaration routes via compatibleProviderFromEnv (/v1 normalized + /v1/models probed).
    const kimiProvider = await instantiateProvider(
        "byovllm",
        {
            ...defaults,
            PLURNK_PROVIDERS_PROVIDER_BYOVLLM_BASE_URL: "http://127.0.0.1:8787",
            PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
            PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        },
        "moonshotai/Kimi-K2.6:fastest",
        async () => ({}),
        async () => ({ registry: new Map() }),
    );
    assert.equal(kimiProvider.contextWindow, 262_144);
    assert.equal(kimiProvider.servedModel, "moonshotai/kimi-k2.6", "matches case-insensitive baseId instead of rows[0]");

    const r1 = await kimiProvider.generate({
        sessionId: "byo-kimi-loop",
        messages: [{ role: "user", content: "Inspect README.md" }],
    });
    assert.equal(sentBodies[0]?.think, undefined, "must never inject Ollama think:true on BYO openai-compatible");
    assert.equal(sentBodies[0]?.chat_template_kwargs, undefined);
    assert.equal(sentBodies[0]?.reasoning_effort, undefined);

    const r1Wire = (r1.assistantRaw as { wire?: { replay?: AssistantMessageReplay } }).wire;
    assert.deepEqual(r1Wire?.replay?.thinking, [
        { thinking: "First inspect README.md before answering.", thinkingSignature: "reasoning_content" },
    ]);

    // Turn 2 replays Turn 1's reasoning_content verbatim on same-model turns, and zero-thought Kimi turns emit reasoning_content: "".
    await kimiProvider.generate({
        sessionId: "byo-kimi-loop",
        messages: [
            { role: "user", content: "Inspect README.md" },
            {
                role: "assistant",
                content: "",
                replay: r1Wire?.replay,
                toolCalls: [
                    { id: "call_t1", name: "mcp", arguments: { server: "plurnk", tool: "read", arguments: { path: "README.md" } } },
                ],
            },
            { role: "tool", toolCallId: "call_t1", toolName: "mcp", content: "ok" },
            {
                role: "assistant",
                content: "",
                toolCalls: [
                    { id: "call_t2", name: "mcp", arguments: { server: "plurnk", tool: "read", arguments: { path: "SPEC.md" } } },
                ],
            },
            { role: "tool", toolCallId: "call_t2", toolName: "mcp", content: "spec ok" },
        ],
    });
    const t2Messages = sentBodies[1]?.messages;
    assert.ok(Array.isArray(t2Messages));
    const t2Assistants = (t2Messages as Array<Record<string, unknown>>).filter((m) => m.role === "assistant");
    assert.equal(t2Assistants.length, 2);
    assert.equal(t2Assistants[0]?.reasoning_content, "First inspect README.md before answering.");
    assert.equal(t2Assistants[1]?.reasoning_content, "");

    // 2. Minimal /v1/models row probes top_provider.max_completion_tokens and falls back to offline canonical context & vision modality (never pricing).
    const qwenProvider = await compatibleProviderFromEnv(
        {
            ...defaults,
            PLURNK_PROVIDERS_PROVIDER_BYOVLLM_BASE_URL: "http://127.0.0.1:8787",
            PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
            PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        },
        "Qwen/Qwen3-VL-Plus-FP8",
        undefined,
        "byovllm",
    );
    assert.ok((qwenProvider.contextWindow ?? 0) > 4096, "canonical stem fallback supplies contextWindow instead of rows[0]");
    assert.equal(qwenProvider.maxOutputTokens, 16_384, "probed top_provider.max_completion_tokens is honored");
    assert.ok(qwenProvider.inputModalities.has("image"), "canonical stem fallback supplies vision inputModality");
    const qwenRes = await qwenProvider.generate({
        sessionId: "byo-qwen-cost",
        messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(qwenRes.accounting[0]?.cost.kind, "unknown", "offline canonical fallback never borrows cloud pricing");

    // 3. Uncataloged model absent from multi-row /v1/models does NOT steal rows[0].
    const unknownMultiRow = await compatibleProviderFromEnv(
        {
            ...defaults,
            PLURNK_PROVIDERS_PROVIDER_BYOVLLM_BASE_URL: "http://127.0.0.1:8787",
            PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
            PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
            PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        },
        "completely-unknown-custom-weights",
        undefined,
        "byovllm",
    );
    assert.equal(unknownMultiRow.contextWindow, null);
    assert.ok(seenUrls.includes("http://127.0.0.1:8787/v1/models"));
});

test("{§model-fact-resolution} {§provider-effort} {§provider-monetary-evidence} Ollama /api/show capabilities wire vision and thinking controls, and PLURNK_PROVIDERS_PROVIDER_<ID>_COST_* overrides x-litellm-response-cost (#1863)", async () => {
    const defaults = parseEnv(await readFile(new URL("../.env.defaults", import.meta.url), "utf8"));
    let showCapabilities: string[] = ["completion", "tools", "vision", "thinking"];
    const ollamaBodies: Array<Record<string, unknown>> = [];

    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url === "http://127.0.0.1:11434/api/show") {
            return Response.json({
                model_info: { "qwen3.context_length": 65_536 },
                capabilities: showCapabilities,
            });
        }
        if (url === "http://127.0.0.1:11434/v1/chat/completions") {
            ollamaBodies.push(JSON.parse(requestBody(init)) as Record<string, unknown>);
            return new Response([
                `data: ${JSON.stringify({
                    id: "ollama-cmpl",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "qwen3-vl:30b",
                    choices: [{ index: 0, delta: { content: "ollama-ok" }, finish_reason: "stop" }],
                })}`,
                "data: [DONE]",
            ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
        }
        if (url === "http://127.0.0.1:4000/v1/models") {
            return Response.json({ data: [{ id: "litellm-model", context_length: 128_000 }] });
        }
        if (url === "http://127.0.0.1:4000/v1/chat/completions") {
            return new Response([
                `data: ${JSON.stringify({
                    id: "litellm-1",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "litellm-model",
                    choices: [{ index: 0, delta: { content: "litellm-ok" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 1_000, completion_tokens: 500, total_tokens: 1_500 },
                })}`,
                "data: [DONE]",
            ].join("\n\n"), {
                headers: {
                    "content-type": "text/event-stream",
                    "x-litellm-response-cost": "0.042",
                },
            });
        }
        throw new Error(`unexpected fetch ${url}`);
    });

    // 1. Ollama with vision + thinking capabilities
    const ollamaEnvBase: NodeJS.ProcessEnv = {
        ...defaults,
        OLLAMA_BASE_URL: "http://127.0.0.1:11434",
        PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    };
    const ollamaOff = await ollamaProviderFromEnv({ ...ollamaEnvBase, PLURNK_PROVIDERS_EFFORT: "off" }, "qwen3-vl:30b");
    assert.ok(ollamaOff.inputModalities.has("image"));
    assert.deepEqual(ollamaOff.supportedEfforts, ["off", "adaptive", "low", "medium", "high", "xhigh", "max"]);
    await ollamaOff.generate({ sessionId: "oll-off", messages: [{ role: "user", content: "hi" }] });
    assert.equal(ollamaBodies.at(-1)?.think, false);
    assert.equal(ollamaBodies.at(-1)?.reasoning_effort, "none");

    const ollamaAdaptive = await ollamaProviderFromEnv({ ...ollamaEnvBase, PLURNK_PROVIDERS_EFFORT: "adaptive" }, "qwen3-vl:30b");
    await ollamaAdaptive.generate({ sessionId: "oll-adapt", messages: [{ role: "user", content: "hi" }] });
    assert.equal(ollamaBodies.at(-1)?.think, true);
    assert.equal(ollamaBodies.at(-1)?.reasoning_effort, undefined);

    const ollamaMax = await ollamaProviderFromEnv({ ...ollamaEnvBase, PLURNK_PROVIDERS_EFFORT: "max" }, "qwen3-vl:30b");
    await ollamaMax.generate({ sessionId: "oll-max", messages: [{ role: "user", content: "hi" }] });
    assert.equal(ollamaBodies.at(-1)?.think, true);
    assert.equal(ollamaBodies.at(-1)?.reasoning_effort, "max");

    // Ollama without vision or thinking omits image modality and restricts supportedEfforts to ["off", "adaptive"].
    showCapabilities = ["completion", "tools"];
    const ollamaTextOnly = await ollamaProviderFromEnv({ ...ollamaEnvBase, PLURNK_PROVIDERS_EFFORT: "adaptive" }, "qwen2.5-coder:7b");
    assert.equal(ollamaTextOnly.inputModalities.has("image"), false);
    assert.deepEqual(ollamaTextOnly.supportedEfforts, ["off", "adaptive"]);

    // 2. LiteLLM response cost header vs PLURNK_PROVIDERS_PROVIDER_<ID>_COST_* and route COST_* precedence.
    const litellmEnvBase: NodeJS.ProcessEnv = {
        ...defaults,
        PLURNK_PROVIDERS_PROVIDER_MYLITELLM_BASE_URL: "http://127.0.0.1:4000",
        PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
        PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
        PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    };
    const headerCharged = await compatibleProviderFromEnv(litellmEnvBase, "litellm-model", undefined, "mylitellm");
    const headerRes = await headerCharged.generate({ sessionId: "ll-hdr", messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(headerRes.accounting[0]?.cost, {
        kind: "charged",
        amount: { amount: "0.042", currency: "USD" },
        source: "LiteLLM response x-litellm-response-cost header",
    });

    const providerCostEnv: NodeJS.ProcessEnv = {
        ...litellmEnvBase,
        PLURNK_PROVIDERS_PROVIDER_MYLITELLM_COST_INPUT: "1",
        PLURNK_PROVIDERS_PROVIDER_MYLITELLM_COST_OUTPUT: "2",
    };
    const providerOverridden = await compatibleProviderFromEnv(providerCostEnv, "litellm-model", undefined, "mylitellm");
    const providerCostRes = await providerOverridden.generate({ sessionId: "ll-prov-cost", messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(providerCostRes.accounting[0]?.cost, {
        kind: "estimated",
        amount: { amount: "0.002", currency: "USD" },
        source: "operator PLURNK_PROVIDERS_COST_* override over Models.dev catalog rates",
    });

    // Route/alias PLURNK_PROVIDERS_COST_* wins over PLURNK_PROVIDERS_PROVIDER_<ID>_COST_*.
    const aliasOverridden = await compatibleProviderFromEnv({
        ...providerCostEnv,
        PLURNK_PROVIDERS_COST_INPUT: "3",
        PLURNK_PROVIDERS_COST_OUTPUT: "4",
    }, "litellm-model", undefined, "mylitellm");
    const aliasCostRes = await aliasOverridden.generate({ sessionId: "ll-alias-cost", messages: [{ role: "user", content: "hi" }] });
    assert.deepEqual(aliasCostRes.accounting[0]?.cost, {
        kind: "estimated",
        amount: { amount: "0.005", currency: "USD" },
        source: "operator PLURNK_PROVIDERS_COST_* override over Models.dev catalog rates",
    });
});
}
