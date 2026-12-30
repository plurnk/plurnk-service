import test from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
    catalogSnapshot,
    listCatalogProviders,
    listProviders,
    loadCatalogCache,
    lookup,
    lookupCanonicalModel,
    lookupProvider,
    parseRoutedModelId,
    providerCatalogSnapshot,
    providerCredentialEnvNames,
    providerNameFromCatalogId,
    queryCatalog,
    resetCatalog,
    resolveModel,
    updateCatalogCache,
} from "./index.ts";
import { SHIPPED_CATALOG_DB_PATH, openReadOnlyCatalog, writeCatalogDatabase } from "./store.ts";

const runExecFile = promisify(execFile);

test("{§model-catalog-projection} lookup: a known cloud model exposes the independent limits and rate groups", () => {
    const info = lookup("openai", "gpt-5.4");
    assert.ok(info !== null, "expected a snapshot entry for a well-known relay model");
    assert.equal(info.name, "GPT-5.4");
    assert.ok(info.contextWindow > 0);
    assert.ok((info.maxInputTokens ?? 0) > 0);
    assert.ok((info.maxOutputTokens ?? 0) > 0);
    assert.equal(info.reasoning, true);
    assert.equal(typeof info.cost?.inputPer1M, "number");
    assert.equal(typeof info.cost?.outputPer1M, "number");
    assert.deepEqual(info.modalities?.output, ["text"]);
    assert.equal(typeof info.toolCall, "boolean");
    assert.equal(typeof info.structuredOutput, "boolean");
});

test("{§model-catalog-projection} lookup: route-specific reasoning controls survive the Models.dev projection", () => {
    const info = lookup("cloudflare-workers-ai", "@cf/qwen/qwen3.8-27b");
    assert.ok(info !== null);
    assert.deepEqual(info.reasoningOptions, [
        { type: "toggle" },
        { type: "effort", values: ["low", "medium", "xhigh"] },
    ]);
});

test("{§model-catalog-projection} the segment IS the Models.dev id", () => {
    const snap = catalogSnapshot();
    const first = (id: string) => Object.keys(snap[id])[0];
    for (const id of ["togetherai", "fireworks-ai", "cloudflare-workers-ai", "moonshotai", "alibaba", "zai", "tencent-tokenhub", "amazon-bedrock", "google-vertex"]) {
        assert.ok(id in snap, `${id} missing from snapshot`);
        assert.equal(lookup(id, first(id))?.contextWindow, snap[id][first(id)].contextWindow, id);
    }
    assert.equal(lookupProvider("google-vertex")?.adapter, "google-vertex");
    assert.ok(Object.keys(snap["google-vertex"]).every((modelId) => !modelId.startsWith("claude-")), "google-vertex excludes non-Gemini Model Garden overrides");
    // `ollama` names the built-in local rail, which has no catalog id; the cloud catalog is ollama-cloud.
    assert.equal(lookupProvider("ollama"), null);
    assert.notEqual(lookupProvider("ollama-cloud"), null);
});

test("{§model-catalog-projection} lookup: an unknown/local model is a miss (null) — the probe owns that case", () => {
    assert.equal(lookup("openai", "macher.gguf"), null);      // local llama-server model — not in any catalog
    assert.equal(lookup("nonprovider", "whatever"), null);     // unknown provider
    assert.equal(lookupCanonicalModel("macher.gguf"), null);
});

test("{§model-catalog-projection} lookupCanonicalModel and parseRoutedModelId project interleaved facts and resolve vendor/quantization stems (#1856)", () => {
    const snap = catalogSnapshot();
    const interleavedEntry = Object.entries(snap)
        .flatMap(([providerId, models]) => Object.entries(models).map(([id, info]) => ({ providerId, id, info })))
        .find(({ info }) => typeof info.interleaved === "object" && info.interleaved.field === "reasoning_content");
    assert.ok(interleavedEntry !== undefined, "expected catalog to project interleaved reasoning_content models");
    assert.deepEqual(
        lookup(interleavedEntry.providerId, interleavedEntry.id)?.interleaved,
        { field: "reasoning_content" },
    );

    assert.deepEqual(parseRoutedModelId("~zai-org/GLM-5.1-FP8:fastest"), {
        baseId: "zai-org/GLM-5.1-FP8",
        vendor: "zai-org",
        leaf: "glm-5.1-fp8",
        routeHint: "fastest",
    });

    const zaiModelId = Object.keys(snap.zai ?? {})[0];
    assert.ok(zaiModelId !== undefined);
    const zaiCanonical = lookup("zai", zaiModelId);
    assert.ok(zaiCanonical !== null);
    const stemmedZai = lookupCanonicalModel(`zai-org/${zaiModelId.toUpperCase()}-FP8:fastest`);
    assert.equal(stemmedZai?.contextWindow, zaiCanonical.contextWindow);
    assert.equal(stemmedZai?.maxOutputTokens, zaiCanonical.maxOutputTokens);

    const qwenVlm = lookup("alibaba", "qwen3-vl-plus");
    assert.ok(qwenVlm !== null);
    const stemmedQwen = lookupCanonicalModel("Qwen/Qwen3-VL-Plus-AWQ.gguf");
    assert.equal(stemmedQwen?.contextWindow, qwenVlm.contextWindow);
    assert.deepEqual(stemmedQwen?.modalities, qwenVlm.modalities);

    const tieredEntry = Object.values(snap)
        .flatMap((models) => Object.values(models))
        .find((candidate) => (candidate.costTiers?.length ?? 0) > 0);
    assert.ok(tieredEntry !== undefined, "expected catalog to project context-threshold costTiers");
    assert.ok((tieredEntry.costTiers?.[0]?.contextOver ?? 0) > 0);

    const shapedEntry = Object.values(snap)
        .flatMap((models) => Object.values(models))
        .find((candidate) => candidate.shape === "responses");
    assert.ok(shapedEntry !== undefined, "expected catalog to project provider.shape === 'responses'");
});

test("{§model-catalog-projection} resolveModel: a unique provider-native suffix resolves to its catalog id", () => {
    // The fixture derives from the catalog: Models.dev retires ids, and a literal rots.
    const fireworks = Object.keys(catalogSnapshot()["fireworks-ai"]);
    const native = fireworks.find((id) => id.startsWith("accounts/fireworks/models/")
        && fireworks.filter((other) => other.endsWith(`/${id.split("/").at(-1)}`)).length === 1)!;
    const resolved = resolveModel("fireworks-ai", native.split("/").at(-1)!);
    assert.equal(resolved?.id, native);
});

test("{§model-catalog-projection} provider catalog carries Models.dev's adapter construction facts", () => {
    assert.deepEqual(lookupProvider("google"), providerCatalogSnapshot().google);
    assert.equal(lookupProvider("google")?.name, "Google");
    assert.equal(lookupProvider("google")?.adapter, "google");
    assert.ok(lookupProvider("google")?.env.includes("GEMINI_API_KEY"));
    assert.equal(lookupProvider("cloudflare-workers-ai")?.id, "cloudflare-workers-ai");
});

test("{§model-catalog-projection} providerNameFromCatalogId projects the one canonical PLURNK route segment", () => {
    assert.equal(providerNameFromCatalogId("fireworks-ai"), "fireworks-ai");
    assert.equal(providerNameFromCatalogId("google"), "google");
});

test("{§model-catalog-projection} lookup: reasoning rates remain distinct from ordinary output rates", () => {
    const snap = catalogSnapshot();
    const model = Object.values(snap)
        .flatMap((models) => Object.values(models))
        .find((candidate) => candidate.cost?.reasoningPer1M !== undefined
            && candidate.cost.reasoningPer1M !== candidate.cost.outputPer1M);
    assert.ok(model !== undefined, "expected Models.dev to contain a distinct reasoning rate");
});

test("{§model-catalog-projection} provider credential names exclude non-secret endpoint coordinates", () => {
    const names = providerCredentialEnvNames();
    assert.ok(names.includes("OPENAI_API_KEY"));
    assert.ok(names.includes("AWS_SECRET_ACCESS_KEY"));
    assert.ok(names.includes("GOOGLE_APPLICATION_CREDENTIALS"));
    assert.equal(names.includes("AWS_REGION"), false);
    assert.equal(names.includes("CLOUDFLARE_ACCOUNT_ID"), false);
    assert.equal(names.includes("GOOGLE_VERTEX_PROJECT"), false);
    assert.equal(names.includes("GOOGLE_VERTEX_LOCATION"), false);
});

test("{§model-catalog-projection} catalogSnapshot: every vendored provider has models with usable context", () => {
    const snap = catalogSnapshot();
    const providers = providerCatalogSnapshot();
    const ids = Object.keys(snap);
    assert.ok(ids.length > 0);
    for (const id of ids) {
        assert.ok(providers[id] !== undefined, `provider facts missing for "${id}"`);
        assert.ok(Object.keys(snap[id]).length > 0, `"${id}" vendored empty`);
        for (const model of Object.values(snap[id])) {
            assert.equal(
                model.reasoningOptions !== undefined,
                model.reasoning,
                `${id}/${model.name} reasoning controls must accompany the capability fact`,
            );
        }
    }
});

test("{§model-catalog-cache} updateCatalogCache writes an ETag-aware SQLite XDG cache, hot-swaps via overlay, and loadCatalogCache merges newer-wins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-models-cache-"));
    const cachePath = join(dir, "models.db");
    try {
        let seenIfNoneMatch: string | null = null;
        const payload = {
            anthropic: {
                id: "anthropic",
                name: "Anthropic",
                npm: "@ai-sdk/anthropic",
                env: ["ANTHROPIC_API_KEY"],
                models: {
                    "claude-yesterday-1": {
                        name: "Claude Yesterday 1",
                        limit: { context: 500_000, output: 64_000 },
                        attachment: true,
                        reasoning: true,
                        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
                        tool_call: true,
                        modalities: { input: ["text", "image"], output: ["text"] },
                        cost: { input: 2, output: 10 },
                    },
                },
            },
        };

        const report1 = await updateCatalogCache(cachePath, {
            url: "https://models.dev/api.json",
            fetch: async (_input, init) => {
                const headers = new Headers(init?.headers);
                seenIfNoneMatch = headers.get("if-none-match");
                return new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { "content-type": "application/json", etag: '"v1"' },
                });
            },
        });
        assert.equal(seenIfNoneMatch, null);
        assert.equal(report1.status, "updated");
        assert.equal(report1.addedModels, 1);
        assert.equal(lookup("anthropic", "claude-yesterday-1")?.contextWindow, 500_000);
        assert.ok(lookup("openai", "gpt-5.4") !== null, "shipped models remain available");

        const report2 = await updateCatalogCache(cachePath, {
            url: "https://models.dev/api.json",
            fetch: async (_input, init) => {
                const headers = new Headers(init?.headers);
                seenIfNoneMatch = headers.get("if-none-match");
                return new Response(null, { status: 304 });
            },
        });
        assert.equal(seenIfNoneMatch, '"v1"');
        assert.equal(report2.status, "unchanged");
        assert.equal(report2.addedModels, 0);

        resetCatalog();
        assert.equal(lookup("anthropic", "claude-yesterday-1"), null);
        assert.equal(loadCatalogCache(cachePath), true);
        assert.equal(lookup("anthropic", "claude-yesterday-1")?.contextWindow, 500_000);

        // Older cache timestamp lets shipped win on overlap while preserving unique cached models.
        const olderCachePath = join(dir, "older.db");
        const shippedGpt = lookup("openai", "gpt-5.4");
        assert.ok(shippedGpt !== null);
        writeCatalogDatabase(
            olderCachePath,
            {
                providers: {
                    anthropic: { id: "anthropic", name: "Anthropic", adapter: "anthropic", env: ["ANTHROPIC_API_KEY"] },
                    openai: { id: "openai", name: "OpenAI", adapter: "openai", env: ["OPENAI_API_KEY"] },
                },
                catalog: {
                    anthropic: {
                        "claude-yesterday-1": {
                            name: "Claude Yesterday 1",
                            contextWindow: 500_000,
                            maxOutputTokens: 64_000,
                            attachment: true,
                            reasoning: true,
                            reasoningOptions: [{ type: "effort", values: ["low", "high", "max"] }],
                            toolCall: true,
                            modalities: { input: ["text", "image"], output: ["text"] },
                        },
                    },
                    openai: {
                        "gpt-5.4": {
                            ...shippedGpt,
                            contextWindow: 1234,
                        },
                    },
                },
            },
            { updatedAt: "1970-01-01T00:00:00.000Z" },
        );
        assert.equal(loadCatalogCache(olderCachePath), true);
        assert.equal(lookup("anthropic", "claude-yesterday-1")?.contextWindow, 500_000);
        assert.equal(lookup("openai", "gpt-5.4")?.contextWindow, shippedGpt.contextWindow);

        // Corrupted cache files are rejected without throwing or corrupting the active catalog.
        const corruptPath = join(dir, "corrupt.db");
        await writeFile(corruptPath, "not a sqlite database\n", "utf8");
        assert.equal(loadCatalogCache(corruptPath), false);
        assert.equal(lookup("openai", "gpt-5.4")?.contextWindow, shippedGpt.contextWindow);
    } finally {
        resetCatalog();
        await rm(dir, { recursive: true, force: true });
    }
});

test("{§model-catalog-projection} listProviders, listCatalogProviders, and queryCatalog paginate and filter in SQLite with exact selector ordering", () => {
    const allProviders = listProviders();
    const populatedProviders = listCatalogProviders();
    assert.ok(allProviders.length >= populatedProviders.length);
    assert.ok(populatedProviders.length > 0);
    assert.deepEqual(
        populatedProviders.map((provider) => provider.id),
        Object.keys(catalogSnapshot()).toSorted(),
    );

    assert.deepEqual(queryCatalog({ providers: [], offset: 0, limit: 10 }), { items: [], total: 0 });

    const allDeepseek = queryCatalog({
        providers: ["deepseek"],
        search: "DeepSeek",
        offset: 0,
        limit: 100,
    });
    assert.ok(allDeepseek.total > 1);
    const selectors = allDeepseek.items.map(({ provider, id }) => `${provider.id}/${id}`);
    assert.deepEqual(selectors, [...selectors].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    const paged = queryCatalog({
        providers: ["deepseek"],
        search: "deepseek",
        offset: 1,
        limit: 2,
    });
    assert.equal(paged.total, allDeepseek.total);
    assert.deepEqual(paged.items, allDeepseek.items.slice(1, 3));

    const allProviderIds = populatedProviders.map((p) => p.id);
    const byExpensive = queryCatalog({ providers: allProviderIds, sort: "cost-desc", offset: 0, limit: 25 });
    assert.ok(byExpensive.items.length > 1);
    for (let i = 1; i < byExpensive.items.length; i += 1) {
        const prev = byExpensive.items[i - 1].info.cost;
        const curr = byExpensive.items[i].info.cost;
        assert.ok(prev !== undefined && curr !== undefined, "cost-desc orders priced models ahead of unpriced models");
        assert.ok(prev.inputPer1M >= curr.inputPer1M, "cost-desc sorts by inputPer1M descending");
    }

    const byCheap = queryCatalog({ providers: allProviderIds, sort: "cost-asc", offset: 0, limit: 25 });
    assert.ok(byCheap.items.length > 1);
    for (let i = 1; i < byCheap.items.length; i += 1) {
        const prev = byCheap.items[i - 1].info.cost;
        const curr = byCheap.items[i].info.cost;
        assert.ok(prev !== undefined && curr !== undefined, "cost-asc orders priced models ahead of unpriced models");
        assert.ok(prev.inputPer1M <= curr.inputPer1M, "cost-asc sorts by inputPer1M ascending");
    }

    const freeOnly = queryCatalog({ providers: allProviderIds, maxInputPer1M: 0, offset: 0, limit: 25 });
    assert.ok(freeOnly.total > 0, "maxInputPer1M: 0 matches free models");
    assert.ok(freeOnly.items.every(({ info }) => info.cost !== undefined && info.cost.inputPer1M === 0));

    const midRange = queryCatalog({ providers: allProviderIds, minInputPer1M: 1, maxInputPer1M: 5, offset: 0, limit: 25 });
    assert.ok(midRange.total > 0, "minInputPer1M/maxInputPer1M range filters priced models");
    assert.ok(midRange.items.every(({ info }) => info.cost !== undefined && info.cost.inputPer1M >= 1 && info.cost.inputPer1M <= 5));

    const byContext = queryCatalog({ providers: allProviderIds, sort: "context-desc", offset: 0, limit: 25 });
    assert.ok(byContext.items.length > 1);
    for (let i = 1; i < byContext.items.length; i += 1) {
        assert.ok(byContext.items[i - 1].info.contextWindow >= byContext.items[i].info.contextWindow, "context-desc sorts by contextWindow descending");
    }

    const toolOnly = queryCatalog({ providers: allProviderIds, toolCall: true, offset: 0, limit: 50 });
    assert.ok(toolOnly.total > 0);
    assert.ok(toolOnly.items.every(({ info }) => info.toolCall));
    const nonToolOnly = queryCatalog({ providers: allProviderIds, toolCall: false, offset: 0, limit: 50 });
    assert.ok(nonToolOnly.total > 0, "non-tool-calling text models stay in catalog.db for direct bare resolution");
    assert.ok(nonToolOnly.items.every(({ info }) => !info.toolCall));
    const sampleNonTool = nonToolOnly.items[0];
    assert.equal(lookup(sampleNonTool.provider.id, sampleNonTool.id)?.toolCall, false);
    const toolProviders = listCatalogProviders({ toolCall: true });
    assert.ok(toolProviders.length > 0 && toolProviders.length <= populatedProviders.length);
});

test("{§model-catalog-build} sealed catalog.db opens cleanly from an immutable 0444/0555 directory without WAL sidecars", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-models-ro-"));
    const roDbPath = join(dir, "catalog.db");
    try {
        await copyFile(SHIPPED_CATALOG_DB_PATH, roDbPath);
        await chmod(roDbPath, 0o444);
        await chmod(dir, 0o555);
        {
            using db = openReadOnlyCatalog(roDbPath);
            const row = db.lookupModel("openai", "gpt-5.4");
            assert.equal(row?.name, "GPT-5.4");
        }
        assert.deepEqual(await readdir(dir), ["catalog.db"]);
    } finally {
        await chmod(dir, 0o755).catch(() => {});
        await chmod(roDbPath, 0o644).catch(() => {});
        await rm(dir, { recursive: true, force: true });
    }
});

test("{§model-catalog-build} importing @plurnk/plurnk-models retains zero full-catalog heap snapshot", async () => {
    const projectPath = fileURLToPath(new URL("./project.ts", import.meta.url));
    const entryPath = fileURLToPath(new URL("./index.ts", import.meta.url));
    const script = [
        // Warm Node's TypeScript type-stripping runtime outside the measurement window.
        `await import(${JSON.stringify(projectPath)});`,
        "globalThis.gc();",
        "const before = process.memoryUsage().heapUsed;",
        `const mod = await import(${JSON.stringify(entryPath)});`,
        "const info = mod.lookup('openai', 'gpt-5.4');",
        "if (!info || info.name !== 'GPT-5.4') throw new Error('lookup failed');",
        "globalThis.gc();",
        "const afterLookup = process.memoryUsage().heapUsed;",
        "const full = mod.catalogSnapshot();",
        "globalThis.gc();",
        "const afterSnapshot = process.memoryUsage().heapUsed;",
        "if (Object.keys(full).length === 0) throw new Error('empty snapshot');",
        "console.log(JSON.stringify({ lookupDelta: afterLookup - before, snapshotDelta: afterSnapshot - afterLookup }));",
    ].join(" ");
    const { stdout } = await runExecFile(process.execPath, [
        "--expose-gc",
        "--conditions=plurnk-dev",
        "--input-type=module",
        "-e",
        script,
    ]);
    const parsed: unknown = JSON.parse(stdout.trim());
    const lookupDelta = typeof parsed === "object" && parsed !== null && "lookupDelta" in parsed && typeof parsed.lookupDelta === "number"
        ? parsed.lookupDelta
        : Number.POSITIVE_INFINITY;
    const snapshotDelta = typeof parsed === "object" && parsed !== null && "snapshotDelta" in parsed && typeof parsed.snapshotDelta === "number"
        ? parsed.snapshotDelta
        : 0;
    assert.ok(lookupDelta < 2 * 1024 * 1024, `expected < 2 MiB heap delta on import + lookup, got ${lookupDelta} bytes`);
    assert.ok(snapshotDelta > 2 * 1024 * 1024, `expected full snapshot materialization > 2 MiB above lookup, got ${snapshotDelta} bytes`);
});

