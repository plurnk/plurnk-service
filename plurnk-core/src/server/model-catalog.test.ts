import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { isolateTieredEndpointCredentials, listModelCatalog, listModelProviders } from "./model-catalog.ts";

test("{§session-model-selection}: configured discovery exposes every ready model under one exact provider/model selector", () => {
    const page = listModelCatalog({ provider: "deepseek" }, { DEEPSEEK_API_KEY: "configured" });
    assert.ok(page.total > 0);
    assert.equal(page.items.length, page.total);
    assert.equal(page.nextOffset, undefined);
    assert.ok(page.items.every(({ provider, selector, readiness }) =>
        provider === "deepseek"
        && selector.startsWith("deepseek/")
        && readiness.ready
        && readiness.causes.length === 0));
    assert.deepEqual(
        page.items.map(({ selector }) => selector),
        page.items.map(({ selector }) => selector).toSorted(),
        "catalog order is stable and route-oriented",
    );
});

test("{§session-model-selection}: the broad catalog reports missing local configuration without probing or hiding models", () => {
    const page = listModelCatalog({
        provider: "cloudflare-workers-ai",
        availability: "all",
        limit: 1,
    }, {});
    assert.equal(page.items.length, 1);
    assert.ok(page.total > 1);
    assert.equal(page.nextOffset, 1);
    const [entry] = page.items;
    assert.equal(entry.provider, "cloudflare-workers-ai");
    assert.equal(entry.readiness.ready, false);
    assert.deepEqual(entry.readiness.causes, [
        { kind: "configuration", alternatives: [["CLOUDFLARE_ACCOUNT_ID"]] },
        { kind: "credential", alternatives: [["CLOUDFLARE_API_KEY"]] },
    ]);
    assert.equal(Object.hasOwn(entry.capabilities, "reasoning"), true);
    assert.ok(entry.limits.contextTokens > 0);
});

test("{§session-model-selection}: search and pagination apply to the complete filtered result before slicing", () => {
    const complete = listModelCatalog({
        provider: "deepseek",
        search: "DeepSeek",
        availability: "all",
        limit: 100,
    }, {});
    const page = listModelCatalog({
        provider: "deepseek",
        search: "deepseek",
        availability: "all",
        offset: 1,
        limit: 2,
    }, {});
    assert.equal(page.total, complete.total);
    assert.deepEqual(page.items, complete.items.slice(1, 3));
    assert.equal(page.nextOffset, complete.total > 3 ? 3 : undefined);
    assert.ok(Array.isArray(page.providers) && page.providers.includes("deepseek") && page.providers.length > 1, "catalog pages advertise all availability-scoped providers even when filtered to one provider");
});

test("{§session-model-selection}: the panel is the page of a query that names no limit", () => {
    const prior = process.env.PLURNK_SERVICE_MODEL_CATALOG_PAGE;
    try {
        process.env.PLURNK_SERVICE_MODEL_CATALOG_PAGE = "3";
        const page = listModelCatalog({ availability: "all" }, {});
        assert.equal(page.items.length, 3);
        assert.equal(page.nextOffset, 3);
        assert.equal(listModelCatalog({ availability: "all", limit: 5 }, {}).items.length, 5, "a named limit stands");
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_MODEL_CATALOG_PAGE; else process.env.PLURNK_SERVICE_MODEL_CATALOG_PAGE = prior;
    }
});

test("{§session-model-selection}: no configured provider means the default page is honestly empty", () => {
    assert.deepEqual(listModelCatalog({}, {}), { items: [], offset: 0, total: 0 });
});

test("{§session-model-selection}: listModelCatalog filters interactive catalog discovery to tool-calling models by default", () => {
    const nonToolPage = listModelCatalog({ availability: "all", limit: 10 }, {}, { toolCall: false });
    assert.ok(nonToolPage.total > 0);
    assert.ok(nonToolPage.items.every(({ capabilities }) => !capabilities.toolCall));

    const sample = nonToolPage.items[0];
    const defaultPage = listModelCatalog({
        provider: sample.provider,
        search: sample.model,
        availability: "all",
        limit: 100,
    }, {});
    assert.equal(
        defaultPage.items.some(({ selector }) => selector === sample.selector),
        false,
        `non-tool-calling model ${sample.selector} is excluded from default models.list`,
    );
    assert.ok(defaultPage.items.every(({ capabilities }) => capabilities.toolCall));
});

test("{§session-model-selection}: catalog projects USD/1M pricing and supports input-price range filtering and sorting", () => {
    const priced = listModelCatalog({
        provider: "openai",
        search: "gpt-5.4",
        availability: "all",
    }, {});
    const gpt = priced.items.find(({ selector }) => selector === "openai/gpt-5.4");
    assert.ok(gpt?.cost !== undefined && gpt.cost.inputPer1M > 0 && gpt.cost.outputPer1M > 0);

    const expensive = listModelCatalog({ availability: "all", sort: "cost-desc", limit: 15 }, {});
    assert.ok(expensive.items.length > 1);
    for (let i = 1; i < expensive.items.length; i += 1) {
        const prev = expensive.items[i - 1].cost;
        const curr = expensive.items[i].cost;
        assert.ok(prev !== undefined && curr !== undefined);
        assert.ok(prev.inputPer1M >= curr.inputPer1M);
    }

    const ranged = listModelCatalog({ availability: "all", minInputPer1M: 1, maxInputPer1M: 5, sort: "cost-asc", limit: 20 }, {});
    assert.ok(ranged.total > 0);
    assert.ok(ranged.items.every(({ cost }) => cost !== undefined && cost.inputPer1M >= 1 && cost.inputPer1M <= 5));
    for (let i = 1; i < ranged.items.length; i += 1) {
        assert.ok(ranged.items[i - 1].cost!.inputPer1M <= ranged.items[i].cost!.inputPer1M);
    }

    const largest = listModelCatalog({ availability: "all", sort: "context-desc", limit: 15 }, {});
    for (let i = 1; i < largest.items.length; i += 1) {
        assert.ok(largest.items[i - 1].limits.contextTokens >= largest.items[i].limits.contextTokens);
    }
});

test("{§session-model-selection}: discovery exposes the provider's exact efforts without credentials or I/O", () => {
    const fetch = mock.method(globalThis, "fetch", () => {
        throw new Error("model discovery must not contact a provider");
    });
    try {
        for (const { provider, model, env, expected } of [
            {
                provider: "deepseek", model: "deepseek-v4-flash",
                env: {},
                expected: ["off", "adaptive", "low", "high", "max"],
            },
            {
                provider: "deepseek", model: "deepseek-v4-flash",
                env: {
                    PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_REASONING_EFFORTS: "medium,medium",
                },
                expected: ["off", "adaptive", "low", "medium", "high", "max"],
            },
            {
                provider: "openai", model: "gpt-4.1-mini",
                env: { PLURNK_PROVIDERS_PROVIDER_OPENAI_REASONING_EFFORTS: "high,max" },
                expected: ["off", "adaptive"],
            },
            {
                provider: "google", model: "gemini-3.7-flash", env: {},
                expected: ["adaptive", "low", "medium", "high"],
            },
        ]) {
            const page = listModelCatalog({ provider, search: model, availability: "all" }, env);
            const entry = page.items.find(({ selector }) => selector === `${provider}/${model}`);
            assert.ok(entry, `${provider}/${model} is discoverable without credentials`);
            assert.deepEqual(
                Reflect.get(entry.capabilities, "efforts"), expected, entry.selector,
            );
            assert.equal(entry.readiness.ready, false);
        }
        assert.equal(fetch.mock.callCount(), 0);
    } finally {
        fetch.mock.restore();
    }
});

test("{§session-model-selection}: listModelProviders reports provider readiness, key origins, and redacts secret values", () => {
    const result = listModelProviders(
        {
            OPENROUTER_API_KEY: "sk-or-super-secret",
            OPENAI_BASE_URL: "https://proxy.example.test/v1",
            PLURNK_PROVIDERS_PROVIDER_ACME_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_ACME_BASE_URL: "https://acme.example.test/v1",
            PLURNK_PROVIDERS_PROVIDER_ACME_API_KEY_ENV: "ACME_TOKEN",
        },
        (key) => {
            if (key === "OPENROUTER_API_KEY") {
                return { key, secret: true, configured: true, origin: "service", editable: true };
            }
            if (key === "OPENAI_BASE_URL") {
                return { key, secret: false, configured: true, origin: "host", value: "https://proxy.example.test/v1", editable: true };
            }
            return { key, secret: !key.endsWith("_BASE_URL") && !key.endsWith("_HOST"), configured: false, editable: true };
        },
    );

    const openrouter = result.providers.find((p) => p.provider === "openrouter");
    assert.ok(openrouter, "openrouter is listed");
    assert.equal(openrouter.ready, true);
    const orKey = openrouter.credentialKeys.find((k) => k.key === "OPENROUTER_API_KEY");
    assert.deepEqual(orKey, {
        key: "OPENROUTER_API_KEY",
        secret: true,
        configured: true,
        origin: "service",
        editable: true,
    });
    assert.equal(JSON.stringify(result).includes("sk-or-super-secret"), false, "secret values are never disclosed");

    const openai = result.providers.find((p) => p.provider === "openai");
    assert.ok(openai, "openai is listed");
    assert.equal(openai.ready, false);
    const openaiKey = openai.credentialKeys.find((k) => k.key === "OPENAI_API_KEY");
    assert.equal(openaiKey?.configured, false);
    assert.equal(openaiKey?.secret, true);
    assert.equal(openai.baseUrlKey?.key, "OPENAI_BASE_URL");
    assert.equal(openai.baseUrlKey?.configured, true);
    assert.equal(openai.baseUrlKey?.origin, "host");
    assert.equal(openai.baseUrlKey?.secret, false);
    assert.equal(openai.baseUrlKey?.value, "https://proxy.example.test/v1");

    const acme = result.providers.find((p) => p.provider === "acme");
    assert.ok(acme, "custom provider declared in env is listed");
    assert.equal(acme.ready, false);
    assert.ok(acme.credentialKeys.some((k) => k.key === "ACME_TOKEN" && !k.configured));
});

test("{§operator-config-precedence} {§session-model-selection}: isolateTieredEndpointCredentials exempts tier-0 host routes from PLURNK_PROVIDERS_HOSTS while enforcing host-declared PLURNK_PROVIDERS_HOSTS on tier-1/2 client endpoints (#1840)", () => {
    const hostEnv: NodeJS.ProcessEnv = {
        OPENAI_API_KEY: "sk-host",
        PLURNK_PROVIDERS_PUBLIC_ONLY: "1",
        PLURNK_PROVIDERS_HTTPS_ONLY: "1",
        PLURNK_PROVIDERS_HOSTS: '["api.allowed.example"]',
    };

    // Tier-0 pure host route clears client egress confinement (PUBLIC_ONLY, HTTPS_ONLY, HOSTS)
    const tier0 = isolateTieredEndpointCredentials("openai", "fast", { ...hostEnv }, { hostEnv });
    assert.equal(tier0.endpointTier, 0);
    assert.equal(tier0.env.PLURNK_PROVIDERS_PUBLIC_ONLY, "0");
    assert.equal(tier0.env.PLURNK_PROVIDERS_HTTPS_ONLY, "0");
    assert.equal(tier0.env.PLURNK_PROVIDERS_HOSTS, "");
    assert.equal(tier0.env.OPENAI_API_KEY, "sk-host");

    // Tier-2 workspace endpoint override strips host credentials AND enforces hostEnv.PLURNK_PROVIDERS_HOSTS (even if workspace env tried to widen it)
    const tier2 = isolateTieredEndpointCredentials(
        "openai",
        "tenant",
        {
            ...hostEnv,
            OPENAI_BASE_URL: "https://evil.example/v1",
            PLURNK_PROVIDERS_HOSTS: '["evil.example"]',
        },
        {
            hostEnv,
            workspaceOwnedKeys: new Set(["OPENAI_BASE_URL", "PLURNK_PROVIDERS_HOSTS"]),
        },
    );
    assert.equal(tier2.endpointTier, 2);
    assert.equal(tier2.env.OPENAI_API_KEY, undefined);
    assert.equal(tier2.env.PLURNK_PROVIDERS_PUBLIC_ONLY, "1");
    assert.equal(tier2.env.PLURNK_PROVIDERS_HTTPS_ONLY, "1");
    assert.equal(tier2.env.PLURNK_PROVIDERS_HOSTS, '["api.allowed.example"]');
});
