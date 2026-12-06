import test from "node:test";
import { strict as assert } from "node:assert";
import {
    candidatesOfSpec,
    parseAliasesFromEnv,
    resolveActiveRoute,
    resolveActiveRouteChain,
    resolveChildRoute,
    resolveChildRouteChain,
    resolveModelSelector,
    resolveModelSelectorChain,
} from "./index.ts";

test("{§alias-declaration} parseAliasesFromEnv: extracts PLURNK_MODEL_<alias>=<provider>/<model>", () => {
    const env = {
        PLURNK_MODEL_gemma: "openai/macher.gguf",
        PLURNK_MODEL_opus: "openrouter/anthropic/claude-opus-latest",
        PLURNK_MODEL: "gemma",
        OTHER_VAR: "ignored",
    } as NodeJS.ProcessEnv;
    const aliases = parseAliasesFromEnv(env);
    assert.equal(aliases.length, 2);
    const gemma = aliases.find((a) => a.alias === "gemma");
    assert.deepEqual(gemma, { alias: "gemma", provider: "openai", model: "macher.gguf" });
    const opus = aliases.find((a) => a.alias === "opus");
    assert.deepEqual(opus, { alias: "opus", provider: "openrouter", model: "anthropic/claude-opus-latest" });
});

test("{§alias-declaration} parseAliasesFromEnv: lowercases alias key", () => {
    const env = { PLURNK_MODEL_GEMMA: "openai/macher.gguf" } as NodeJS.ProcessEnv;
    const aliases = parseAliasesFromEnv(env);
    assert.equal(aliases[0].alias, "gemma");
});

test("{§alias-parse} parseAliasesFromEnv: rejects undeclared bare alias references and malformed routes", () => {
    assert.throws(() => parseAliasesFromEnv({ PLURNK_MODEL_bad: "no-slash-here" }), /references undeclared alias 'no-slash-here'/u);
    assert.throws(() => parseAliasesFromEnv({ PLURNK_MODEL_bad: "openai/" }), /not a valid <provider>\/<model> route/u);
    assert.throws(() => parseAliasesFromEnv({ PLURNK_MODEL_bad: "/model" }), /not a valid <provider>\/<model> route/u);
});

test("{§alias-parse} parseAliasesFromEnv: skips empty values", () => {
    const env = { PLURNK_MODEL_empty: "" } as NodeJS.ProcessEnv;
    assert.deepEqual(parseAliasesFromEnv(env), []);
});

test("{§alias-declaration} parseAliasesFromEnv: PLURNK_MODEL_CHILD is a selector, not an alias declaration", () => {
    const env = {
        PLURNK_MODEL_child: "openai/small",
        PLURNK_MODEL_CHILD: "openai/other",
    } as NodeJS.ProcessEnv;
    assert.deepEqual(parseAliasesFromEnv(env), [
        { alias: "child", provider: "openai", model: "small" },
    ]);
});

test("{§alias-declaration} parseAliasesFromEnv: tri-level value with multiple slashes preserves model id", () => {
    const env = { PLURNK_MODEL_x: "openrouter/anthropic/claude/3.5" } as NodeJS.ProcessEnv;
    const [alias] = parseAliasesFromEnv(env);
    assert.equal(alias.provider, "openrouter");
    assert.equal(alias.model, "anthropic/claude/3.5");
});

test("{§alias-parse} parseAliasesFromEnv: fails hard on case-folding alias collision", () => {
    const env = {
        PLURNK_MODEL_opus: "openrouter/anthropic/claude-opus",
        PLURNK_MODEL_OPUS: "anthropic/claude-opus-latest",
    } as NodeJS.ProcessEnv;
    assert.throws(() => parseAliasesFromEnv(env), /Duplicate provider alias "opus"/);
});

test("{§alias-parse} parseAliasesFromEnv: PLURNK_BASEURL_<alias> attaches a per-alias endpoint override (case-folded)", () => {
    const env = {
        PLURNK_MODEL_HAZEL1: "openai/qwen2.5-coder",
        PLURNK_BASEURL_HAZEL1: "http://hazel1:8080/v1",
        PLURNK_MODEL_plain: "openai/m", // no override → no baseUrl key
    } as NodeJS.ProcessEnv;
    const aliases = parseAliasesFromEnv(env);
    assert.deepEqual(aliases.find((a) => a.alias === "hazel1"), { alias: "hazel1", provider: "openai", model: "qwen2.5-coder", baseUrl: "http://hazel1:8080/v1" });
    assert.equal("baseUrl" in (aliases.find((a) => a.alias === "plain") ?? {}), false);
});

for (const sameValue of [false, true]) {
    for (const keys of [["PLURNK_BASEURL_demo", "PLURNK_BASEURL_DEMO"], ["PLURNK_BASEURL_DEMO", "PLURNK_BASEURL_demo"]]) {
        test(`{§alias-parse} endpoint overrides reject ${keys.join(" / ")} with ${sameValue ? "identical" : "different"} values`, () => {
            const env = {
                PLURNK_MODEL_demo: "openai/fixture",
                [keys[0]]: "http://127.0.0.1:8001/v1",
                [keys[1]]: sameValue ? "http://127.0.0.1:8001/v1" : "http://127.0.0.1:8002/v1",
            };
            assert.throws(() => parseAliasesFromEnv(env), {
                name: "ConfigurationError",
                key: keys[1],
                message: `Duplicate base-URL override "demo": ${keys[0]} and ${keys[1]} case-fold to the same alias.`,
            });
        });
    }
}

test("{§alias-parse} parseAliasesFromEnv: a PLURNK_BASEURL_* override with no matching alias fails hard", () => {
    const env = { PLURNK_MODEL_a: "openai/m", PLURNK_BASEURL_typo: "http://nope" } as NodeJS.ProcessEnv;
    assert.throws(() => parseAliasesFromEnv(env), /PLURNK_BASEURL_\* override\(s\) with no matching PLURNK_MODEL_\* alias: typo/);
});

test("{§alias-parse} configured selectors diagnose their own key; exact routes do not depend on the alias catalog", () => {
    for (const [resolve, key] of [[resolveActiveRoute, "PLURNK_MODEL"], [resolveChildRoute, "PLURNK_MODEL_CHILD"]] as const) {
        assert.throws(() => resolve({ [key]: "missing" }), { name: "ConfigurationError", key });
        const env = { [key]: "openai/direct", PLURNK_BASEURL_orphan: "http://localhost/v1" };
        assert.deepEqual(resolve(env), { provider: "openai", model: "direct" });
        assert.throws(() => parseAliasesFromEnv(env), { name: "ConfigurationError", key: "PLURNK_BASEURL_orphan" });
    }
    assert.equal(resolveChildRoute({}), null);
    assert.throws(() => resolveChildRoute({ PLURNK_MODEL_CHILD: "" }), { name: "ConfigurationError", key: "PLURNK_MODEL_CHILD" });
});

test("{§alias-parse} resolveActiveRoute: returns null when PLURNK_MODEL unset", () => {
    const env = { PLURNK_MODEL_gemma: "openai/macher.gguf" } as NodeJS.ProcessEnv;
    assert.equal(resolveActiveRoute(env), null);
});

test("{§alias-parse} resolveActiveRoute: an explicit unknown selector fails hard", () => {
    const env = {
        PLURNK_MODEL: "missing",
        PLURNK_MODEL_gemma: "openai/macher.gguf",
    } as NodeJS.ProcessEnv;
    assert.throws(() => resolveActiveRoute(env), /neither a declared alias nor a valid provider\/model route/u);
});

test("{§alias-parse} resolveActiveRoute: matches alias case-insensitively and retains its tuning scope", () => {
    const env = {
        PLURNK_MODEL: "GEMMA",
        PLURNK_MODEL_gemma: "openai/macher.gguf",
    } as NodeJS.ProcessEnv;
    const active = resolveActiveRoute(env);
    assert.equal(active?.alias, "gemma");
});

test("{§alias-parse} resolveActiveRoute: accepts an exact provider/model route without manufacturing an alias", () => {
    const active = resolveActiveRoute({
        PLURNK_MODEL: "openrouter/anthropic/claude-sonnet-4",
    });
    assert.deepEqual(active, {
        provider: "openrouter",
        model: "anthropic/claude-sonnet-4",
    });
});

test("{§alias-parse} resolveModelSelector: one vocabulary resolves aliases and exact routes", () => {
    const aliases = parseAliasesFromEnv({ PLURNK_MODEL_fast: "google/gemini-3-flash" });
    assert.deepEqual(resolveModelSelector("fast", aliases), aliases[0]);
    assert.deepEqual(resolveModelSelector("google/gemini-3-pro", aliases), {
        provider: "google",
        model: "gemini-3-pro",
    });
    assert.equal(resolveModelSelector("google/", aliases), null);
});

test("{§alias-declaration} {§alias-parse} ordered comma-separated route chains flatten, deduplicate, preserve leaf baseUrl/alias, and reject cycles and empty segments", () => {
    const env = {
        PLURNK_MODEL_rtx5070: "openai/qwen3-coder",
        PLURNK_BASEURL_rtx5070: "http://127.0.0.1:11435/v1",
        PLURNK_MODEL_deepseek: "deepseek/deepseek-reasoner",
        PLURNK_MODEL_cloud: "deepseek, openrouter/qwen/qwen3-coder",
        PLURNK_MODEL_auto: "rtx5070, cloud, deepseek",
        PLURNK_MODEL: "auto",
        PLURNK_MODEL_CHILD: "rtx5070, anthropic/claude-haiku-4-5",
    } as NodeJS.ProcessEnv;

    const aliases = parseAliasesFromEnv(env);
    const auto = aliases.find((a) => a.alias === "auto")!;
    assert.equal(auto.provider, "openai");
    assert.equal(auto.model, "qwen3-coder");
    assert.equal(auto.baseUrl, "http://127.0.0.1:11435/v1");
    assert.deepEqual(candidatesOfSpec(auto), [
        { alias: "rtx5070", provider: "openai", model: "qwen3-coder", baseUrl: "http://127.0.0.1:11435/v1" },
        { alias: "deepseek", provider: "deepseek", model: "deepseek-reasoner" },
        { provider: "openrouter", model: "qwen/qwen3-coder" },
    ]);

    assert.deepEqual(resolveActiveRouteChain(env), candidatesOfSpec(auto));
    assert.deepEqual(resolveChildRouteChain(env), [
        { alias: "rtx5070", provider: "openai", model: "qwen3-coder", baseUrl: "http://127.0.0.1:11435/v1" },
        { provider: "anthropic", model: "claude-haiku-4-5" },
    ]);
    assert.deepEqual(resolveModelSelectorChain("rtx5070, deepseek", aliases), [
        { alias: "rtx5070", provider: "openai", model: "qwen3-coder", baseUrl: "http://127.0.0.1:11435/v1" },
        { alias: "deepseek", provider: "deepseek", model: "deepseek-reasoner" },
    ]);

    // Reject cycles, empty segments, and baseUrl attached to a composite alias.
    assert.throws(
        () => parseAliasesFromEnv({ PLURNK_MODEL_a: "b", PLURNK_MODEL_b: "a" }),
        /Alias cycle detected in PLURNK_MODEL_b: a -> b -> a/u,
    );
    assert.throws(
        () => parseAliasesFromEnv({ PLURNK_MODEL_self: "self" }),
        /Alias cycle detected in PLURNK_MODEL_self: self -> self/u,
    );
    for (const raw of ["openai/a,,openai/b", ",openai/a", "openai/a,"]) {
        assert.throws(
            () => parseAliasesFromEnv({ PLURNK_MODEL_chain: raw }),
            /empty route segment/u,
        );
        assert.equal(resolveModelSelector(raw, aliases), null);
    }
    assert.throws(
        () => parseAliasesFromEnv({
            PLURNK_MODEL_rtx: "openai/qwen",
            PLURNK_MODEL_ds: "deepseek/v3",
            PLURNK_MODEL_combo: "rtx,ds",
            PLURNK_BASEURL_combo: "http://localhost:8080/v1",
        }),
        /PLURNK_BASEURL_combo requires PLURNK_MODEL_combo to declare a single direct/u,
    );
});
