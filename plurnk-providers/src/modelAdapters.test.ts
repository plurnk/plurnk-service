import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import ModelProvider, { type ModelProviderConfig } from "./ModelProvider.ts";
import {
    API_KEY_FILE_MAX_BYTES,
    configuredProviderInfo,
    createProviderModel,
    formatModelReadinessCauses,
    providerCredentialSpecs,
    providerReadiness,
    resolveCompatibleEndpoint,
    routeReadiness,
    validateProviderDeclarationsFromEnv,
} from "./modelAdapters.ts";
import { withProviderDefaults } from "./defaults.ts";
import { resetEmittedWarnings } from "./warnings.ts";
import { catalogProviderFromEnv } from "./catalogProvider.ts";
import { requestBody, requestUrl } from "../../scripts/lib/test-fetch.ts";
import { loadActiveProvider } from "./ProviderRegistry.ts";
import Mock from "./Mock.ts";
import { createPiPayloadHook } from "./pi/payload-hooks.ts";

test("{§model-fact-resolution} one env declaration holds one credential name", () => {
    assert.deepEqual(configuredProviderInfo("acme-cloud", {
        PLURNK_PROVIDERS_PROVIDER_ACME_CLOUD_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_ACME_CLOUD_BASE_URL: "https://api.acme.test/v1",
        PLURNK_PROVIDERS_PROVIDER_ACME_CLOUD_API_KEY_ENV: "ACME_API_KEY",
    }), {
        id: "acme-cloud",
        name: "acme-cloud",
        adapter: "openai-compatible",
        env: ["ACME_API_KEY"],
        api: "https://api.acme.test/v1",
    });
    assert.throws(
        () => configuredProviderInfo("acme-cloud", {
            PLURNK_PROVIDERS_PROVIDER_ACME_CLOUD_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_ACME_CLOUD_API_KEY_ENV: "ACME_API_KEY,ACME_TOKEN",
        }),
        /one exact name, never an ordered fallback/,
    );
});

test("{§provider-configuration}: readiness uses the construction credential and endpoint requirements without exposing values", () => {
    assert.deepEqual(providerReadiness("google", {}), {
        ready: false,
        causes: [{
            kind: "credential",
            alternatives: [["GOOGLE_API_KEY"], ["GOOGLE_GENERATIVE_AI_API_KEY"], ["GEMINI_API_KEY"]],
        }],
    });
    assert.deepEqual(providerReadiness("google", { GEMINI_API_KEY: "secret-value" }), {
        ready: true,
        causes: [],
    });
    assert.doesNotMatch(JSON.stringify(providerReadiness("google", { GEMINI_API_KEY: "secret-value" })), /secret-value/);

    assert.deepEqual(providerReadiness("cloudflare-workers-ai", { CLOUDFLARE_API_KEY: "key" }), {
        ready: false,
        causes: [{
            kind: "configuration",
            alternatives: [["CLOUDFLARE_ACCOUNT_ID"]],
        }],
    });
    assert.deepEqual(providerReadiness("cloudflare-workers-ai", {
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_KEY: "key",
    }), { ready: true, causes: [] });
});

test("{§provider-configuration}: Bedrock reports its actual alternative authentication sets and region requirement", () => {
    assert.deepEqual(providerReadiness("amazon-bedrock", {}), {
        ready: false,
        causes: [{
            kind: "credential",
            alternatives: [
                ["AWS_BEARER_TOKEN_BEDROCK", "AWS_REGION"],
                ["AWS_BEARER_TOKEN_BEDROCK", "AWS_DEFAULT_REGION"],
                ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"],
                ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION"],
            ],
        }],
    });
    assert.deepEqual(providerReadiness("amazon-bedrock", {
        AWS_BEARER_TOKEN_BEDROCK: "bearer",
        AWS_REGION: "us-east-1",
    }), { ready: true, causes: [] });
    assert.deepEqual(providerReadiness("amazon-bedrock", {
        AWS_ACCESS_KEY_ID: "access",
        AWS_SECRET_ACCESS_KEY: "secret",
    }), {
        ready: false,
        causes: [{
            kind: "configuration",
            alternatives: [["AWS_REGION"], ["AWS_DEFAULT_REGION"]],
        }],
    });
});

test("{§provider-configuration} {§provider-sdk-boundary}: Google Vertex readiness, Express API key streaming, and compatible gateway cost accounting", async (t) => {
    assert.deepEqual(providerReadiness("google-vertex", {}), {
        ready: false,
        causes: [{
            kind: "credential",
            alternatives: [
                ["GOOGLE_CLOUD_API_KEY"],
                ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION"],
                ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"],
            ],
        }],
    });
    assert.deepEqual(providerReadiness("google-vertex", { GOOGLE_CLOUD_API_KEY: "vertex-express-key" }), {
        ready: true,
        causes: [],
    });
    assert.deepEqual(providerReadiness("google-vertex", { GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp/sa.json" }), {
        ready: false,
        causes: [
            { kind: "configuration", alternatives: [["GOOGLE_VERTEX_PROJECT"], ["GOOGLE_CLOUD_PROJECT"], ["GCLOUD_PROJECT"]] },
            { kind: "configuration", alternatives: [["GOOGLE_VERTEX_LOCATION"], ["GOOGLE_CLOUD_LOCATION"]] },
        ],
    });
    assert.deepEqual(providerReadiness("google-vertex", {
        GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp/sa.json",
        GOOGLE_VERTEX_PROJECT: "demo-proj",
        GOOGLE_VERTEX_LOCATION: "us-central1",
    }), { ready: true, causes: [] });
    assert.deepEqual(providerCredentialSpecs("google-vertex", {}), {
        credentialKeys: ["GOOGLE_CLOUD_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_VERTEX_PROJECT", "GOOGLE_VERTEX_LOCATION"],
        baseUrlKey: "PLURNK_PROVIDERS_PROVIDER_GOOGLE_VERTEX_BASE_URL",
    });

    const seenUrls: string[] = [];
    t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
        const url = requestUrl(input);
        seenUrls.push(url);
        if (url.includes("aiplatform.googleapis.com")) {
            return new Response(`data: ${JSON.stringify({
                responseId: "vertex-resp-1",
                modelVersion: "gemini-3-flash-preview",
                candidates: [{ content: { role: "model", parts: [{ text: "vertex-ok" }] }, finishReason: "STOP" }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
            })}\n\n`, { headers: { "content-type": "text/event-stream" } });
        }
        if (url.endsWith("/models")) {
            return new Response(JSON.stringify({ data: [{ id: "gw-model", context_length: 64_000 }] }), {
                headers: { "content-type": "application/json" },
            });
        }
        return new Response([
            `data: ${JSON.stringify({
                id: "gw-1",
                object: "chat.completion.chunk",
                created: 1,
                model: "gw-model",
                choices: [{ index: 0, delta: { content: "gateway-ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50, cost: 0.00125 },
            })}`,
            "data: [DONE]",
            "",
        ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    });

    const vertex = catalogProviderFromEnv("google-vertex", withProviderDefaults({
        GOOGLE_CLOUD_API_KEY: "vertex-express-key",
    }), "gemini-3-flash-preview");
    assert.ok(vertex !== null);
    const vertexRes = await vertex.generate({ sessionId: "vertex-session", messages: [{ role: "user", content: "hi" }] });
    assert.equal(vertexRes.assistant.content, "vertex-ok");
    assert.ok(seenUrls.some((url) => url.includes("aiplatform.googleapis.com")));
    assert.equal(vertexRes.accounting[0]?.cost.kind, "estimated");

    const gateway = await loadActiveProvider(withProviderDefaults({
        PLURNK_MODEL: "gw",
        PLURNK_MODEL_gw: "litellm/gw-model",
        PLURNK_PROVIDERS_PROVIDER_LITELLM_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_LITELLM_BASE_URL: "https://gateway.example.test/v1",
        PLURNK_PROVIDERS_PROVIDER_LITELLM_API_KEY_ENV: "LITELLM_API_KEY",
        LITELLM_API_KEY: "gw-secret",
    }));
    const gwRes = await gateway.generate({ sessionId: "gw-session", messages: [{ role: "user", content: "hi" }] });
    assert.equal(gwRes.assistant.content, "gateway-ok");
    assert.deepEqual(gwRes.accounting[0]?.cost, {
        kind: "charged",
        amount: { amount: "0.00125", currency: "USD" },
        source: "OpenAI-compatible response usage.cost",
    });
});

test("{§provider-configuration}: operator-declared unauthenticated compatible endpoints are ready without an invented credential", () => {
    assert.deepEqual(providerReadiness("acme", {
        PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_ACME_BASE_URL: "http://127.0.0.1:9000/v1",
    }), { ready: true, causes: [] });
    assert.deepEqual(providerReadiness("rtx", {
        PLURNK_PROVIDERS_PROVIDER_RTX_ADAPTER: "llama-server",
        PLURNK_PROVIDERS_PROVIDER_RTX_BASE_URL: "http://127.0.0.1:11435",
    }), { ready: true, causes: [] });
    const authedRtxEnv = {
        PLURNK_PROVIDERS_PROVIDER_RTX_ADAPTER: "llama-server",
        PLURNK_PROVIDERS_PROVIDER_RTX_BASE_URL: "http://127.0.0.1:11435",
        PLURNK_PROVIDERS_PROVIDER_RTX_API_KEY_ENV: "RTX_BEARER_TOKEN",
    };
    assert.deepEqual(providerReadiness("rtx", authedRtxEnv), {
        ready: false,
        causes: [{ kind: "credential", alternatives: [["RTX_BEARER_TOKEN"]] }],
    });
    assert.deepEqual(routeReadiness({ alias: "local", provider: "rtx", model: "qwen3-coder" }, authedRtxEnv), {
        ready: false,
        causes: [{ kind: "credential", alternatives: [["RTX_BEARER_TOKEN"]] }],
    });
    assert.deepEqual(
        routeReadiness({ alias: "local", provider: "rtx", model: "qwen3-coder" }, { ...authedRtxEnv, RTX_BEARER_TOKEN: "secret" }),
        { ready: true, causes: [] },
    );
    assert.deepEqual(providerCredentialSpecs("rtx", authedRtxEnv), {
        credentialKeys: ["RTX_BEARER_TOKEN"],
        baseUrlKey: "PLURNK_PROVIDERS_PROVIDER_RTX_BASE_URL",
    });
});

test("{§provider-configuration}: an authenticated operator declaration defaults to <ID>_API_KEY when _API_KEY_ENV and _API_KEY_FILE are omitted (#1856)", () => {
    const env = {
        PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "openai",
    };
    assert.deepEqual(providerReadiness("acme", env), {
        ready: false,
        causes: [{
            kind: "credential",
            alternatives: [["ACME_API_KEY"]],
        }],
    });
    assert.throws(
        () => createProviderModel("acme", "model", env),
        /ACME_API_KEY must be set/,
    );
    assert.deepEqual(providerReadiness("acme", { ...env, ACME_API_KEY: "sk-acme-default" }), {
        ready: true,
        causes: [],
    });
    const configured = createProviderModel("acme", "gpt-5.4", { ...env, ACME_API_KEY: "sk-acme-default" });
    assert.equal(configured?.providerModel?.apiKey, "sk-acme-default");
});

test("{§provider-configuration}: routeReadiness validates configured model routes while exempting uncataloged local openai/ollama routes", () => {
    const missingDeepseek = routeReadiness({ provider: "deepseek", model: "deepseek-v4-flash" }, {});
    assert.deepEqual(missingDeepseek, {
        ready: false,
        causes: [{
            kind: "credential",
            alternatives: [["DEEPSEEK_API_KEY"]],
        }],
    });
    assert.equal(formatModelReadinessCauses(missingDeepseek), "DEEPSEEK_API_KEY");
    assert.deepEqual(
        routeReadiness({ provider: "deepseek", model: "deepseek-v4-flash" }, { DEEPSEEK_API_KEY: "secret-key" }),
        { ready: true, causes: [] },
    );
    assert.deepEqual(
        routeReadiness({ alias: "fast", provider: "openai", model: "gpt-5.4" }, {}),
        {
            ready: false,
            causes: [{
                kind: "credential",
                alternatives: [["OPENAI_API_KEY"]],
            }],
        },
    );
    assert.equal(routeReadiness({ alias: "local", provider: "openai", model: "qwen", baseUrl: "http://127.0.0.1:8080/v1" }, {}), null);
    assert.equal(routeReadiness({ provider: "ollama", model: "qwen2.5-coder" }, {}), null);
});

test("{§provider-sdk-boundary} createProviderModel constructs Cerebras from Models.dev facts", () => {
    const sdk = createProviderModel("cerebras", "gemma-4-31b", {
        CEREBRAS_API_KEY: "test-key",
    });
    assert.notEqual(sdk, null);
    assert.equal(sdk?.catalog?.adapter, "cerebras");
    assert.notEqual(sdk?.providerModel, undefined);
    assert.equal(sdk?.compatible, undefined);
});

test("{§provider-effort} adapter construction does not freeze request-local reasoning controls", () => {
    const model = createProviderModel("openrouter", "z-ai/glm-5.3-flash", {
        OPENROUTER_API_KEY: "test-key",
    })?.providerModel;
    assert.ok(model);
    assert.equal("settings" in model, false);
});

test("{§provider-request-authority} attribution rejects malformed URLs", () => {
    assert.throws(
        () => createProviderModel("openrouter", "openai/gpt-5", {
            OPENROUTER_API_KEY: "key",
            PLURNK_PROVIDERS_PROVIDER_OPENROUTER_APP_URL: "plurnk",
        }),
        /PLURNK_PROVIDERS_PROVIDER_OPENROUTER_APP_URL must be an absolute HTTP\(S\) URL/,
    );
});

test("{§provider-monetary-evidence} createProviderModel attaches DeepInfra's documented response-cost normalizer", () => {
    const sdk = createProviderModel("deepinfra", "zai-org/GLM-5.2", {
        DEEPINFRA_API_KEY: "test-key",
    });
    assert.notEqual(sdk?.providerModel, undefined);
    assert.deepEqual(sdk?.normalizeCost?.({
        usage: { estimated_cost: 5.04e-5 },
        response: { id: "response-1" },
    }), {
        kind: "estimated",
        amount: { amount: "0.0000504", currency: "USD" },
        source: "DeepInfra response usage.estimated_cost",
    });
});

test("{§model-fact-resolution} catalog credential names are law without any package or operator alias", () => {
    const sdk = createProviderModel("cloudflare-workers-ai", "@cf/google/gemma-4-26b-a4b-it", withProviderDefaults({
        CLOUDFLARE_ACCOUNT_ID: "account",
        CLOUDFLARE_API_KEY: "key",
    }));
    assert.equal(sdk?.providerModel, undefined);
    assert.deepEqual(sdk?.compatible, {
        url: "https://api.cloudflare.com/client/v4/accounts/account/ai/v1/chat/completions",
        headers: { Authorization: "Bearer key" },
    });
    assert.deepEqual(sdk?.cacheAffinity, { target: "header", name: "x-session-affinity" });
});

test("{§model-fact-resolution} an operator credential override holds one exact name", () => {
    const sdk = createProviderModel("cloudflare-workers-ai", "@cf/google/gemma-4-26b-a4b-it", {
        CLOUDFLARE_ACCOUNT_ID: "account",
        MY_ORG_CLOUDFLARE_KEY: "key",
        PLURNK_PROVIDERS_PROVIDER_CLOUDFLARE_WORKERS_AI_API_KEY_ENV: "MY_ORG_CLOUDFLARE_KEY",
    });
    assert.deepEqual(sdk?.compatible, {
        url: "https://api.cloudflare.com/client/v4/accounts/account/ai/v1/chat/completions",
        headers: { Authorization: "Bearer key" },
    });
});

test("{§model-fact-resolution} ordered credential fallbacks are rejected at construction", () => {
    assert.throws(
        () => createProviderModel("cloudflare-workers-ai", "@cf/google/gemma-4-26b-a4b-it", {
            CLOUDFLARE_ACCOUNT_ID: "account",
            CLOUDFLARE_API_TOKEN: "token",
            PLURNK_PROVIDERS_PROVIDER_CLOUDFLARE_WORKERS_AI_API_KEY_ENV: "CLOUDFLARE_API_TOKEN,CLOUDFLARE_API_KEY",
        }),
        /one exact name, never an ordered fallback/,
    );
    assert.throws(
        () => createProviderModel("acme", "model", {
            PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_ENV: "ACME_API_KEY,ACME_TOKEN",
        }),
        /one exact name, never an ordered fallback/,
    );
});

test("{§provider-sdk-boundary} the adapter supplies each documented cache-affinity projection", () => {
    assert.deepEqual(
        createProviderModel("openai", "gpt-4.1-mini", withProviderDefaults({ OPENAI_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("deepinfra", "zai-org/GLM-5.2", withProviderDefaults({ DEEPINFRA_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("xai", "grok-4.20-0309-reasoning", withProviderDefaults({ XAI_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("moonshotai", "kimi-k2.6", withProviderDefaults({ MOONSHOT_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("moonshotai-cn", "kimi-k2.6", withProviderDefaults({ MOONSHOT_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("kimi-code-plan-global", "k3", withProviderDefaults({ KIMI_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("kimi-code-plan-cn", "k3", withProviderDefaults({ KIMI_API_KEY: "key" }))?.cacheAffinity,
        { target: "body", name: "prompt_cache_key" },
    );
    assert.deepEqual(
        createProviderModel("openrouter", "openai/gpt-5", withProviderDefaults({ OPENROUTER_API_KEY: "key" }))?.cacheAffinity,
        { target: "header", name: "x-session-id" },
    );
    assert.deepEqual(
        createProviderModel("fireworks-ai", "accounts/fireworks/models/test", withProviderDefaults({ FIREWORKS_API_KEY: "key" }))?.cacheAffinity,
        { target: "header", name: "x-session-affinity" },
    );
    assert.equal(createProviderModel("cerebras", "gemma-4-31b", { CEREBRAS_API_KEY: "key" })?.cacheAffinity, undefined);
});

test("{§provider-sdk-boundary} explicit prompt-cache breakpoints exist only where a provider route supports them", () => {
    const breakpoints = (provider: string, model: string, env: NodeJS.ProcessEnv) =>
        createProviderModel(provider, model, withProviderDefaults(env))?.promptCacheBreakpoints;
    assert.equal(breakpoints("anthropic", "claude-sonnet-4-6", { ANTHROPIC_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("minimax", "MiniMax-M2.1", { MINIMAX_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("minimax-cn", "MiniMax-M2.1", { MINIMAX_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("minimax-coding-plan", "MiniMax-M2.1", { MINIMAX_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("minimax-cn-coding-plan", "MiniMax-M2.1", { MINIMAX_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("openrouter", "anthropic/claude-sonnet-4.6", { OPENROUTER_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("openrouter", "~anthropic/claude-sonnet-latest", { OPENROUTER_API_KEY: "key" }), "ephemeral");
    assert.equal(breakpoints("amazon-bedrock", "us.anthropic.claude-sonnet-4-6", { AWS_BEARER_TOKEN_BEDROCK: "key", AWS_REGION: "us-east-1" }), "ephemeral");
    assert.equal(breakpoints("amazon-bedrock", "global.anthropic.claude-opus-5", { AWS_BEARER_TOKEN_BEDROCK: "key", AWS_REGION: "us-east-1" }), "ephemeral");
    assert.equal(breakpoints("openai", "gpt-5.6", { OPENAI_API_KEY: "key" }), "openai-explicit");
    assert.equal(breakpoints("openai", "gpt-6-luna", { OPENAI_API_KEY: "key" }), "openai-explicit");
    assert.equal(breakpoints("openrouter", "openai/gpt-6-luna", { OPENROUTER_API_KEY: "key" }), "openai-explicit");
    assert.equal(breakpoints("openrouter", "~openai/gpt-sol-latest", { OPENROUTER_API_KEY: "key" }), "openai-explicit");
    assert.equal(breakpoints("openai", "gpt-5.5", { OPENAI_API_KEY: "key" }), undefined);
    assert.equal(breakpoints("openrouter", "openai/gpt-5.5", { OPENROUTER_API_KEY: "key" }), undefined);
    assert.equal(breakpoints("openrouter", "~openai/gpt-mini-latest", { OPENROUTER_API_KEY: "key" }), undefined);
    assert.equal(breakpoints("openrouter", "openai/gpt-6-luna-decisions", { OPENROUTER_API_KEY: "key" }), undefined);
    assert.equal(breakpoints("amazon-bedrock", "anthropic.claude-3-sonnet-20240229-v1:0", { AWS_BEARER_TOKEN_BEDROCK: "key", AWS_REGION: "us-east-1" }), undefined);
    assert.equal(breakpoints("amazon-bedrock", "amazon.nova-pro-v1:0", { AWS_BEARER_TOKEN_BEDROCK: "key", AWS_REGION: "us-east-1" }), undefined);
    assert.equal(breakpoints("openrouter", "openai/gpt-5", { OPENROUTER_API_KEY: "key" }), undefined);
    assert.equal(breakpoints("deepseek", "deepseek-v4-flash", { DEEPSEEK_API_KEY: "key" }), undefined);
    assert.equal(breakpoints("subconscious", "subconscious/glm-5.3-marathon", { SUBCONSCIOUS_API_KEY: "key" }), undefined, "another provider on the Anthropic adapter declares none");

    // Custom operator-declared proxy providers retain prompt-cache breakpoints and affinity by catalog.adapter (#1863).
    assert.equal(breakpoints("corp-claude", "claude-sonnet-4-6", {
        PLURNK_PROVIDERS_PROVIDER_CORP_CLAUDE_ADAPTER: "anthropic",
        PLURNK_PROVIDERS_PROVIDER_CORP_CLAUDE_BASE_URL: "https://anthropic.corp.test",
        CORP_CLAUDE_API_KEY: "sk-corp-anth",
    }), "ephemeral");
    assert.equal(breakpoints("corp-bedrock", "us.anthropic.claude-sonnet-4-6", {
        PLURNK_PROVIDERS_PROVIDER_CORP_BEDROCK_ADAPTER: "amazon-bedrock",
        PLURNK_PROVIDERS_PROVIDER_CORP_BEDROCK_BASE_URL: "https://bedrock.corp.test",
        AWS_BEARER_TOKEN_BEDROCK: "tok",
    }), "ephemeral");
    const corpOpenAI = createProviderModel("corp-openai", "gpt-5.6", withProviderDefaults({
        PLURNK_PROVIDERS_PROVIDER_CORP_OPENAI_ADAPTER: "openai",
        PLURNK_PROVIDERS_PROVIDER_CORP_OPENAI_BASE_URL: "https://openai.corp.test/v1",
        CORP_OPENAI_API_KEY: "sk-corp-oai",
    }));
    assert.equal(corpOpenAI?.promptCacheBreakpoints, "openai-explicit");
    assert.deepEqual(corpOpenAI?.cacheAffinity, { target: "body", name: "prompt_cache_key" });

    // OpenAI shape === "responses" (from catalog provider.shape or PLURNK_PROVIDERS_PROVIDER_<ID>_SHAPE=responses) routes to openai-responses (#1863).
    const catalogResponses = createProviderModel("aixy", "openai/gpt-6-luna", withProviderDefaults({
        AIXY_API_KEY: "sk-aixy",
    }));
    assert.equal(catalogResponses?.providerModel?.api, "openai-responses");
    const customResponses = createProviderModel("corp-oai-resp", "gpt-5.4", withProviderDefaults({
        PLURNK_PROVIDERS_PROVIDER_CORP_OAI_RESP_ADAPTER: "openai",
        PLURNK_PROVIDERS_PROVIDER_CORP_OAI_RESP_SHAPE: "responses",
        PLURNK_PROVIDERS_PROVIDER_CORP_OAI_RESP_BASE_URL: "https://openai.corp.test/v1",
        CORP_OAI_RESP_API_KEY: "sk-resp",
    }));
    assert.equal(customResponses?.providerModel?.api, "openai-responses");
    assert.equal(customResponses?.providerModel?.baseUrl, "https://openai.corp.test/v1");
});

test("{§provider-sdk-boundary} an operator-declared compatible provider receives no guessed cache extension", () => {
    const sdk = createProviderModel("acme", "model", {
        ACME_API_KEY: "key",
        PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_ACME_BASE_URL: "https://api.acme.test/v1",
        PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_ENV: "ACME_API_KEY",
    });
    assert.equal(sdk?.cacheAffinity, undefined);
    assert.equal(sdk?.promptCacheBreakpoints, undefined);
});

test("{§provider-configuration} a cataloged compatible provider fails before transport when its declared credential is absent", () => {
    assert.throws(
        () => createProviderModel("deepseek", "deepseek-v4-flash", {}),
        /deepseek provider: DEEPSEEK_API_KEY must be set/,
    );
});

test("{§model-fact-resolution} createProviderModel fails clearly for a declared but unsupported adapter", () => {
    assert.throws(
        () => createProviderModel("acme", "model", {
            PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "acme-custom",
        }),
        /unsupported provider adapter acme-custom/,
    );
});

// {§model-fact-resolution}: the catalog admits a provider only for an adapter it names, so every admitted
// provider constructs; an adapter on the generator's list without a construction here is a route that reports ready
// and then cannot run.
test("{§model-fact-resolution} every catalog provider constructs a model through its adapter", async () => {
    const { catalogSnapshot, lookupProvider } = await import("@plurnk/plurnk-models");
    const failures: string[] = [];
    for (const [provider, models] of Object.entries(catalogSnapshot())) {
        const info = lookupProvider(provider)!;
        const model = Object.keys(models)[0];
        const env = withProviderDefaults(Object.fromEntries(info.env.map((name) => [name, "test-value"])));
        try { if (createProviderModel(provider, model, env) === null) failures.push(`${provider} (${info.adapter}): no model`); }
        catch (cause) { failures.push(`${provider} (${info.adapter}): ${(cause as Error).message}`); }
    }
    assert.deepEqual(failures, []);
});

{
// {§provider-request-authority} — a configured service tier or logprobs count reaches a native route only
// through the option its adapter documents, and a control the adapter does not document is named, never
// dropped in silence (#988). Requests are captured as serialized; nothing leaves the host.

const KEYS = {
    OPENAI_API_KEY: "k", GROQ_API_KEY: "k", CEREBRAS_API_KEY: "k", MISTRAL_API_KEY: "k",
    XAI_API_KEY: "k", GOOGLE_GENERATIVE_AI_API_KEY: "k", ANTHROPIC_API_KEY: "k",
};

const nativeProvider = (provider: string, model: string, extra: Partial<ModelProviderConfig> = {}): ModelProvider => {
    const sdk = createProviderModel(provider, model, KEYS);
    assert.ok(sdk?.providerModel, `${provider} is a native route`);
    return new ModelProvider({
        model, providerModel: sdk.providerModel, fetchTimeoutMs: 5000, operationTimeoutMs: 5000,
        retryAttempts: 0, temperature: null, repeatPenalty: null, effort: { mode: "off", budget: null },
        ...(sdk.requestControls === undefined ? {} : { requestControls: sdk.requestControls }),
        ...extra,
    });
};

const captureBodies = (respond: (body: Record<string, unknown>) => Response): Array<Record<string, unknown>> => {
    const bodies: Array<Record<string, unknown>> = [];
    mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
        const body = JSON.parse(requestBody(init)) as Record<string, unknown>;
        bodies.push(body);
        return respond(body);
    });
    return bodies;
};

const openAiReply = (): Response => {
    const logprobs = { content: [{ token: "ok", logprob: -0.25, bytes: [111, 107], top_logprobs: [{ token: "ok", logprob: -0.25, bytes: [111, 107] }] }] };
    const chunks = [
        { id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-4.1", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, logprobs, finish_reason: null }] },
        { id: "c", object: "chat.completion.chunk", created: 1, model: "gpt-4.1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
    ];
    return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}`).join("\n\n")}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
};

test("{§provider-request-authority} the native OpenAI route sends the service tier and logprobs it was configured with", async (t) => {
    t.after(() => mock.restoreAll());
    const bodies = captureBodies(openAiReply);
    const provider = nativeProvider("openai", "gpt-4.1", { serviceTier: "priority", topLogprobs: 3 });
    const result = await provider.generate({ sessionId: "w", messages: [{ role: "user", content: "hello" }] });
    assert.equal(result.assistant.content, "ok");
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].service_tier, "priority", "the tier rides the adapter's documented option");
    assert.equal(bodies[0].logprobs, true);
    assert.equal(bodies[0].top_logprobs, 3);
    assert.equal(result.assistant.logprobs?.[0]?.token, "ok", "the requested evidence comes back");
});

test("{§provider-request-authority} logprobs count 0 asks for the chosen token only", async (t) => {
    t.after(() => mock.restoreAll());
    const bodies = captureBodies(openAiReply);
    await nativeProvider("openai", "gpt-4.1", { topLogprobs: 0 }).generate({ sessionId: "w", messages: [{ role: "user", content: "hello" }] });
    assert.equal(bodies[0].logprobs, true);
    assert.equal(bodies[0].top_logprobs, 0, "no alternative tokens are requested");
});

// Each adapter that documents a service tier serializes the configured value; the reply need not parse.
for (const [provider, model, tier] of [
    ["groq", "llama-3.3-70b-versatile", "flex"],
    ["cerebras", "gemma-4-31b", "flex"],
    ["xai", "grok-4", "priority"],
    ["google", "gemini-2.5-pro", "flex"],
    ["anthropic", "claude-sonnet-4-5", "auto"],
] as const) {
    test(`{§provider-request-authority} ${provider} receives its documented service tier`, async (t) => {
        t.after(() => mock.restoreAll());
        const bodies = captureBodies(() => new Response("{}", { status: 500 }));
        await nativeProvider(provider, model, { serviceTier: tier })
            .generate({ sessionId: "w", messages: [{ role: "user", content: "hello" }] })
            .catch(() => undefined);
        assert.equal(bodies.length, 1, "one request was serialized");
        assert.match(JSON.stringify(bodies[0]), new RegExp(`"(service_tier|serviceTier)":"${tier}"`, "u"));
    });
}

test("{§provider-request-authority} a control the adapter does not document is named once and not sent", async (t) => {
    t.after(() => mock.restoreAll());
    resetEmittedWarnings();
    const warned: string[] = [];
    mock.method(process, "emitWarning", (message: string, options: { code?: string }) => { warned.push(`${options.code}: ${message}`); });
    const bodies = captureBodies(() => new Response("{}", { status: 500 }));
    for (let i = 0; i < 2; i++) nativeProvider("mistral", "mistral-large-latest", { serviceTier: "flex", topLogprobs: 2 });
    await nativeProvider("mistral", "mistral-large-latest", { serviceTier: "flex", topLogprobs: 2 })
        .generate({ sessionId: "w", messages: [{ role: "user", content: "hello" }] })
        .catch(() => undefined);
    const named = warned.filter((line) => line.startsWith("PLURNK_REQUEST_CONTROL_UNSUPPORTED"));
    assert.equal(named.length, 2, "one warning per control, once per process");
    assert.match(named[0], /PLURNK_PROVIDERS_SERVICE_TIER is not a provider option this route's SDK \(mistral\) documents, so it is not sent/u);
    assert.match(named[1], /PLURNK_PROVIDERS_TOP_LOGPROBS/u);
    assert.doesNotMatch(JSON.stringify(bodies[0]), /tier|logprob/iu, "nothing undocumented reaches the wire");
});

test("{§provider-request-authority} a compatible route keeps its body fields and refuses native controls", () => {
    assert.throws(() => new ModelProvider({
        model: "m", url: "https://example.test/v1/chat/completions", fetchTimeoutMs: 5000, operationTimeoutMs: 5000,
        retryAttempts: 0, temperature: null, repeatPenalty: null, effort: { mode: "off", budget: null },
        requestControls: { namespace: "openai", serviceTier: true, logprobs: true },
    }), /native request controls require a model transport/u);
});

test("{§provider-request-authority} the catalog route carries the operator's tier and logprobs beside its cache key", async (t) => {
    t.after(() => mock.restoreAll());
    const bodies = captureBodies(openAiReply);
    const provider = catalogProviderFromEnv("openai", withProviderDefaults({
        OPENAI_API_KEY: "test-key",
        PLURNK_PROVIDERS_FETCH_TIMEOUT_MS: "1000",
        PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS: "3000",
        PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
        PLURNK_PROVIDERS_EFFORT: "off",
        PLURNK_PROVIDERS_CACHE_AFFINITY: "1",
        PLURNK_PROVIDERS_SERVICE_TIER: "priority",
        PLURNK_PROVIDERS_TOP_LOGPROBS: "2",
    }), "gpt-4.1-mini");
    assert.ok(provider);
    await provider.generate({ sessionId: "w-1", messages: [{ role: "user", content: "hello" }] });
    assert.equal(bodies[0].service_tier, "priority");
    assert.equal(bodies[0].logprobs, true);
    assert.equal(bodies[0].top_logprobs, 2);
    assert.equal(bodies[0].prompt_cache_key, "w-1", "the controls merge into the namespace the cache key uses");
});

test("{§provider-interface} anthropic PDF document and openai-compatible audio attachments project onto their wire blocks", async (t) => {
    t.after(() => mock.restoreAll());
    const anthropicBodies = captureBodies(() => new Response([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg-pdf", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 0 } } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n\n"), { headers: { "content-type": "text/event-stream" } }));
    await nativeProvider("anthropic", "claude-sonnet-4-5").generate({
        sessionId: "pdf-1",
        messages: [{
            role: "user",
            content: [
                { type: "text", text: "Read this PDF." },
                { type: "file", mediaType: "application/pdf", data: new Uint8Array([0x25, 0x50, 0x44, 0x46]) },
            ],
        }],
    });
    const anthropicMessages = anthropicBodies[0]?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.deepEqual(anthropicMessages[0]?.content[1], {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" },
    });

    mock.restoreAll();
    const openaiBodies = captureBodies(openAiReply);
    await nativeProvider("openai", "gpt-4.1").generate({
        sessionId: "aud-1",
        messages: [{
            role: "user",
            content: [
                { type: "text", text: "Listen." },
                { type: "file", mediaType: "audio/wav", data: new Uint8Array([0x52, 0x49, 0x46, 0x46]) },
            ],
        }],
    });
    const openaiMessages = openaiBodies[0]?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.deepEqual(openaiMessages[0]?.content[1], {
        type: "input_audio",
        input_audio: { data: "UklGRg==", format: "wav" },
    });
});

test("{§provider-interface} {§provider-request-authority} non-image PDF and audio attachments project onto native wire blocks across OpenAI, Responses, Anthropic, Google, and Bedrock", async (t) => {
    t.after(() => mock.restoreAll());
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "JVBERg=="
    const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33]); // "SUQz"
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // "iVBORw=="

    // 1. OpenAI Chat Completions with tool history (pi-ai transformMessages path)
    const completionsBodies = captureBodies(openAiReply);
    await nativeProvider("openai", "gpt-4.1").generate({
        sessionId: "media-openai",
        messages: [
            { role: "user", content: "Inspect." },
            { role: "assistant", content: "", toolCalls: [{ id: "call-1", name: "mcp", arguments: { server: "fs", tool: "read", arguments: {} } }] },
            { role: "tool", toolCallId: "call-1", content: [{ type: "file", mediaType: "application/pdf", data: pdfBytes }] },
            {
                role: "user",
                content: [
                    { type: "text", text: "Check PDF and audio." },
                    { type: "file", mediaType: "application/pdf", data: pdfBytes },
                    { type: "file", mediaType: "audio/mpeg", data: mp3Bytes },
                ],
            },
        ],
    });
    const completionsMessages = completionsBodies[0]?.messages as Array<Record<string, unknown>>;
    assert.equal(completionsMessages[2]?.role, "tool");
    assert.equal(completionsMessages[2]?.content, "(see attached file)", "tool receipt never mislabels PDF as image");
    const lastOpenAiUser = completionsMessages.at(-1)?.content as Array<Record<string, unknown>>;
    assert.deepEqual(lastOpenAiUser.slice(-2), [
        {
            type: "file",
            file: { filename: "document.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
        },
        {
            type: "input_audio",
            input_audio: { data: "SUQz", format: "mp3" },
        },
    ]);

    // 2. OpenAI Responses API (xai)
    mock.restoreAll();
    const responsesBodies = captureBodies(() => new Response([
        `data: ${JSON.stringify({
            type: "response.completed",
            response: {
                id: "resp-1",
                status: "completed",
                model: "grok-4",
                output: [{ type: "message", id: "m-1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
                usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
            },
        })}`,
    ].join("\n\n") + "\n\n", { headers: { "content-type": "text/event-stream" } }));
    await nativeProvider("xai", "grok-4").generate({
        sessionId: "media-responses",
        messages: [{
            role: "user",
            content: [
                { type: "text", text: "Check both." },
                { type: "file", mediaType: "application/pdf", data: pdfBytes },
                { type: "file", mediaType: "audio/mpeg", data: mp3Bytes },
            ],
        }],
    });
    const responsesInput = responsesBodies[0]?.input as Array<{ role?: string; content?: Array<Record<string, unknown>> }>;
    assert.deepEqual(responsesInput[0]?.content?.slice(1), [
        { type: "input_file", filename: "document.pdf", file_data: "data:application/pdf;base64,JVBERg==" },
        { type: "input_audio", input_audio: { data: "SUQz", format: "mp3" } },
    ]);

    // 3. Anthropic Messages API inside tool_result
    mock.restoreAll();
    const anthropicBodies = captureBodies(() => new Response([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg-tr-pdf", model: "claude-sonnet-4-5", usage: { input_tokens: 10, output_tokens: 0 } } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    ].join("\n\n"), { headers: { "content-type": "text/event-stream" } }));
    await nativeProvider("anthropic", "claude-sonnet-4-5").generate({
        sessionId: "media-anthropic-tool",
        messages: [
            { role: "user", content: "Read PDF." },
            { role: "assistant", content: "", toolCalls: [{ id: "call-a", name: "mcp", arguments: { server: "fs", tool: "read", arguments: {} } }] },
            { role: "tool", toolCallId: "call-a", content: [{ type: "file", mediaType: "application/pdf", data: pdfBytes }] },
        ],
    });
    const anthropicMessages = anthropicBodies[0]?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const toolResultBlock = anthropicMessages[2]?.content[0] as { type: string; content: Array<Record<string, unknown>> };
    assert.equal(toolResultBlock.type, "tool_result");
    assert.deepEqual(toolResultBlock.content, [
        { type: "text", text: "(see attached file)" },
        {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" },
        },
    ]);

    // 4. Google Generative AI inlineData and non-image tool-result caption
    mock.restoreAll();
    const googleBodies = captureBodies(() => new Response(
        `data: ${JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } },
    ));
    await nativeProvider("google", "gemini-2.5-pro").generate({
        sessionId: "media-google",
        messages: [
            { role: "user", content: "Read PDF." },
            { role: "assistant", content: "", toolCalls: [{ id: "call-g", name: "mcp", arguments: { server: "fs", tool: "read", arguments: {} } }] },
            { role: "tool", toolCallId: "call-g", content: [{ type: "file", mediaType: "application/pdf", data: pdfBytes }] },
            {
                role: "user",
                content: [
                    { type: "text", text: "And listen." },
                    { type: "file", mediaType: "audio/mpeg", data: mp3Bytes },
                ],
            },
        ],
    });
    const googleContents = googleBodies[0]?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const fnResp = googleContents[2]?.parts[0]?.functionResponse as { response: { output: string }; parts: Array<Record<string, unknown>> };
    assert.match(fnResp.response.output, /^\(see attached file\)/u);
    assert.doesNotMatch(JSON.stringify(googleContents), /attached image|Tool result image/iu);
    assert.deepEqual(fnResp.parts, [
        { inlineData: { mimeType: "application/pdf", data: "JVBERg==" } },
        { inlineData: { mimeType: "audio/mpeg", data: "SUQz" } },
    ]);

    // 5. Amazon Bedrock ConverseStream native image, document, and audio blocks
    mock.restoreAll();
    let bedrockInput: Record<string, unknown> | undefined;
    mock.method(BedrockRuntimeClient.prototype, "send", async (command: { input: Record<string, unknown> }) => {
        bedrockInput = command.input;
        return {
            $metadata: { httpStatusCode: 200, requestId: "req-media" },
            stream: (async function* () {
                yield { messageStart: { role: "assistant" } };
                yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } };
                yield { contentBlockStop: { contentBlockIndex: 0 } };
                yield { messageStop: { stopReason: "end_turn" } };
                yield { metadata: { usage: { inputTokens: 8, outputTokens: 1, totalTokens: 9 }, metrics: { latencyMs: 1 } } };
            })(),
        };
    });
    const bedrockSdk = createProviderModel("amazon-bedrock", "fixture", {
        AWS_REGION: "us-east-1",
        AWS_BEARER_TOKEN_BEDROCK: "fixture-secret",
    })!;
    const bedrockProvider = new ModelProvider({
        model: "fixture",
        providerModel: bedrockSdk.providerModel,
        fetchTimeoutMs: 5000,
        operationTimeoutMs: 5000,
        retryAttempts: 0,
        temperature: null,
        repeatPenalty: null,
        effort: { mode: "off", budget: null },
    });
    await bedrockProvider.generate({
        sessionId: "media-bedrock",
        messages: [{
            role: "user",
            content: [
                { type: "text", text: "Inspect all three." },
                { type: "file", mediaType: "image/png", data: pngBytes },
                { type: "file", mediaType: "application/pdf", data: pdfBytes },
                { type: "file", mediaType: "audio/mpeg", data: mp3Bytes },
            ],
        }],
    });
    const bedrockMessages = bedrockInput?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    assert.equal(bedrockMessages[0]?.content.length, 4);
    assert.deepEqual(bedrockMessages[0]?.content[0], { text: "Inspect all three." });
    assert.equal((bedrockMessages[0]?.content[1]?.image as { format: string })?.format, "png");
    assert.deepEqual(bedrockMessages[0]?.content[2], {
        document: {
            format: "pdf",
            name: "document-1",
            source: { bytes: pdfBytes },
        },
    });
    assert.deepEqual(bedrockMessages[0]?.content[3], {
        audio: {
            format: "mpeg",
            source: { bytes: mp3Bytes },
        },
    });
});
}

{
const baseEnv = {
    PLURNK_MODEL: "sample_box",
    PLURNK_MODEL_sample_box: "fireworks-ai/accounts/fireworks/models/kimi-k3",
    FIREWORKS_API_KEY: "test-key",
    OPENAI_API_KEY: "test-key",
    PLURNK_PROVIDERS_EFFORT: "adaptive",
    PLURNK_PROVIDERS_RETRY_ATTEMPTS: "0",
    PLURNK_PROVIDERS_PROBE_ATTEMPTS: "1",
    PLURNK_PROVIDERS_PROBE_DELAY_MS: "0",
};

const installWire = () => {
    const calls: Record<string, unknown>[] = [];
    mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
        const url = requestUrl(input);
        if (url.endsWith("/models")) return Response.json({ data: [{ id: "local", meta: { n_ctx: 8192 } }] });
        if (url.endsWith("/props")) return Response.json({ total_slots: 1 });
        if (url.endsWith("/input_tokens")) return Response.json({ input_tokens: 2 });
        calls.push(JSON.parse(requestBody(init)) as Record<string, unknown>);
        return new Response([
            `data: ${JSON.stringify({
                id: "sampling-test",
                object: "chat.completion.chunk",
                created: 1,
                model: "test",
                choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
            })}`,
            "data: [DONE]",
        ].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
    });
    return calls;
};

const generateArgs = { sessionId: "sampling-test", messages: [{ role: "user" as const, content: "hello" }] };
const samplingKeys = new Set(["temperature", "top_p", "top_k", "presence_penalty", "frequency_penalty", "seed"]);
const samplingOf = (body: Record<string, unknown> | undefined) =>
    Object.fromEntries(Object.entries(body ?? {}).filter(([key]) => samplingKeys.has(key)));

test.afterEach(() => mock.restoreAll());

for (const [name, route] of [
    ["catalog compatible", "fireworks-ai/accounts/fireworks/models/kimi-k3"],
    ["native OpenAI adapter", "openai/gpt-4.1-mini"],
    ["local compatible", "openai/local-sampling-test"],
] as const) {
    test(`{§provider-configuration}: ${name} carries alias sampling to the wire and caller values win`, async () => {
        const calls = installWire();
        const topK = name === "native OpenAI adapter" ? {} : { PLURNK_PROVIDERS_TOP_K_SAMPLE_BOX: "40" };
        const provider = await loadActiveProvider({
            ...baseEnv,
            PLURNK_MODEL_sample_box: route,
            PLURNK_BASEURL_sample_box: "http://sampling.test/v1",
            PLURNK_PROVIDERS_TEMPERATURE: "0.6",
            PLURNK_PROVIDERS_TEMPERATURE_SAMPLE_BOX: "1",
            PLURNK_PROVIDERS_TOP_P: "0.95",
            PLURNK_PROVIDERS_TOP_P_SAMPLE_BOX: "1",
            ...topK,
            PLURNK_PROVIDERS_PRESENCE_PENALTY_SAMPLE_BOX: "0.25",
            PLURNK_PROVIDERS_FREQUENCY_PENALTY_SAMPLE_BOX: "-0.5",
            PLURNK_PROVIDERS_SEED_SAMPLE_BOX: "0",
        });
        assert.equal((await provider.generate(generateArgs)).assistant.content, "ok");
        assert.deepEqual(samplingOf(calls[0]), {
            temperature: 1,
            top_p: 1,
            ...(name === "native OpenAI adapter" ? {} : { top_k: 40 }),
            presence_penalty: 0.25,
            frequency_penalty: -0.5,
            seed: 0,
        });
        const sampling = {
            temperature: 0,
            top_p: 0.7,
            ...(name === "native OpenAI adapter" ? {} : { top_k: 10 }),
            presence_penalty: 0,
            frequency_penalty: 0,
            seed: 17,
        };
        await provider.generate({ ...generateArgs, sampling });
        assert.deepEqual(samplingOf(calls[1]), sampling);
    });

    test(`{§provider-configuration}: ${name} omits unset sampling and ignores other aliases`, async () => {
        const calls = installWire();
        const provider = await loadActiveProvider({
            ...baseEnv,
            PLURNK_MODEL_sample_box: route,
            PLURNK_BASEURL_sample_box: "http://sampling.test/v1",
            PLURNK_PROVIDERS_TOP_P_other: "0.5",
            PLURNK_PROVIDERS_TOP_K_other: "20",
            PLURNK_PROVIDERS_PRESENCE_PENALTY_other: "1",
            PLURNK_PROVIDERS_SEED_other: "42",
        });
        await provider.generate(generateArgs);
        assert.deepEqual(samplingOf(calls[0]), {});
    });
}

test("{§provider-configuration}: empty alias tuning retains the configured global value", async () => {
    const calls = installWire();
    const provider = await loadActiveProvider({ ...baseEnv, PLURNK_PROVIDERS_TOP_P: "0.8", PLURNK_PROVIDERS_TOP_P_sample_box: "" });
    await provider.generate(generateArgs);
    assert.deepEqual(samplingOf(calls[0]), { top_p: 0.8 });
});

test("{§provider-configuration}: numeric boundaries remain values, not absence", async () => {
    const calls = installWire();
    for (const value of [-2, 2]) {
        const provider = await loadActiveProvider({
            ...baseEnv,
            PLURNK_PROVIDERS_TOP_P_sample_box: "0",
            PLURNK_PROVIDERS_TOP_K_sample_box: "0",
            PLURNK_PROVIDERS_PRESENCE_PENALTY_sample_box: String(value),
            PLURNK_PROVIDERS_FREQUENCY_PENALTY_sample_box: String(value),
            PLURNK_PROVIDERS_SEED_sample_box: "-1",
        });
        await provider.generate(generateArgs);
        assert.deepEqual(samplingOf(calls.at(-1)), {
            top_p: 0, top_k: 0, presence_penalty: value, frequency_penalty: value, seed: -1,
        });
    }
});

test("{§provider-configuration}: native Google adapter maps every sampling control the current model takes", async () => {
    let config: Record<string, unknown> | undefined;
    mock.method(globalThis, "fetch", async (_input: string | URL | Request, init?: RequestInit) => {
        config = (JSON.parse(requestBody(init)) as { generationConfig: Record<string, unknown> }).generationConfig;
        return new Response(`data: ${JSON.stringify({
            responseId: "sampling-gemini",
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
        })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    });
    const provider = await loadActiveProvider({
        ...baseEnv,
        PLURNK_MODEL_sample_box: "google/gemini-flash-latest",
        GEMINI_API_KEY: "test-key",
        PLURNK_PROVIDERS_TEMPERATURE_sample_box: "0.6",
        PLURNK_PROVIDERS_TOP_P_sample_box: "0.9",
        PLURNK_PROVIDERS_TOP_K_sample_box: "40",
        PLURNK_PROVIDERS_PRESENCE_PENALTY_sample_box: "0.5",
        PLURNK_PROVIDERS_FREQUENCY_PENALTY_sample_box: "-0.5",
        PLURNK_PROVIDERS_SEED_sample_box: "42",
    });
    const result = await provider.generate(generateArgs);
    assert.equal(result.assistant.content, "ok");
    assert.ok(config);
    const { temperature, topP, topK, presencePenalty, frequencyPenalty, seed } = config;
    assert.deepEqual({ temperature, topP, topK, presencePenalty, frequencyPenalty, seed }, {
        temperature: 0.6, topP: 0.9, topK: 40, presencePenalty: 0.5, frequencyPenalty: -0.5, seed: 42,
    });
    assert.deepEqual(result.notices?.filter(({ kind }) => kind === "provider_warning") ?? [], []);
});

for (const [knob, values] of [
    ["TOP_P", ["-0.1", "1.1", "NaN", "Infinity"]],
    ["TOP_K", ["-1", "1.5", "NaN", "9007199254740992"]],
    ["PRESENCE_PENALTY", ["-2.1", "2.1", "NaN"]],
    ["FREQUENCY_PENALTY", ["-2.1", "2.1", "NaN"]],
    ["SEED", ["1.5", "NaN", "9007199254740992"]],
] as const) {
    test(`{§provider-configuration}: invalid ${knob} refuses before inference`, async () => {
        const calls = installWire();
        for (const value of values) {
            await assert.rejects(
                loadActiveProvider({ ...baseEnv, [`PLURNK_PROVIDERS_${knob}_sample_box`]: value }),
                new RegExp(`PLURNK_PROVIDERS_${knob} must`),
            );
        }
        assert.equal(calls.length, 0);
    });
}
}

test("{§model-fact-resolution} API_KEY_FILE matrix: cataloged, compatible, llama-server, mutual exclusion, and file validation (#1682)", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "plurnk-api-key-file-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const validKeyPath = join(dir, "bearer.key");
    writeFileSync(validKeyPath, "sk-file-token-123\r\n", { mode: 0o600 });

    // 1. Cataloged providers (OpenAI-completions + Anthropic) read trimmed key from API_KEY_FILE
    const deepseekEnv = { PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: validKeyPath };
    assert.deepEqual(providerReadiness("deepseek", deepseekEnv), { ready: true, causes: [] });
    assert.deepEqual(providerCredentialSpecs("deepseek", deepseekEnv), {
        credentialKeys: ["PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE"],
        baseUrlKey: "PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_BASE_URL",
    });
    const deepseekSdk = createProviderModel("deepseek", "deepseek-v4-flash", deepseekEnv);
    assert.deepEqual(deepseekSdk?.compatible?.headers, { Authorization: "Bearer sk-file-token-123" });

    const openAiSdk = createProviderModel("openai", "gpt-5.4", {
        PLURNK_PROVIDERS_PROVIDER_OPENAI_API_KEY_FILE: validKeyPath,
    });
    assert.equal(openAiSdk?.providerModel?.apiKey, "sk-file-token-123");

    const anthropicSdk = createProviderModel("anthropic", "claude-sonnet-4-6", {
        PLURNK_PROVIDERS_PROVIDER_ANTHROPIC_API_KEY_FILE: validKeyPath,
    });
    assert.equal(anthropicSdk?.providerModel?.apiKey, "sk-file-token-123");

    // 2. Custom openai-compatible & llama-server declarations + uncataloged openai/*
    for (const adapter of ["openai-compatible", "llama-server"] as const) {
        const customEnv = {
            PLURNK_PROVIDERS_PROVIDER_LOCALBOX_ADAPTER: adapter,
            PLURNK_PROVIDERS_PROVIDER_LOCALBOX_BASE_URL: "http://127.0.0.1:11435/v1",
            PLURNK_PROVIDERS_PROVIDER_LOCALBOX_API_KEY_FILE: validKeyPath,
        };
        assert.deepEqual(providerReadiness("localbox", customEnv), { ready: true, causes: [] });
        const sdk = createProviderModel("localbox", "qwen3-coder", customEnv);
        assert.deepEqual(sdk?.compatible?.headers, { Authorization: "Bearer sk-file-token-123" });
        const endpoint = resolveCompatibleEndpoint("localbox", customEnv);
        assert.deepEqual(endpoint.headers, { Authorization: "Bearer sk-file-token-123" });
    }
    const uncatalogedOpenAi = resolveCompatibleEndpoint("openai", {
        OPENAI_BASE_URL: "http://127.0.0.1:8080/v1",
        OPENAI_API_KEY: "sk-ignored-ambient",
        PLURNK_PROVIDERS_PROVIDER_OPENAI_API_KEY_FILE: validKeyPath,
    });
    assert.deepEqual(uncatalogedOpenAi.headers, { Authorization: "Bearer sk-file-token-123" });

    // 3. Mutual exclusion with API_KEY_ENV
    assert.throws(
        () => providerReadiness("deepseek", {
            PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_ENV: "DEEPSEEK_API_KEY",
            PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: validKeyPath,
        }),
        /mutually exclusive/,
    );

    // 4. Relative path rejected
    assert.throws(
        () => providerReadiness("deepseek", {
            PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: "relative/bearer.key",
        }),
        /must be an absolute file path/,
    );

    // 5. Missing and empty files report ready: false in providerReadiness and fail construction & offline validation
    const missingPath = join(dir, "missing.key");
    assert.deepEqual(
        providerReadiness("deepseek", { PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: missingPath }),
        {
            ready: false,
            causes: [{ kind: "credential", alternatives: [["PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE"]] }],
        },
    );
    assert.throws(
        () => createProviderModel("deepseek", "deepseek-v4-flash", {
            PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: missingPath,
        }),
        /file does not exist/,
    );
    assert.throws(
        () => validateProviderDeclarationsFromEnv({
            PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: missingPath,
        }),
        /file does not exist/,
    );

    const emptyPath = join(dir, "empty.key");
    writeFileSync(emptyPath, "\r\n");
    assert.deepEqual(
        providerReadiness("deepseek", { PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: emptyPath }),
        {
            ready: false,
            causes: [{ kind: "credential", alternatives: [["PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE"]] }],
        },
    );
    assert.throws(
        () => validateProviderDeclarationsFromEnv({
            PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: emptyPath,
        }),
        /must be non-empty/,
    );

    // 6. Directory, oversized (> 64 KiB), and invalid UTF-8 / NUL-byte files fail fast
    const subDir = join(dir, "adir");
    mkdirSync(subDir);
    assert.throws(
        () => providerReadiness("deepseek", { PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: subDir }),
        /must reference a regular file/,
    );

    const oversizedPath = join(dir, "oversized.key");
    writeFileSync(oversizedPath, "x".repeat(API_KEY_FILE_MAX_BYTES + 1));
    assert.throws(
        () => providerReadiness("deepseek", { PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: oversizedPath }),
        /exceeds the 65536-byte limit/,
    );

    const invalidUtf8Path = join(dir, "invalid-utf8.key");
    writeFileSync(invalidUtf8Path, Buffer.from([0xff, 0xfe, 0xfd]));
    assert.throws(
        () => providerReadiness("deepseek", { PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: invalidUtf8Path }),
        /must be valid UTF-8 text/,
    );

    validateProviderDeclarationsFromEnv(deepseekEnv);
});

test("{§provider-interface} {§provider-request-authority} bare outputSchema projects native structured-output fields across all 6 APIs and refuses non-bare calls (#1754)", async () => {
    const strictSchema = {
        type: "object",
        required: ["answer", "score"],
        properties: {
            answer: { type: "string" },
            score: { type: "integer" },
        },
    };
    const nonStrictSchema = {
        type: "object",
        required: ["answer"],
        properties: {
            answer: { type: "string" },
            optionalTag: { type: "string" },
        },
    };
    const expectedStrict = {
        ...strictSchema,
        additionalProperties: false,
    };

    const runHook = async (
        api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai" | "google-vertex" | "bedrock-converse-stream",
        outputSchema: Record<string, unknown>,
    ) => {
        const hook = createPiPayloadHook({
            effectiveModel: {
                id: "m",
                api,
                provider: "test",
                baseUrl: "https://example.test/v1",
            },
            callKind: "bare",
            outputSchema,
            messages: [{ role: "user", content: "Extract JSON." }],
            cacheBreakpoints: undefined,
            resolvedControls: {},
            bedrockMediaSlots: [],
        });
        return hook({ tools: [{ name: "mcp" }] });
    };

    const oaCompStrict = await runHook("openai-completions", strictSchema);
    assert.equal("tools" in oaCompStrict, false);
    assert.deepEqual(oaCompStrict.response_format, {
        type: "json_schema",
        json_schema: { name: "bare_output", strict: true, schema: expectedStrict },
    });

    const oaCompNonStrict = await runHook("openai-completions", nonStrictSchema);
    assert.deepEqual(oaCompNonStrict.response_format, {
        type: "json_schema",
        json_schema: { name: "bare_output", strict: false, schema: nonStrictSchema },
    });

    const oaResp = await runHook("openai-responses", strictSchema);
    assert.deepEqual(oaResp.text, {
        format: { type: "json_schema", name: "bare_output", strict: true, schema: expectedStrict },
    });

    const anth = await runHook("anthropic-messages", strictSchema);
    assert.deepEqual(anth.output_config, {
        format: { type: "json_schema", schema: expectedStrict },
    });

    for (const googleApi of ["google-generative-ai", "google-vertex"] as const) {
        const g = await runHook(googleApi, nonStrictSchema);
        assert.deepEqual(g.config, {
            responseMimeType: "application/json",
            responseJsonSchema: nonStrictSchema,
        });
    }

    const bedrock = await runHook("bedrock-converse-stream", strictSchema);
    assert.deepEqual(bedrock.outputConfig, {
        textFormat: {
            type: "json_schema",
            structure: {
                jsonSchema: {
                    name: "bare_output",
                    schema: JSON.stringify(expectedStrict),
                },
            },
        },
    });

    const mockProv = new Mock({
        contextWindow: 8192,
        responses: [{ assistant: { content: '{"answer":"ok","score":1}', reasoning: null } }],
    });
    await assert.rejects(
        () => mockProv.generate({
            sessionId: "s1",
            callKind: "emission",
            outputSchema: strictSchema,
            messages: [{ role: "user", content: "hi" }],
        }),
        /supported only when callKind is 'bare'/u,
    );
    await assert.rejects(
        () => mockProv.generate({
            sessionId: "s1",
            callKind: "bare",
            outputSchema: { type: "bogus" },
            messages: [{ role: "user", content: "hi" }],
        }),
        /invalid outputSchema/u,
    );
    const bareRes = await mockProv.generate({
        sessionId: "s1",
        callKind: "bare",
        outputSchema: strictSchema,
        messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(bareRes.assistant.content, '{"answer":"ok","score":1}');
    assert.deepEqual(mockProv.receivedOutputSchemas, [strictSchema]);

    const realProv = new ModelProvider({
        model: "local",
        url: "http://127.0.0.1:19999/v1/chat/completions",
        fetchTimeoutMs: 1000,
        operationTimeoutMs: 1000,
        retryAttempts: 0,
        temperature: null,
        repeatPenalty: null,
        effort: { mode: "off", budget: null },
    });
    await assert.rejects(
        () => realProv.generate({
            sessionId: "s1",
            callKind: "emission",
            outputSchema: strictSchema,
            messages: [{ role: "user", content: "hi" }],
        }),
        /supported only when callKind is 'bare'/u,
    );
});

test("{§model-fact-resolution} {§provider-configuration} custom providers bind arbitrary key names via _API_KEY_ENV while remaining keyless-ready on openai-compatible, and egress guards classify GuardBlockedError as 403 (#716)", async () => {
    const {
        assertProviderEgressTarget,
        assertProviderEgressUrlSyntax,
        providerEgressPolicyFromEnv,
        providerFetchFromPolicy,
    } = await import("./env.ts");
    const { RETRYABLE_PROVIDER_KINDS, toProviderError } = await import("./errors.ts");

    // 1. Keyless custom openai-compatible declaration invents zero credentials; _API_KEY_ENV binds any arbitrary key name.
    const customEnvKeyless: NodeJS.ProcessEnv = {
        PLURNK_PROVIDERS_PROVIDER_MY_GATEWAY_ADAPTER: "openai-compatible",
        PLURNK_PROVIDERS_PROVIDER_MY_GATEWAY_BASE_URL: "https://gw.example.test/v1",
    };
    assert.deepEqual(providerReadiness("my-gateway", customEnvKeyless), { ready: true, causes: [] });
    assert.deepEqual(providerCredentialSpecs("my-gateway", customEnvKeyless), {
        credentialKeys: [],
        baseUrlKey: "PLURNK_PROVIDERS_PROVIDER_MY_GATEWAY_BASE_URL",
    });

    // Omitting _ADAPTER when _BASE_URL is declared defaults ADAPTER to openai-compatible, and setting <ID>_API_KEY authenticates automatically (#1856).
    const baseUrlOnlyEnv: NodeJS.ProcessEnv = {
        PLURNK_PROVIDERS_PROVIDER_VLLM_BOX_BASE_URL: "http://127.0.0.1:8000",
    };
    assert.deepEqual(providerReadiness("vllm-box", baseUrlOnlyEnv), { ready: true, causes: [] });
    assert.equal(resolveCompatibleEndpoint("vllm-box", baseUrlOnlyEnv).url, "http://127.0.0.1:8000/v1/chat/completions");
    assert.deepEqual(resolveCompatibleEndpoint("vllm-box", baseUrlOnlyEnv).headers, {});
    const baseUrlWithDefaultKey: NodeJS.ProcessEnv = {
        ...baseUrlOnlyEnv,
        VLLM_BOX_API_KEY: "sk-vllm-default",
    };
    assert.deepEqual(providerCredentialSpecs("vllm-box", baseUrlWithDefaultKey), {
        credentialKeys: ["VLLM_BOX_API_KEY"],
        baseUrlKey: "PLURNK_PROVIDERS_PROVIDER_VLLM_BOX_BASE_URL",
    });
    assert.equal(resolveCompatibleEndpoint("vllm-box", baseUrlWithDefaultKey).headers.Authorization, "Bearer sk-vllm-default");

    // GOOGLE_GEMINI_BASE_URL normalizes bare origins to /v1beta and preserves explicit paths (#1856).
    const googleBareProxy = createProviderModel("google", "gemini-2.5-flash", {
        GEMINI_API_KEY: "gem-secret",
        GOOGLE_GEMINI_BASE_URL: "https://gemini-proxy.example.test",
    });
    assert.equal(googleBareProxy?.providerModel?.baseUrl, "https://gemini-proxy.example.test/v1beta");
    assert.equal(googleBareProxy?.endpoint, "https://gemini-proxy.example.test/v1beta");
    const googlePathProxy = createProviderModel("google", "gemini-2.5-flash", {
        GEMINI_API_KEY: "gem-secret",
        GOOGLE_GEMINI_BASE_URL: "https://gemini-proxy.example.test/gateway/v1beta/",
    });
    assert.equal(googlePathProxy?.providerModel?.baseUrl, "https://gemini-proxy.example.test/gateway/v1beta");

    // <CRED>_FILE secret-file convention works across cataloged and custom providers and rejects dual <CRED> + <CRED>_FILE (#1856).
    const secretDir = mkdtempSync(join(tmpdir(), "plurnk-cred-file-"));
    try {
        const keyFile = join(secretDir, "openai.key");
        writeFileSync(keyFile, "sk-from-cred-file\n", "utf8");
        assert.deepEqual(providerReadiness("openai", { OPENAI_API_KEY_FILE: keyFile }), { ready: true, causes: [] });
        assert.deepEqual(providerCredentialSpecs("openai", { OPENAI_API_KEY_FILE: keyFile }), {
            credentialKeys: ["OPENAI_API_KEY_FILE"],
            baseUrlKey: "OPENAI_BASE_URL",
        });
        const fromFile = createProviderModel("openai", "gpt-5.4", { OPENAI_API_KEY_FILE: keyFile });
        assert.equal(fromFile?.providerModel?.apiKey, "sk-from-cred-file");
        assert.throws(
            () => providerReadiness("openai", { OPENAI_API_KEY: "sk-inline", OPENAI_API_KEY_FILE: keyFile }),
            /OPENAI_API_KEY and OPENAI_API_KEY_FILE are mutually exclusive/u,
        );
        assert.deepEqual(providerReadiness("openai", { OPENAI_API_KEY_FILE: join(secretDir, "missing.key") }), {
            ready: false,
            causes: [{ kind: "credential", alternatives: [["OPENAI_API_KEY_FILE"]] }],
        });
        // OPENAI_API_BASE stays intact for v14.x compatibility (#1854).
        assert.equal(
            resolveCompatibleEndpoint("openai", { OPENAI_API_BASE: "http://127.0.0.1:8001", OPENAI_API_KEY_FILE: keyFile }).url,
            "http://127.0.0.1:8001/v1/chat/completions",
        );
    } finally {
        rmSync(secretDir, { recursive: true, force: true });
    }

    const customEnvKeyed: NodeJS.ProcessEnv = {
        ...customEnvKeyless,
        PLURNK_PROVIDERS_PROVIDER_MY_GATEWAY_API_KEY_ENV: "ARBITRARY_TENANT_TOKEN",
    };
    assert.deepEqual(providerReadiness("my-gateway", customEnvKeyed), {
        ready: false,
        causes: [{ kind: "credential", alternatives: [["ARBITRARY_TENANT_TOKEN"]] }],
    });
    assert.deepEqual(providerCredentialSpecs("my-gateway", customEnvKeyed), {
        credentialKeys: ["ARBITRARY_TENANT_TOKEN"],
        baseUrlKey: "PLURNK_PROVIDERS_PROVIDER_MY_GATEWAY_BASE_URL",
    });
    const resolvedKeyed = resolveCompatibleEndpoint("my-gateway", {
        ...customEnvKeyed,
        ARBITRARY_TENANT_TOKEN: "sk-arbitrary-custom-gw",
    });
    assert.equal(resolvedKeyed.headers.Authorization, "Bearer sk-arbitrary-custom-gw");

    // 2. Egress policy parsing, URL syntax guard, and fetch guard -> 403 non-retryable ProviderError.
    assert.deepEqual(providerEgressPolicyFromEnv({}, "my-gateway"), { publicOnly: false, httpsOnly: false });
    assert.deepEqual(providerEgressPolicyFromEnv({
        PLURNK_PROVIDERS_PUBLIC_ONLY: "1",
        PLURNK_PROVIDERS_HTTPS_ONLY: "1",
    }, "my-gateway"), { publicOnly: true, httpsOnly: true });
    assert.deepEqual(providerEgressPolicyFromEnv({
        PLURNK_PROVIDERS_HOSTS: '["api.openai.com", "*.anthropic.com"]',
    }, "my-gateway"), {
        publicOnly: false,
        httpsOnly: false,
        hosts: ["api.openai.com", "*.anthropic.com"],
    });
    assert.throws(
        () => providerEgressPolicyFromEnv({ PLURNK_PROVIDERS_PUBLIC_ONLY: "yes" }, "my-gateway"),
        /PLURNK_PROVIDERS_PUBLIC_ONLY must be "0" or "1"/u,
    );
    assert.throws(
        () => providerEgressPolicyFromEnv({ PLURNK_PROVIDERS_HOSTS: "not-json" }, "my-gateway"),
        /PLURNK_PROVIDERS_HOSTS must be a JSON array of host names/u,
    );

    const strictPolicy = { publicOnly: true, httpsOnly: true };
    const isForbiddenProviderError = (err: unknown): boolean => {
        const pe = toProviderError(err, "provider:my-gateway");
        return pe.kind === "unauthorized" && pe.status === 403 && !RETRYABLE_PROVIDER_KINDS.has(pe.kind);
    };
    assert.throws(
        () => assertProviderEgressUrlSyntax("http://example.com/v1", strictPolicy, "my-gateway"),
        isForbiddenProviderError,
    );
    await assert.rejects(
        () => assertProviderEgressTarget("https://127.0.0.1:8443/v1", strictPolicy, "my-gateway"),
        isForbiddenProviderError,
    );
    const guardedFetch = providerFetchFromPolicy(strictPolicy, "my-gateway");
    await assert.rejects(
        () => guardedFetch("https://127.0.0.1:8443/v1/models"),
        isForbiddenProviderError,
    );

    const hostsPolicy = providerEgressPolicyFromEnv({
        PLURNK_PROVIDERS_HOSTS: '["api.openai.com", "*.anthropic.com"]',
    }, "my-gateway");
    assert.doesNotThrow(() => assertProviderEgressUrlSyntax("https://api.openai.com/v1/models", hostsPolicy, "my-gateway"));
    assert.doesNotThrow(() => assertProviderEgressUrlSyntax("https://eu.anthropic.com/v1/messages", hostsPolicy, "my-gateway"));
    assert.throws(
        () => assertProviderEgressUrlSyntax("https://evil.example.com/v1", hostsPolicy, "my-gateway"),
        isForbiddenProviderError,
    );
    const hostsGuardedFetch = providerFetchFromPolicy(hostsPolicy, "my-gateway");
    await assert.rejects(
        () => hostsGuardedFetch("https://evil.example.com/v1/models"),
        isForbiddenProviderError,
    );
    const emptyHostsPolicy = providerEgressPolicyFromEnv({ PLURNK_PROVIDERS_HOSTS: "[]" }, "my-gateway");
    assert.throws(
        () => assertProviderEgressUrlSyntax("https://api.openai.com/v1", emptyHostsPolicy, "my-gateway"),
        isForbiddenProviderError,
    );
});
