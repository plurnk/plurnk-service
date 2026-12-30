import assert from "node:assert/strict";
import test from "node:test";
import { providers } from "@opencode-ai/models/snapshot";
import { projectCatalog } from "./generate.mjs";
import {
    SHIPPED_CATALOG_DB_PATH,
    openReadOnlyCatalog,
    rowToModelInfo,
    rowToProviderInfo,
} from "./store.ts";

const model = {
    name: "Example",
    limit: { context: 32_000, input: 28_000, output: 4_000 },
    attachment: true,
    reasoning: true,
    reasoning_options: [
        { type: "toggle" },
        { type: "effort", values: [null, "low", "high"] },
        { type: "budget_tokens", min: 128, max: 4096 },
    ],
    tool_call: true,
    modalities: { input: ["text", "image"], output: ["text"] },
    structured_output: false,
    temperature: true,
    interleaved: { field: "reasoning_content" },
    canonical_model_id: "example/example",
    provider: { shape: "responses" },
    cost: {
        input: 1,
        output: 2,
        reasoning: 3,
        cache_read: 0.1,
        cache_write: 1.2,
        tiers: [
            { input: 2, output: 4, cache_read: 0.2, tier: { type: "context", size: 200_000 } },
        ],
    },
};

const source = (entry = model) => ({
    example: {
        id: "example", name: "Example Provider", npm: "@ai-sdk/openai-compatible",
        api: "https://example.invalid/v1", env: ["EXAMPLE_API_KEY"], shape: "completions",
        models: { example: entry },
    },
});

test("{§model-catalog-projection} catalog projection preserves independent model facts and provider construction data", () => {
    assert.deepEqual(projectCatalog(source()), {
        providers: {
            example: {
                id: "example", name: "Example Provider", adapter: "openai-compatible",
                api: "https://example.invalid/v1", env: ["EXAMPLE_API_KEY"], shape: "completions",
            },
        },
        catalog: {
            example: {
                example: {
                    name: "Example", contextWindow: 32_000, maxInputTokens: 28_000,
                    maxOutputTokens: 4_000, attachment: true, reasoning: true,
                    reasoningOptions: model.reasoning_options,
                    toolCall: true, modalities: model.modalities,
                    structuredOutput: false, temperature: true,
                    interleaved: { field: "reasoning_content" },
                    canonicalModelId: "example/example",
                    shape: "responses",
                    cost: { inputPer1M: 1, outputPer1M: 2, reasoningPer1M: 3, cacheReadPer1M: 0.1, cacheWritePer1M: 1.2 },
                    costTiers: [{ contextOver: 200_000, inputPer1M: 2, outputPer1M: 4, cacheReadPer1M: 0.2 }],
                },
            },
        },
    });
});

test("{§model-catalog-projection} catalog projection excludes unsupported SDKs and models without usable context", () => {
    const db = source({ ...model, limit: { context: 0 } });
    db.unsupported = { ...db.example, npm: "@example/uninstalled-sdk", models: { example: model } };
    const result = projectCatalog(db);
    assert.deepEqual(result.catalog, {});
    assert.deepEqual(Object.keys(result.providers), ["example"]);
});

test("{§model-catalog-build} {§model-catalog-projection} catalog projection prunes non-text modalities and dedicated OCR/embedding/reranker/TTS/ASR models while keeping vision-language chat models", () => {
    const db = {
        example: {
            id: "example",
            name: "Example Provider",
            npm: "@ai-sdk/openai-compatible",
            api: "https://example.invalid/v1",
            env: ["EXAMPLE_API_KEY"],
            models: {
                "qwen-vl-max": { ...model, name: "Qwen-VL Max", modalities: { input: ["text", "image"], output: ["text"] } },
                "gpt-4o": { ...model, name: "GPT-4o", type: "chat", modalities: { input: ["text", "image"], output: ["text"] } },
                "typed-embed": { ...model, name: "MiniLM", type: "embedding", modalities: { input: ["text"], output: ["text"] } },
                "typed-rerank": { ...model, name: "CrossEncoder", type: "reranking", modalities: { input: ["text"], output: ["text"] } },
                "typed-image": { ...model, name: "Flash Image", type: "image", modalities: { input: ["text", "image"], output: ["text", "image"] } },
                "typed-moderation": { ...model, name: "Guardrail", type: "decision", modalities: { input: ["text"], output: ["text"] } },
                "typed-realtime": { ...model, name: "Live Audio", type: "realtime", modalities: { input: ["text", "audio"], output: ["text", "audio"] } },
                "image-gen": { ...model, name: "Image Gen", modalities: { input: ["text", "image"], output: ["image"] } },
                "asr-only": { ...model, name: "ASR Flash", modalities: { input: ["audio"], output: ["text"] } },
                "qwen-vl-ocr": { ...model, name: "Qwen-VL OCR", tool_call: false },
                "deepseek-ocr-2": { ...model, name: "DeepSeek OCR 2", family: "deepseek-ocr", tool_call: false },
                "paddlepaddle/paddleocr-vl": { ...model, name: "PaddleOCR VL", family: "paddleocr", tool_call: false },
                "allenai/olmOCR-2-7B": { ...model, name: "olmOCR 2 7B", family: "olmocr", tool_call: false },
                "lightonai/LightOnOCR-2-1B": { ...model, name: "LightOnOCR 2", family: "lightonocr", tool_call: true },
                "text-embedding-3-large": { ...model, name: "text-embedding-3-large", family: "text-embedding", tool_call: false },
                "bge-reranker-v2-m3": { ...model, name: "BGE Reranker v2 M3", family: "bge-reranker", tool_call: false },
                "gpt-4o-transcribe": { ...model, name: "GPT-4o Transcribe", family: "gpt", tool_call: true },
            },
        },
    };
    const projected = projectCatalog(db);
    assert.deepEqual(Object.keys(projected.catalog.example).toSorted(), ["gpt-4o", "qwen-vl-max"]);

    const upstreamProjected = projectCatalog(providers);
    assert.ok(upstreamProjected.catalog.alibaba?.["qwen3-vl-plus"] !== undefined);
    assert.equal(upstreamProjected.catalog.alibaba?.["qwen-vl-ocr"], undefined);
    assert.equal(upstreamProjected.catalog.openai?.["text-embedding-3-large"], undefined);
    assert.equal(upstreamProjected.catalog["nano-gpt"]?.["lightonai/LightOnOCR-2-1B"], undefined);
    assert.equal(upstreamProjected.catalog.digitalocean?.["all-mini-lm-l6-v2"], undefined);
    assert.equal(upstreamProjected.catalog["cloudflare-workers-ai"]?.["@cf/cloudflare/clef"], undefined);
    for (const providerModels of Object.values(upstreamProjected.catalog)) {
        for (const info of Object.values(providerModels)) {
            assert.ok(info.modalities.input.includes("text"));
            assert.ok(info.modalities.output.includes("text"));
        }
    }
});

test("{§model-catalog-projection} catalog projection does not invent missing optional limits, controls, or rates", () => {
    const result = projectCatalog(source({
        ...model, reasoning: false, reasoning_options: undefined,
        interleaved: undefined, canonical_model_id: undefined, provider: undefined,
        limit: { context: 1024 }, cost: { input: 1 },
    })).catalog.example.example;
    assert.equal(result.reasoning, false);
    for (const name of ["reasoningOptions", "maxInputTokens", "maxOutputTokens", "interleaved", "canonicalModelId", "shape", "cost", "costTiers"]) {
        assert.equal(Object.hasOwn(result, name), false, name);
    }
    const booleanInterleaved = projectCatalog(source({
        ...model,
        interleaved: true,
        cost: { input: 1, output: 2, context_over_200k: { input: 2.5, output: 5 } },
    })).catalog.example.example;
    assert.equal(booleanInterleaved.interleaved, true);
    assert.deepEqual(booleanInterleaved.costTiers, [{ contextOver: 200_000, inputPer1M: 2.5, outputPer1M: 5 }]);
});

for (const [change, message] of [
    [{ name: "" }, "has no display name"],
    [{ attachment: undefined }, "has no attachment capability fact"],
    [{ tool_call: undefined }, "has no tool_call capability fact"],
    [{ modalities: {} }, "has no modalities fact"],
    [{ reasoning_options: undefined }, "has no reasoning_options capability facts"],
    [{ reasoning_options: [{ type: "effort", values: ["imaginary"] }] }, "has invalid reasoning effort values"],
    [{ reasoning_options: [{ type: "unknown" }] }, "has an unknown reasoning option"],
    [{ interleaved: { field: "bogus" } }, "has invalid interleaved fact"],
]) {
    test(`{§model-catalog-projection} catalog projection rejects invalid upstream facts: ${message}`, () => {
        assert.throws(() => projectCatalog(source({ ...model, ...change })), {
            message: `Models.dev ${message.includes("capability facts") ? "reasoning model" : "model"} example/example ${message}`,
        });
    });
}

test("{§model-catalog-build} development SQLite snapshot is exactly the projection of the locked upstream snapshot", () => {
    const expected = projectCatalog(providers);
    using db = openReadOnlyCatalog(SHIPPED_CATALOG_DB_PATH);
    const actualProviders = {};
    for (const row of db.listProviders()) {
        actualProviders[row.id] = rowToProviderInfo(row);
    }
    const actualCatalog = {};
    for (const row of db.listModels()) {
        (actualCatalog[row.provider_id] ??= {})[row.id] = rowToModelInfo(row);
    }
    assert.deepEqual(actualProviders, expected.providers, "providers");
    assert.deepEqual(actualCatalog, expected.catalog, "catalog");
});
