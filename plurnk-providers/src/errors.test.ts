import test from "node:test";
import assert from "node:assert/strict";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import RequestCapture from "./RequestCapture.ts";
import ModelProvider from "./ModelProvider.ts";
import { ProviderError, ProviderHttpError, ProviderRetryError, RETRYABLE_PROVIDER_KINDS, classifyProviderError, toProviderError } from "./errors.ts";
import { providerSource } from "./notices.ts";
import { createServer } from "node:http";
import { once } from "node:events";
import { createProviderModel } from "./modelAdapters.ts";
import { requestBody } from "../../scripts/lib/test-fetch.ts";
import { type ProviderAttempt, type ProviderRequestAccounting } from "./types.ts";

const apiError = (statusCode: number, responseBody = "body") => new ProviderHttpError({
    message: `request failed (${statusCode})`,
    url: "https://example.test/v1/chat/completions",
    statusCode,
    responseBody,
});

const SOURCE_PATTERN = /^[a-z]+(:[a-z][a-z0-9-]*)?$/;

test("{§provider-failure-normalization} HTTP request rejection preserves its cause without becoming a response-contract strike", () => {
    for (const status of [400, 404, 405, 422]) {
        const message = "The requested model is not available on this endpoint.";
        const cause = apiError(status, JSON.stringify({ error: { message } }));
        Object.defineProperty(cause, "message", { value: message });
        const failure = toProviderError(cause, "provider:example");
        assert.equal(failure.kind, "request_rejected");
        assert.equal(failure.status, status);
        assert.equal(failure.message, message);
        assert.equal(failure.problem.detail, message);
        assert.equal(failure.problem.retryable, false);
        assert.equal(failure.cause, cause);
    }
    assert.equal(classifyProviderError(apiError(200)).kind, "invalid_response", "a malformed successful response still violates the response contract");
});

test("{§provider-failure-normalization} providerSource folds a provider name into the colon-namespaced source grammar", () => {
    assert.equal(providerSource("openai"), "provider:openai");
    assert.match(providerSource("openrouter"), SOURCE_PATTERN);
    assert.equal(providerSource("@scope/custom_provider"), "provider:scope-custom-provider");
    assert.equal(providerSource("2fast"), "provider:p-2fast");
    assert.throws(() => providerSource(""), /must name a provider/);
});

test("{§provider-failure-normalization} classifyProviderError maps HTTP status and body semantics to kind", () => {
    const k = (status: number) => classifyProviderError(apiError(status)).kind;
    assert.equal(k(401), "unauthorized");
    assert.equal(k(403), "unauthorized");
    assert.equal(k(511), "unauthorized");
    assert.equal(k(402), "quota_exceeded");
    assert.equal(k(429), "rate_limit");
    assert.equal(k(408), "deadline_exceeded");
    assert.equal(k(409), "request_rejected");
    assert.equal(k(501), "request_rejected");
    assert.equal(k(505), "request_rejected");
    assert.equal(k(510), "request_rejected");
    assert.equal(k(500), "server_error");
    assert.equal(k(503), "server_error");
    assert.equal(k(0), "network_failure");
    assert.equal(k(413), "capacity_exceeded");
    assert.equal(k(400), "request_rejected");
    assert.equal(k(404), "request_rejected");

    // Deterministic 500 Jinja / template / validation errors fail immediately as request_rejected (#1675)
    const jinja500 = apiError(500, JSON.stringify({
        error: {
            code: 500,
            message: "While executing CallExpression at line 100, column 24 in source:\nError: Jinja Exception: Unexpected reasoning effort medium.",
            type: "server_error",
        },
    }));
    assert.equal(jinja500.isRetryable, false, "deterministic 500 Jinja exception must not trigger transport retries");
    assert.equal(classifyProviderError(jinja500).kind, "request_rejected");

    const vllmTemplate500 = apiError(500, JSON.stringify({
        error: { message: "jinja2.exceptions.TemplateError: Conversation roles must alternate" },
    }));
    assert.equal(vllmTemplate500.isRetryable, false);
    assert.equal(classifyProviderError(vllmTemplate500).kind, "request_rejected");

    const ollama500 = apiError(500, JSON.stringify({
        error: "registry.ollama.ai/library/llama2:latest does not support tools",
    }));
    assert.equal(ollama500.isRetryable, false);
    assert.equal(classifyProviderError(ollama500).kind, "request_rejected");

    // 500 context-window overflow classifies as capacity_exceeded (413), not server_error
    const llamaOverflow500 = apiError(500, JSON.stringify({
        error: { message: "request (40000 tokens) exceeds the available context size (32768 tokens)" },
    }));
    assert.equal(llamaOverflow500.isRetryable, false);
    const normalizedOverflow = toProviderError(llamaOverflow500, "provider:llama");
    assert.equal(normalizedOverflow.kind, "capacity_exceeded");
    assert.equal(normalizedOverflow.status, 413);
    assert.equal(normalizedOverflow.problem.providerStatus, 500);

    // 429 billing / quota exhaustion classifies as non-retryable quota_exceeded (402), not rate_limit
    const quota429 = apiError(429, JSON.stringify({
        error: {
            code: "insufficient_quota",
            type: "insufficient_quota",
            message: "You exceeded your current quota, please check your plan and billing details.",
        },
    }));
    assert.equal(quota429.isRetryable, false);
    const normalizedQuota = toProviderError(quota429, "provider:openai");
    assert.equal(normalizedQuota.kind, "quota_exceeded");
    assert.equal(normalizedQuota.status, 402);
    assert.equal(normalizedQuota.problem.providerStatus, 429);
    assert.equal(normalizedQuota.problem.retryable, false);

    // 200 SSE structured errors preserve their semantic classification instead of becoming status=0 network_failure
    const sseOverload = apiError(200, JSON.stringify({
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
    }));
    assert.equal(classifyProviderError(sseOverload).kind, "server_error");
    const ssePromptBlocked = apiError(200, JSON.stringify({
        promptFeedback: { blockReason: "SAFETY" },
    }));
    assert.equal(classifyProviderError(ssePromptBlocked).kind, "model_refused");
});

test("{§provider-failure-normalization} capacity normalization prefers structured provider codes and keeps generic 400s distinct", () => {
    const openai = apiError(400, JSON.stringify({
        error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "maximum context length exceeded",
        },
    }));
    assert.equal(classifyProviderError(openai).kind, "capacity_exceeded");
    const normalized = toProviderError(openai, "provider:openai");
    assert.equal(normalized.status, 413);
    assert.equal(normalized.problem.capacityStage, "upstream");
    assert.equal(normalized.problem.providerStatus, 400);
    assert.equal(classifyProviderError(apiError(400, JSON.stringify({
        error: { type: "invalid_request_error", code: "bad_temperature", message: "bad temperature" },
    }))).kind, "request_rejected");
});

test("{§provider-failure-normalization} a transport's no-replay directive does not change the consumer-recoverable flag", () => {
    const final = new ProviderHttpError({
        message: "edge router says not to replay",
        url: "https://example.test/v1/chat/completions",
        statusCode: 524,
        isRetryable: false,
    });
    const error = toProviderError(final, "provider:test");
    assert.equal(error.kind, "server_error");
    assert.equal(error.problem.title, "Provider server error");
    assert.equal(error.problem.retryable, true, "the consumer re-issues every server_error, so the flag says so");
});

test("{§provider-failure-normalization} retryable is exactly the consumer-recoverable kind set", () => {
    const kinds = ["rate_limit", "server_error", "network_failure", "deadline_exceeded", "model_refused", "request_rejected", "invalid_response", "unauthorized", "quota_exceeded", "capacity_exceeded", "resource_interrupted", "generation_failed"] as const;
    assert.deepEqual(
        kinds.filter((kind) => new ProviderError("provider:test", kind, "fixture").problem.retryable === true),
        ["rate_limit", "server_error", "network_failure", "deadline_exceeded", "resource_interrupted"],
    );
    assert.deepEqual([...RETRYABLE_PROVIDER_KINDS], ["rate_limit", "server_error", "network_failure", "deadline_exceeded", "resource_interrupted"]);
    assert.equal(new ProviderError("provider:test", "generation_failed", "fixture").status, 502, "{§provider-failure-normalization} a declared generation error is not re-issued");
});

test("{§provider-failure-normalization} classifyProviderError: 422 responses classify as request_rejected", () => {
    assert.equal(classifyProviderError(apiError(422, JSON.stringify({ error: { type: "invalid_request_error" } }))).kind, "request_rejected");
    assert.equal(classifyProviderError(apiError(422, "<html>Bad</html>")).kind, "request_rejected");
});

test("{§provider-failure-normalization} classifyProviderError distinguishes transport errors, timeouts, and local decode faults", () => {
    assert.equal(classifyProviderError(new TypeError("fetch failed")).kind, "network_failure");
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    assert.equal(classifyProviderError(timeout).kind, "deadline_exceeded");
    assert.equal(classifyProviderError(new RangeError("Invalid array length")).kind, "invalid_response");
});

test("{§provider-failure-normalization} ProviderError carries a validated RFC 9457 Problem Details object", () => {
    const e = new ProviderError("provider:openai", "rate_limit", "OpenAI 429 - slow down", { status: 429 });
    assert.deepEqual(e.problem, {
        type: "https://problems.plurnk.xyz/provider/openai/rate-limit",
        title: "Rate limit",
        status: 429,
        detail: "OpenAI 429 - slow down",
        providerKind: "rate_limit",
        stage: "provider-request",
        retryable: true,
    });
    assert.match(e.source, SOURCE_PATTERN);
    assert.ok(e instanceof Error);
    assert.equal(e.status, 429);
});

test("{§provider-failure-normalization} ProviderError carries resource-interrupted attempt evidence outside Problem Details", () => {
    const attempt = {
        assistant: {
            content: "partial",
            reasoning: null,
            finishReason: "resource_interrupted",
            model: "served-model",
        },
        assistantRaw: { rawFinishReason: "insufficient_system_resource" },
        accounting: [{
            provider: "provider:deepseek",
            model: "served-model",
            outcome: "response",
            usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
            cost: { kind: "unknown", reason: "fixture has no monetary evidence" },
        }],
        capacity: {
            decision: "defer",
            contextWindow: null,
            maxInputTokens: null,
            maxOutputTokens: null,
            outputBudget: null,
            outputFloor: null,
            responseMax: null,
            reasoningBudget: null,
            inputCapacity: null,
            inputWall: null,
            prompt: {
                kind: "unavailable",
                source: "fixture",
                detail: "the interrupted fixture has no preflight measurement",
            },
        },
    } as ProviderAttempt;
    const error = new ProviderError(
        "provider:deepseek",
        "resource_interrupted",
        "The provider interrupted generation because inference resources were unavailable.",
        {
            attempt,
            extensions: {
                stage: "provider-response",
                finishReason: "resource_interrupted",
                rawFinishReason: "insufficient_system_resource",
            },
        },
    );

    assert.equal(error.attempt, attempt);
    assert.deepEqual(error.accounting, attempt.accounting);
    assert.deepEqual(error.problem, {
        type: "https://problems.plurnk.xyz/provider/deepseek/resource-interrupted",
        title: "Resource interrupted",
        status: 503,
        detail: "The provider interrupted generation because inference resources were unavailable.",
        providerKind: "resource_interrupted",
        stage: "provider-response",
        retryable: true,
        finishReason: "resource_interrupted",
        rawFinishReason: "insufficient_system_resource",
    });
});

test("{§provider-failure-normalization} toProviderError classifies and tags an HTTP error with the source + status", () => {
    const cause = apiError(401, "no key");
    const pe = toProviderError(cause, "provider:groq");
    assert.equal(pe.kind, "unauthorized");
    assert.equal(pe.source, "provider:groq");
    assert.equal(pe.status, 401);
    assert.equal(pe.cause, cause);
});

test("{§provider-failure-normalization} toProviderError passes an existing ProviderError through unchanged", () => {
    const original = new ProviderError("provider:xai", "rate_limit", "429");
    assert.equal(toProviderError(original, "provider:other"), original);
});

test("{§provider-failure-normalization} provider diagnostics are bounded without losing structured failure facts", () => {
    const cause = apiError(502);
    Object.defineProperty(cause, "message", { value: "abcdefghij" });
    const error = toProviderError(cause, "provider:test", 4);
    assert.equal(error.problem.detail, "abcd...");
    assert.equal(error.problem.status, 502);
    assert.equal(error.problem.providerKind, "server_error");
    assert.equal(error.cause, cause);
});

test("{§provider-failure-normalization} transport retry exhaustion is explicit and stays consumer-recoverable", () => {
    const failures = [apiError(429), apiError(429), apiError(429)];
    const cause = new ProviderRetryError({
        message: "Failed after 3 attempts.",
        reason: "maxRetriesExceeded",
        errors: failures,
    });
    const error = toProviderError(cause, "provider:test");
    assert.equal(error.problem.retryable, true);
    assert.equal(error.problem.attempts, 3);
    assert.equal(error.problem.retryExhausted, true);
    assert.equal(error.cause, cause);
});


// {§provider-failure-normalization} — processing failures of a 2xx body keep a bounded
// classification of what happened underneath without leaking raw payload snippets.
const processingFailure = (cause: Error) => new ProviderHttpError({
    message: "Failed to process successful response",
    url: "https://example.test/v1/chat/completions",
    statusCode: 200,
    responseHeaders: { authorization: "Bearer never-copied", "x-request-id": "req_1" },
    cause,
});

test("{§provider-failure-normalization} a terminated body, invalid JSON, and an internal fault are told apart in durable evidence", () => {
    const terminated = toProviderError(processingFailure(new TypeError("terminated")), "provider:test", 512);
    assert.equal(terminated.problem.providerKind, "network_failure");
    assert.deepEqual(terminated.problem.cause, { causeKind: "transport_terminated", causeName: "TypeError", causeMessage: "terminated" });

    const parse = toProviderError(
        processingFailure(new SyntaxError(`Unexpected token < in JSON: ${"<html>502 Bad Gateway</html>".repeat(40)}`)),
        "provider:test",
        512,
    );
    assert.equal(parse.problem.providerKind, "invalid_response");
    assert.deepEqual(parse.problem.cause, { causeKind: "invalid_json", causeName: "SyntaxError", causeMessage: "JSON parsing failed" });
    assert.doesNotMatch(JSON.stringify(parse.problem), /Bad Gateway/, "the payload never enters the Problem");

    const internal = toProviderError(processingFailure(new RangeError("Invalid array length\n    at Array.push (stack frame)")), "provider:test", 512);
    assert.deepEqual(internal.problem.cause, { causeKind: "internal", causeName: "RangeError", causeMessage: "Invalid array length" });
    assert.doesNotMatch(JSON.stringify(internal.problem), /stack frame|authorization|Bearer|req_1/, "no stack, no headers");

    const bounded = toProviderError(processingFailure(new Error("x".repeat(100))), "provider:test", 8);
    assert.equal((bounded.problem.cause as { causeMessage: string }).causeMessage, "xxxxxxxx...", "the cause message honours the configured detail limit");
    assert.equal(toProviderError(apiError(502), "provider:test", 512).problem.cause, undefined, "an error without a cause reports none");
});

{
test("{§provider-interface}: capture omits credentials and URL details and preserves a failed dispatch", async () => {
    const capture = new RequestCapture();
    const failure = new Error("network failed");
    const fetch = capture.fetch(async () => { throw failure; });
    const body = "{ \"literal\": \"unchanged\" }\n";
    await assert.rejects(fetch("https://user:secret@example.test/key-in-path?key=secret#secret", {
        method: "POST", headers: { authorization: "Bearer secret" }, body,
    }), (error) => error === failure);
    assert.deepEqual(capture.request, { origin: "https://example.test", method: "POST", body });
    assert.doesNotMatch(JSON.stringify(capture.request), /secret|key-in-path/);
});

test("{§provider-interface}: Request observation leaves the transport body readable", async () => {
    const input = new Request("https://example.test/completions", { method: "POST", body: "{\n}\n" });
    const capture = new RequestCapture();
    const fetch = capture.fetch(async (request) => {
        assert.equal(request, input);
        assert.equal(await input.text(), "{\n}\n");
        return new Response("ok");
    });
    await fetch(input);
    assert.equal(capture.request?.body, "{\n}\n");
});
}

{
for (const native of [false, true]) {
    for (const capture of [false, true]) {
        test(`{§provider-request-accounting} retained request equals dispatched bytes; native=${native}, capture=${capture}`, async (t) => {
            const received = new Map<string, string>();
            const secondArrived = Promise.withResolvers<void>();
            const server = createServer(async (request, response) => {
                let body = "";
                for await (const chunk of request) body += chunk.toString();
                const content = JSON.parse(body).messages[0].content as string;
                received.set(content, body);
                if (content.startsWith("first")) await secondArrived.promise;
                else secondArrived.resolve();
                assert.equal(request.headers.authorization, "Bearer fixture-secret");
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.end([
                    `data: ${JSON.stringify({
                        id: "fixture", model: "fixture", created: 0,
                        choices: [{ index: 0, delta: { role: "assistant", content: "observed" }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
                    })}`,
                    "data: [DONE]",
                ].join("\n\n"));
            });
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
            const address = server.address();
            assert.ok(address !== null && typeof address === "object");
            const origin = `http://127.0.0.1:${address.port}`;
            const provider = new ModelProvider({
                model: "fixture",
                ...(native
                    ? { providerModel: createProviderModel("openai", "fixture", { OPENAI_API_KEY: "fixture-secret" }, `${origin}/v1`)!.providerModel! }
                    : { url: `${origin}/v1/chat/completions`, headers: { Authorization: "Bearer fixture-secret" } }),
                rawBody: capture,
                fetchTimeoutMs: 1000, operationTimeoutMs: 3000,
                temperature: 0.25, repeatPenalty: null, effort: { mode: "off", budget: null }, retryAttempts: 0,
            });
            await Promise.all(["first", "second"].map(async (identity) => {
                const content = `${identity}: literal "quotes" and a newline\n`;
                const evidence: unknown[] = [];
                const result = await provider.generate({
                    sessionId: identity, messages: [{ role: "user", content }],
                    observeRequest: async () => async (_accounting, value) => { evidence.push(value); },
                });
                assert.equal(result.assistant.content, "observed");
                assert.equal(evidence.length, 1);
                assert.deepEqual((evidence[0] as { request?: unknown }).request,
                    capture ? { method: "POST", origin, body: received.get(content) } : undefined);
                const dispatched = JSON.parse(received.get(content)!);
                assert.equal(Array.isArray(dispatched.tools) && dispatched.tools.length === 1, true);
                assert.equal("tool_choice" in dispatched, false);
                assert.equal(dispatched.temperature, 0.25);
                assert.doesNotMatch(JSON.stringify(evidence), /fixture-secret/u);
            }));
            assert.equal(received.size, 2, "concurrent calls retain their own request bodies");
        });
    }
}

for (const protocol of ["google", "anthropic", "openrouter", "amazon-bedrock"] as const) {
    test(`{§provider-interface}: ${protocol} retains the native SDK body after owned transforms`, async (t) => {
        const sdk = createProviderModel(protocol, "fixture", {
            GEMINI_API_KEY: "fixture-secret", ANTHROPIC_API_KEY: "fixture-secret", OPENROUTER_API_KEY: "fixture-secret",
            AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "fixture-secret",
        });
        assert.ok(sdk?.providerModel);
        let sent: string | undefined;
        let evidence: { request?: { body: string } } | undefined;
        if (protocol === "amazon-bedrock") {
            t.mock.method(BedrockRuntimeClient.prototype, "send", async (command: { input: unknown }) => {
                sent = JSON.stringify(command.input);
                return {
                    $metadata: { httpStatusCode: 200, requestId: "req-1" },
                    stream: (async function* () {
                        yield { messageStart: { role: "assistant" } };
                        yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "observed" } } };
                        yield { contentBlockStop: { contentBlockIndex: 0 } };
                        yield { messageStop: { stopReason: "end_turn" } };
                        yield { metadata: { usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 }, metrics: { latencyMs: 1 } } };
                    })(),
                };
            });
        }
        const mockFetch: typeof globalThis.fetch = async (_url, init) => {
            sent = requestBody(init);
            const payload = protocol === "google"
                ? `data: ${JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ text: "observed" }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
                })}\n\n`
                : protocol === "anthropic"
                    ? [
                        { type: "message_start", message: { id: "fixture", type: "message", role: "assistant", model: "fixture", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
                        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
                        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "observed" } },
                        { type: "content_block_stop", index: 0 },
                        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
                        { type: "message_stop" },
                    ].map((chunk) => `event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`).join("")
                    : `data: ${JSON.stringify({
                        id: "fixture", model: "fixture", created: 0,
                        choices: [{ index: 0, delta: { role: "assistant", content: "observed" }, finish_reason: "stop" }],
                        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
                    })}\n\ndata: [DONE]\n\n`;
            return new Response(payload, { headers: { "content-type": "text/event-stream" } });
        };
        const provider = new ModelProvider({
            model: "fixture", providerModel: sdk.providerModel,
            rawBody: true, fetchTimeoutMs: 1000, operationTimeoutMs: 3000,
            temperature: null, repeatPenalty: null, effort: { mode: "off", budget: null }, retryAttempts: 0,
            fetch: mockFetch,
        });
        const result = await provider.generate({ sessionId: "witness", messages: [{ role: "user", content: "Inspect the native body." }],
            observeRequest: async () => async (_accounting, value) => { evidence = value as typeof evidence; },
        });
        assert.equal(result.assistant.content, "observed");
        assert.equal(evidence?.request?.body, sent);
        if (protocol === "google") {
            assert.equal("toolConfig" in (JSON.parse(evidence!.request!.body).config ?? {}), false);
        }
        assert.ok(sent?.includes("Inspect the native body."));
        assert.doesNotMatch(JSON.stringify(evidence), /fixture-secret/u);
        const body = JSON.parse(sent!);
        assert.equal("tool_choice" in body, false);
        if (protocol === "amazon-bedrock") {
            assert.equal(Array.isArray(body.toolConfig?.tools), true);
        } else {
            assert.equal(Array.isArray(body.tools), true);
        }
    });
}

test("{§provider-request-accounting} native Messages failures retain SDK reasoning and uninterpreted chunks", async () => {
    const chunks = [
        { type: "message_start", message: { id: "native-failed", type: "message", role: "assistant", model: "fixture",
            content: [], stop_reason: null, stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Native partial reasoning." } },
        { type: "error", error: { type: "overloaded_error", message: "Native stream failed." } },
    ];
    const providerModel = createProviderModel("anthropic", "fixture", { ANTHROPIC_API_KEY: "fixture" })!.providerModel!;
    const provider = new ModelProvider({
        model: "fixture", providerModel, rawBody: false,
        fetchTimeoutMs: 1000, operationTimeoutMs: 3000,
        temperature: null, repeatPenalty: null, effort: { mode: "off", budget: null }, retryAttempts: 0,
        fetch: async () => new Response(
            chunks.map((chunk) => `event: ${chunk.type}\ndata: ${JSON.stringify(chunk)}\n\n`).join(""),
            { headers: { "content-type": "text/event-stream" } },
        ),
    });
    const records: Array<{ accounting: ProviderRequestAccounting; evidence: unknown }> = [];
    await assert.rejects(provider.generate({ sessionId: "witness", messages: [],
        observeRequest: async () => async (accounting, evidence) => { records.push({ accounting, evidence }); },
    }), /Native stream failed/);
    assert.equal(records.length, 1);
    assert.equal(records[0].accounting.outcome, "error");
    const evidence = records[0].evidence as { reasoning: string; rawBody: unknown[]; error: { message: string } };
    assert.equal(evidence.reasoning, "Native partial reasoning.");
    assert.deepEqual(evidence.rawBody, chunks.slice(0, 3));
    assert.match(evidence.error.message, /Native stream failed/);
});

for (const reported of [false, true]) {
    test(`{§provider-request-accounting} missing finish preserves partial output and raw evidence; usage=${reported}`, async () => {
        const chunk = {
            id: "failed-request", model: "fixture",
            choices: [{ index: 0, delta: { content: "unfinished", reasoning_content: "before EOF" }, finish_reason: null }],
            ...(reported ? { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } } : {}),
            vendor_evidence: "retained without interpretation",
        };
        const settled: Array<{ accounting: ProviderRequestAccounting; evidence: unknown }> = [];
        const provider = new ModelProvider({
            model: "fixture", url: "https://example.test/v1/chat/completions",
            rawBody: false, fetchTimeoutMs: 1000, operationTimeoutMs: 3000,
            temperature: null, repeatPenalty: null, effort: { mode: "off", budget: null }, retryAttempts: 0,
            fetch: async () => new Response(`data: ${JSON.stringify(chunk)}\n\n`, {
                headers: { "content-type": "text/event-stream", "x-request-id": "request-991" },
            }),
        });
        await assert.rejects(provider.generate({
            sessionId: "witness", messages: [],
            observeRequest: async () => async (accounting, evidence) => { settled.push({ accounting, evidence }); },
        }), /Stream ended without finish_reason/);
        assert.equal(settled.length, 1);
        assert.equal(settled[0].accounting.outcome, "error");
        assert.equal(settled[0].accounting.usage?.inputTokens, reported ? 100 : undefined);
        const evidence = settled[0].evidence as {
            content: string; reasoning: string; rawBody: unknown[];
            error: { message: string }; chargeEvidence: { response: { id: string; headers: Record<string, string> } };
        };
        assert.ok(evidence, "failed requests must settle forensic evidence, not just accounting");
        assert.equal(evidence.content, "unfinished");
        assert.equal(evidence.reasoning, "before EOF");
        assert.deepEqual(evidence.rawBody, [chunk]);
        assert.equal(evidence.error.message, "Stream ended without finish_reason");
        assert.equal(evidence.chargeEvidence.response.id, "failed-request");
        assert.equal(evidence.chargeEvidence.response.headers["x-request-id"], "request-991");
    });
}

for (const capture of [false, true]) {
    test(`{§provider-request-accounting} a directed HTTP retry preserves the error body before a successful response; capture=${capture}`, async () => {
        const records: Array<{ accounting: ProviderRequestAccounting; evidence: unknown }> = [];
        const bodies: string[] = [];
        let calls = 0;
        const provider = new ModelProvider({
            model: "fixture", url: "https://example.test/v1/chat/completions",
            rawBody: capture, fetchTimeoutMs: 1000, operationTimeoutMs: 5000,
            temperature: null, repeatPenalty: null, effort: { mode: "off", budget: null }, retryAttempts: 1,
            fetch: async (_input, init) => {
                calls++;
                bodies.push(requestBody(init));
                return calls === 1
                    ? new Response('{"error":{"message":"try again"},"witness":991}', {
                        status: 503, headers: { "content-type": "application/json", "x-should-retry": "true", "x-request-id": "failed-http" },
                    })
                    : new Response([
                        `data: ${JSON.stringify({
                            id: "recovered", model: "fixture",
                            choices: [{ index: 0, delta: { role: "assistant", content: "recovered" }, finish_reason: "stop" }],
                        })}`,
                        "data: [DONE]",
                    ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
            },
        });
        const result = await provider.generate({
            sessionId: "witness", messages: [],
            observeRequest: async () => async (accounting, evidence) => { records.push({ accounting, evidence }); },
        });
        assert.equal(result.assistant.content, "recovered");
        assert.deepEqual(records.map(({ accounting }) => accounting.outcome), ["error", "response"]);
        const failed = records[0].evidence as { rawBody: string; chargeEvidence: { response: { headers: Record<string, string> } } };
        assert.equal(failed.rawBody, '{"error":{"message":"try again"},"witness":991}');
        assert.equal(failed.chargeEvidence.response.headers["x-request-id"], "failed-http");
        assert.equal(records[0].accounting.status, 503);
        assert.equal((records[1].evidence as { content: string }).content, "recovered");
        assert.deepEqual(records.map(({ evidence }) => (evidence as { request?: { body: string } }).request?.body),
            capture ? bodies : [undefined, undefined]);
    });
}

test("{§provider-failure-normalization} vendor context-overflow patterns classify as capacity_exceeded (#1417)", () => {
    for (const message of [
        "Range of input length should be [1, 131072]",
        "Please reduce the length of the messages or completion",
        "exceeded model token limit: 131072 (requested: 140000)",
        "Prompt has 140000 tokens, but the configured context size is 131072 tokens",
    ]) {
        const err = new ProviderHttpError({
            message,
            url: "https://example.test/v1/chat/completions",
            statusCode: 400,
            responseBody: JSON.stringify({ error: { message } }),
        });
        const classified = classifyProviderError(err);
        assert.equal(classified.kind, "capacity_exceeded", message);
    }
});

test("{§provider-capacity-admission} {§provider-failure-normalization} runaway stream exceeding grantedOutput is aborted in flight (#1417)", async () => {
    let trailingChunkPulled = false;
    let streamSignalAborted = false;
    const settled: Array<{ accounting: ProviderRequestAccounting; evidence: unknown }> = [];
    const provider = new ModelProvider({
        model: "fixture",
        url: "https://example.test/v1/chat/completions",
        contextWindow: 4096,
        maxOutputTokens: 16,
        outputBudget: 16,
        outputFloor: 8,
        fetchTimeoutMs: 1000,
        operationTimeoutMs: 5000,
        temperature: null,
        repeatPenalty: null,
        effort: { mode: "off", budget: null },
        retryAttempts: 2,
        fetch: async (_input, init) => {
            init?.signal?.addEventListener("abort", () => {
                streamSignalAborted = true;
            }, { once: true });
            const encoder = new TextEncoder();
            let step = 0;
            const stream = new ReadableStream<Uint8Array>({
                async pull(controller) {
                    step += 1;
                    if (step === 1) {
                        const runaway = "x".repeat(200);
                        controller.enqueue(encoder.encode(
                            `data: ${JSON.stringify({
                                id: "runaway-1",
                                object: "chat.completion.chunk",
                                created: 1,
                                model: "fixture",
                                choices: [{ index: 0, delta: { reasoning_content: runaway }, finish_reason: null }],
                            })}\n\n`,
                        ));
                        return;
                    }
                    await new Promise<void>((resolve) => {
                        init?.signal?.addEventListener("abort", () => resolve(), { once: true });
                    });
                    if (init?.signal?.aborted) {
                        controller.close();
                        return;
                    }
                    trailingChunkPulled = true;
                    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                    controller.close();
                },
            });
            return new Response(stream, { headers: { "content-type": "text/event-stream" } });
        },
    });
    await assert.rejects(
        provider.generate({
            sessionId: "runaway-guard",
            messages: [{ role: "user", content: "hello" }],
            observeRequest: async () => async (accounting, evidence) => {
                settled.push({ accounting, evidence });
            },
        }),
        (err: unknown) => {
            assert.ok(err instanceof ProviderError);
            assert.equal(err.kind, "invalid_response");
            assert.match(err.message, /granted output allowance of 16/);
            assert.equal(err.attempt?.assistant.reasoning, "x".repeat(200));
            return true;
        },
    );
    assert.equal(streamSignalAborted, true, "the upstream stream signal is aborted in flight");
    assert.equal(trailingChunkPulled, false, "the runaway stream is cut off before draining subsequent chunks");
    assert.equal(settled.length, 1, "runaway output violation is terminal and never retried");
});

test("{§provider-failure-normalization} {§provider-request-accounting} concurrent Google requests isolate per-provider fetch without leaking route headers and classify HTTP error bodies", async () => {
    const originalFetch = globalThis.fetch;
    const providerModel = createProviderModel("google", "gemini-2.5-pro", { GEMINI_API_KEY: "fixture-secret" })!.providerModel!;
    const bothInFlight = Promise.withResolvers<void>();
    let activeCalls = 0;
    const seenByRoute = { a: [] as string[], b: [] as string[] };

    const makeGoogleProvider = (route: "a" | "b") => new ModelProvider({
        model: "gemini-2.5-pro",
        providerModel,
        rawBody: true,
        fetchTimeoutMs: 1000,
        operationTimeoutMs: 5000,
        temperature: null,
        repeatPenalty: null,
        effort: { mode: "off", budget: null },
        retryAttempts: 0,
        fetch: async (_input, init) => {
            const headers = new Headers(init?.headers);
            assert.equal(headers.has("x-plurnk-google-fetch-route"), false, "internal routing header never reaches customFetch");
            const body = requestBody(init);
            seenByRoute[route].push(body);
            activeCalls += 1;
            if (activeCalls === 2) bothInFlight.resolve();
            await bothInFlight.promise;
            return new Response(
                `data: ${JSON.stringify({
                    candidates: [{ content: { role: "model", parts: [{ text: `reply-${route}` }] }, finishReason: "STOP" }],
                    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
                })}\n\n`,
                { headers: { "content-type": "text/event-stream" } },
            );
        },
    });

    const [resA, resB] = await Promise.all([
        makeGoogleProvider("a").generate({ sessionId: "ga", messages: [{ role: "user", content: "prompt-alpha" }] }),
        makeGoogleProvider("b").generate({ sessionId: "gb", messages: [{ role: "user", content: "prompt-beta" }] }),
    ]);
    assert.equal(globalThis.fetch, originalFetch, "globalThis.fetch is restored once concurrent Google streams finish");
    assert.equal(resA.assistant.content, "reply-a");
    assert.equal(resB.assistant.content, "reply-b");
    assert.equal(seenByRoute.a.length, 1);
    assert.equal(seenByRoute.b.length, 1);
    assert.match(seenByRoute.a[0], /prompt-alpha/u);
    assert.match(seenByRoute.b[0], /prompt-beta/u);

    for (const scenario of [
        {
            status: 429,
            retryAttempts: 1,
            expectedAttempts: 2,
            expectedKind: "rate_limit" as const,
            expectedStatus: 429,
            body: JSON.stringify({ error: { code: 429, message: "Resource has been exhausted", status: "RESOURCE_EXHAUSTED" } }),
            expectedMessage: "Resource has been exhausted",
        },
        {
            status: 401,
            retryAttempts: 1,
            expectedAttempts: 1,
            expectedKind: "unauthorized" as const,
            expectedStatus: 401,
            body: JSON.stringify({ error: { code: 401, message: "API key not valid", status: "UNAUTHENTICATED" } }),
            expectedMessage: "API key not valid",
        },
        {
            status: 400,
            retryAttempts: 1,
            expectedAttempts: 1,
            expectedKind: "capacity_exceeded" as const,
            expectedStatus: 413,
            body: JSON.stringify({
                error: {
                    code: 400,
                    message: "The input token count (2000000) exceeds the maximum number of tokens allowed (1048576).",
                    status: "INVALID_ARGUMENT",
                },
            }),
            expectedMessage: "The input token count (2000000) exceeds the maximum number of tokens allowed (1048576).",
        },
    ]) {
        const records: Array<{ accounting: ProviderRequestAccounting; evidence: unknown }> = [];
        const failingGoogle = new ModelProvider({
            model: "gemini-2.5-pro",
            providerModel,
            rawBody: true,
            fetchTimeoutMs: 1000,
            operationTimeoutMs: 5000,
            temperature: null,
            repeatPenalty: null,
            effort: { mode: "off", budget: null },
            retryAttempts: scenario.retryAttempts,
            fetch: async () => new Response(scenario.body, {
                status: scenario.status,
                headers: {
                    "content-type": "application/json",
                    "retry-after": "0",
                    "x-goog-request-id": `goog-${scenario.status}`,
                },
            }),
        });
        await assert.rejects(
            failingGoogle.generate({
                sessionId: `google-err-${scenario.status}`,
                messages: [{ role: "user", content: "hello" }],
                observeRequest: async () => async (accounting, evidence) => {
                    records.push({ accounting, evidence });
                },
            }),
            (err: unknown) => {
                assert.ok(err instanceof ProviderError);
                assert.equal(err.kind, scenario.expectedKind);
                assert.equal(err.status, scenario.expectedStatus);
                assert.equal(err.problem.detail, scenario.expectedMessage);
                return true;
            },
        );
        assert.equal(records.length, scenario.expectedAttempts);
        assert.equal(records[0].accounting.status, scenario.status);
        const firstEvidence = records[0].evidence as { rawBody?: string; chargeEvidence: { response: { headers: Record<string, string> } } };
        assert.equal(firstEvidence.rawBody, scenario.body);
        assert.equal(firstEvidence.chargeEvidence.response.headers["x-goog-request-id"], `goog-${scenario.status}`);
    }
});

test("{§provider-failure-normalization} {§provider-request-accounting} Bedrock ConverseStream failures preserve HTTP status, request ID, and error classification", async (t) => {
    const providerModel = createProviderModel("amazon-bedrock", "fixture", {
        AWS_REGION: "us-east-1",
        AWS_BEARER_TOKEN_BEDROCK: "fixture-secret",
    })!.providerModel!;

    for (const scenario of [
        {
            name: "ThrottlingException",
            message: "Too many requests, please wait before trying again.",
            httpStatusCode: 429 as number | undefined,
            requestId: "amzn-req-429",
            retryAttempts: 1,
            expectedAttempts: 2,
            expectedRecordedStatus: 429,
            expectedKind: "rate_limit" as const,
            expectedProblemStatus: 429,
        },
        {
            name: "AccessDeniedException",
            message: "User is not authorized to perform bedrock:InvokeModelWithResponseStream",
            httpStatusCode: undefined,
            requestId: "amzn-req-403",
            retryAttempts: 1,
            expectedAttempts: 1,
            expectedRecordedStatus: 403,
            expectedKind: "unauthorized" as const,
            expectedProblemStatus: 403,
        },
        {
            name: "ValidationException",
            message: "Input is too long for requested model.",
            httpStatusCode: 400,
            requestId: "amzn-req-overflow",
            retryAttempts: 1,
            expectedAttempts: 1,
            expectedRecordedStatus: 400,
            expectedKind: "capacity_exceeded" as const,
            expectedProblemStatus: 413,
        },
        {
            name: "ValidationException",
            message: "Malformed input request",
            httpStatusCode: 400,
            requestId: "amzn-req-400",
            retryAttempts: 0,
            expectedAttempts: 1,
            expectedRecordedStatus: 400,
            expectedKind: "request_rejected" as const,
            expectedProblemStatus: 400,
        },
    ]) {
        const sendMock = t.mock.method(BedrockRuntimeClient.prototype, "send", async () => {
            throw Object.assign(new Error(scenario.message), {
                name: scenario.name,
                $metadata: {
                    ...(scenario.httpStatusCode === undefined ? {} : { httpStatusCode: scenario.httpStatusCode }),
                    requestId: scenario.requestId,
                },
            });
        });
        const records: Array<{ accounting: ProviderRequestAccounting; evidence: unknown }> = [];
        const provider = new ModelProvider({
            model: "fixture",
            providerModel,
            rawBody: false,
            fetchTimeoutMs: 1000,
            operationTimeoutMs: 5000,
            temperature: null,
            repeatPenalty: null,
            effort: { mode: "off", budget: null },
            retryAttempts: scenario.retryAttempts,
        });
        await assert.rejects(
            provider.generate({
                sessionId: `bedrock-${scenario.requestId}`,
                messages: [{ role: "user", content: "hello" }],
                observeRequest: async () => async (accounting, evidence) => {
                    records.push({ accounting, evidence });
                },
            }),
            (err: unknown) => {
                assert.ok(err instanceof ProviderError);
                assert.equal(err.kind, scenario.expectedKind);
                assert.equal(err.status, scenario.expectedProblemStatus);
                return true;
            },
        );
        assert.equal(records.length, scenario.expectedAttempts);
        assert.equal(records[0].accounting.status, scenario.expectedRecordedStatus);
        const firstEvidence = records[0].evidence as { chargeEvidence: { response: { id?: string; headers?: Record<string, string> } } };
        assert.equal(firstEvidence.chargeEvidence.response.id, scenario.requestId);
        assert.equal(firstEvidence.chargeEvidence.response.headers?.["x-amzn-requestid"], scenario.requestId);
        sendMock.mock.restore();
    }
});
}

test("{§provider-failure-normalization} {§provider-sdk-boundary} normalizeStopReason and extractFromAssistantMessage classify compound OpenRouter and Responses finish reasons without false generation_failed errors (#1694)", async () => {
    const {
        extractFromAssistantMessage,
        isRetryableMalformedFinishReason,
        normalizeStopReason,
    } = await import("./stream-forensics.ts");

    const cases: ReadonlyArray<readonly [
        "stop" | "length" | "toolUse" | "error",
        string,
        "stop" | "length" | "tool_calls" | "content_filter" | "resource_interrupted" | "error",
        boolean,
    ]> = [
        // OpenRouter Google Gemini
        ["toolUse", "tool_calls.STOP", "tool_calls", false],
        ["stop", "stop.STOP", "stop", false],
        ["length", "length.MAX_TOKENS", "length", false],
        ["error", "stop.MALFORMED_RESPONSE", "error", true],
        ["stop", "tool_calls.MALFORMED_FUNCTION_CALL", "error", true],
        ["stop", "stop.UNEXPECTED_TOOL_CALL", "error", true],
        ["stop", "stop.SAFETY", "content_filter", false],
        ["stop", "stop.PROHIBITED_CONTENT", "content_filter", false],
        // OpenRouter OpenAI Responses
        ["toolUse", "tool_calls.completed", "tool_calls", false],
        ["stop", "stop.completed", "stop", false],
        ["length", "incomplete.max_output_tokens", "length", false],
        ["stop", "incomplete.content_filter", "content_filter", false],
        // OpenRouter Anthropic Claude
        ["toolUse", "tool_calls.tool_use", "tool_calls", false],
        ["stop", "stop.end_turn", "stop", false],
        ["stop", "stop.stop_sequence", "stop", false],
        ["length", "length.max_tokens", "length", false],
        ["stop", "content_filter.refusal", "content_filter", false],
        ["error", "schema_enforcement_failed", "error", true],
        ["stop", "stop.schema_enforcement_failed", "error", true],
        // Resource interruption & unknown upstream error
        ["stop", "stop.preempted", "resource_interrupted", false],
        ["error", "error.server_overloaded", "resource_interrupted", false],
        ["error", "stop.UNKNOWN_UPSTREAM_FAULT", "error", false],
    ];

    for (const [stopReason, rawStopReason, expectedFinish, expectedRetryableMalformed] of cases) {
        assert.deepEqual(
            normalizeStopReason(stopReason, rawStopReason),
            { finishReason: expectedFinish, rawFinishReason: rawStopReason },
            rawStopReason,
        );
        assert.equal(isRetryableMalformedFinishReason(rawStopReason), expectedRetryableMalformed, rawStopReason);
    }

    const extracted = extractFromAssistantMessage({
        role: "assistant",
        api: "openai-completions",
        provider: "openrouter",
        model: "google/gemini-3.5-flash",
        timestamp: 1,
        stopReason: "toolUse",
        rawStopReason: "tool_calls.STOP",
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        content: [
            {
                type: "toolCall",
                id: "call_1",
                name: "mcp",
                arguments: { server: "plurnk", tool: "done", arguments: { text: "ok" } },
            },
        ],
    });
    assert.equal(extracted.finishReason, "tool_calls");
    assert.equal(extracted.rawFinishReason, "tool_calls.STOP");
    assert.equal(extracted.toolCalls.length, 1);
});

test("{§provider-failure-normalization} {§provider-request-authority} bare with outputSchema fails fast on catalog structuredOutput: false and normalizes upstream 400/422 structured-output rejections to 422 providers/structured-output-unsupported", async () => {
    const schema = {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: { ok: { type: "boolean" } },
    };

    let fetchCalls = 0;
    const preflightUnsupported = new ModelProvider({
        model: "deepseek-reasoner",
        url: "https://api.deepseek.test/v1/chat/completions",
        source: "provider:deepseek",
        structuredOutput: false,
        contextWindow: 64_000,
        outputBudget: 8_000,
        outputFloor: 1_000,
        reasoningBudget: null,
        effort: { mode: "adaptive", budget: null },
        temperature: null,
        repeatPenalty: null,
        retryAttempts: 0,
        fetchTimeoutMs: 5_000,
        operationTimeoutMs: 5_000,
        fetch: async () => {
            fetchCalls += 1;
            return new Response("{}", { status: 200 });
        },
    });
    assert.equal(preflightUnsupported.structuredOutput, false);

    await assert.rejects(
        () =>
            preflightUnsupported.generate({
                sessionId: "sess-1",
                messages: [{ role: "user", content: "extract json" }],
                callKind: "bare",
                outputSchema: schema,
            }),
        (err: unknown) => {
            assert.ok(err instanceof ProviderError);
            assert.equal(err.kind, "structured_output_unsupported");
            assert.equal(err.status, 422);
            assert.equal(err.problem.type, "https://problems.plurnk.xyz/providers/structured-output-unsupported");
            assert.equal(err.problem.retryable, false);
            assert.equal(err.problem.model, "deepseek/deepseek-reasoner");
            assert.match(err.problem.detail, /deepseek\/deepseek-reasoner/u);
            assert.match(err.problem.detail, /work.*done #json/u);
            return true;
        },
    );
    assert.equal(fetchCalls, 0, "preflight structuredOutput: false must not execute an upstream HTTP request");

    for (const [status, wireMessage] of [
        [400, "Invalid parameter: 'response_format' of type 'json_schema' is not supported by this model."],
        [422, "output_config.format: json_schema structured output is unsupported on this endpoint."],
    ] as const) {
        const upstreamRejected = new ModelProvider({
            model: "claude-3-5-haiku-20241022",
            url: "https://api.example.test/v1/chat/completions",
            source: "provider:anthropic",
            contextWindow: 64_000,
            outputBudget: 8_000,
            outputFloor: 1_000,
            reasoningBudget: null,
            effort: { mode: "adaptive", budget: null },
            temperature: null,
            repeatPenalty: null,
            retryAttempts: 2,
            fetchTimeoutMs: 5_000,
            operationTimeoutMs: 5_000,
            fetch: async () =>
                new Response(JSON.stringify({ error: { message: wireMessage } }), {
                    status,
                    headers: { "content-type": "application/json" },
                }),
        });

        await assert.rejects(
            () =>
                upstreamRejected.generate({
                    sessionId: "sess-2",
                    messages: [{ role: "user", content: "extract json" }],
                    callKind: "bare",
                    outputSchema: schema,
                }),
            (err: unknown) => {
                assert.ok(err instanceof ProviderError);
                assert.equal(err.kind, "structured_output_unsupported");
                assert.equal(err.status, 422);
                assert.equal(err.problem.type, "https://problems.plurnk.xyz/providers/structured-output-unsupported");
                assert.equal(err.problem.retryable, false);
                assert.equal(err.problem.model, "anthropic/claude-3-5-haiku-20241022");
                if (status !== 422) {
                    assert.equal(err.problem.providerStatus, status);
                }
                assert.match(err.problem.detail, /anthropic\/claude-3-5-haiku-20241022/u);
                assert.match(err.problem.detail, /work.*done #json/u);
                assert.equal(err.accounting.length, 1, "deterministic structured-output rejection must not retry");
                return true;
            },
        );
    }

    // Unrelated 400 errors on schema-bearing bare calls remain request_rejected (400)
    const unrelated400 = new ModelProvider({
        model: "gpt-4o",
        url: "https://api.example.test/v1/chat/completions",
        source: "provider:openai",
        contextWindow: 64_000,
        outputBudget: 8_000,
        outputFloor: 1_000,
        reasoningBudget: null,
        effort: { mode: "adaptive", budget: null },
        temperature: null,
        repeatPenalty: null,
        retryAttempts: 0,
        fetchTimeoutMs: 5_000,
        operationTimeoutMs: 5_000,
        fetch: async () =>
            new Response(JSON.stringify({ error: { message: "Invalid temperature parameter." } }), {
                status: 400,
                headers: { "content-type": "application/json" },
            }),
    });
    await assert.rejects(
        () =>
            unrelated400.generate({
                sessionId: "sess-3",
                messages: [{ role: "user", content: "extract json" }],
                callKind: "bare",
                outputSchema: schema,
            }),
        (err: unknown) => {
            assert.ok(err instanceof ProviderError);
            assert.equal(err.kind, "request_rejected");
            assert.equal(err.status, 400);
            return true;
        },
    );
});
