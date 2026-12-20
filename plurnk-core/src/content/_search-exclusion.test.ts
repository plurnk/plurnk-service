import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import matchSearchExclusion, { sizeExclusion } from "./_search-exclusion.ts";

const KEY = "PLURNK_SERVICE_SEARCH_EXCLUDE";
const prefix = `${KEY}=`;
const defaultLine = readFileSync(new URL("../../.env.defaults", import.meta.url), "utf8")
    .split("\n")
    .find((line) => line.startsWith(prefix));
if (defaultLine === undefined) throw new Error(`${KEY} is absent from plurnk-core/.env.defaults`);
const DEFAULT_LIST = defaultLine.slice(prefix.length);

function withExclusions<T>(value: string | undefined, fn: () => T): T {
    const prior = process.env[KEY];
    if (value === undefined) delete process.env[KEY];
    else process.env[KEY] = value;
    try {
        return fn();
    } finally {
        if (prior === undefined) delete process.env[KEY];
        else process.env[KEY] = prior;
    }
}

test("{§persistent-search-index} #91: repository exclusions apply only to file identities while synthetic mcp/plurnk JSON schemas exclude symbol/FTS indexing (#1695)", () => {
    withExclusions("*/dist/*", () => {
        const pathname = "/repo/dist/index.json";
        assert.equal(matchSearchExclusion({ scheme: "file", pathname }), "*/dist/*");
        assert.equal(matchSearchExclusion({ scheme: "https", pathname }), undefined);
        assert.equal(matchSearchExclusion({ scheme: "session", pathname }), undefined);
        assert.equal(matchSearchExclusion({ scheme: "mcp", pathname: "/plurnk/done.json" }), "generated-tool-schema");
        assert.equal(matchSearchExclusion({ scheme: "plurnk", pathname: "/custom.json" }), "generated-tool-schema");
        assert.equal(matchSearchExclusion({ scheme: "mcp", pathname: "/plurnk.md" }), undefined);
        assert.equal(matchSearchExclusion({ scheme: "plurnk", pathname: "/AGENTS.md" }), undefined);
    });
});

test("{§persistent-search-index} #91: exclusions use the body-glob dialect and return the first matching pattern", () => {
    withExclusions("*.min.*, *.map, chunk-?.js, *.mp[34], */dist/*, @(fixture|snapshot).json", () => {
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/dist/app.min.js" }), "*.min.*");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/dist/bundle.js.map" }), "*.map");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/dist/chunk-7.js" }), "chunk-?.js");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/test/fixture.json" }), "@(fixture|snapshot).json");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/media/song.mp3" }), "*.mp[34]");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/docs/src/dist/index.js" }), "*/dist/*");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/chunks/chunk-77.js" }), undefined);
    });
});

test("{§persistent-search-index} #91: basename and path patterns remain anchored", () => {
    withExclusions("go.sum, dist/*", () => {
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/x/go.sum" }), "go.sum");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/x/logo.sum" }), undefined);
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "dist/bundle.js" }), "dist/*");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/repo/dist/bundle.js" }), undefined);
    });
});

test("{§persistent-search-index} #91: the shipped table excludes generated drawers without eating source", () => {
    withExclusions(DEFAULT_LIST, () => {
        for (const pathname of [
            "/repo/package-lock.json",
            "/docs/assets/app.5c2f.min.js",
            "/repo/coverage/lcov-report/index.html",
            "/repo/vendor/lib/min.js",
            "/docs/.vuepress/cache/x.js",
            "/app/.nuxt/dist-thing.js",
        ]) {
            assert.notEqual(matchSearchExclusion({ scheme: "file", pathname }), undefined, pathname);
        }
        for (const pathname of [
            "/books/novel.md",
            "/data/records.jsonl",
            "/data/wide.csv",
            "/src/minified-parser.ts",
            "/src/vendors-list.md",
        ]) {
            assert.equal(matchSearchExclusion({ scheme: "file", pathname }), undefined, pathname);
        }
    });
});

test("{§persistent-search-index} #91: absent or empty configuration has no hidden fallback", () => {
    for (const value of [undefined, "  "]) {
        withExclusions(value, () => {
            assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/repo/package-lock.json" }), undefined);
        });
    }
});

test("{§persistent-search-index} #1579: single-entry cache refreshes immediately when PLURNK_SERVICE_SEARCH_EXCLUDE changes", () => {
    withExclusions("*.foo", () => {
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/a/x.foo" }), "*.foo");
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/a/x.bar" }), undefined);
    });
    withExclusions("*.bar", () => {
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/a/x.foo" }), undefined);
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/a/x.bar" }), "*.bar");
    });
    withExclusions("*.foo", () => {
        assert.equal(matchSearchExclusion({ scheme: "file", pathname: "/a/x.foo" }), "*.foo");
    });
});

test("{§persistent-search-index} #729: a body longer than the bound is excluded with the bound as its reason; empty is unbounded", () => {
    const prior = process.env.PLURNK_SERVICE_SEARCH_MAX_BYTES;
    try {
        process.env.PLURNK_SERVICE_SEARCH_MAX_BYTES = "1048576";
        assert.equal(sizeExclusion(1_048_576), undefined);
        assert.equal(sizeExclusion(31_285_705), "larger than 1048576 bytes");
        process.env.PLURNK_SERVICE_SEARCH_MAX_BYTES = "";
        assert.equal(sizeExclusion(31_285_705), undefined);
        for (const invalid of ["0", "-5", "1.5", "big"]) {
            process.env.PLURNK_SERVICE_SEARCH_MAX_BYTES = invalid;
            assert.throws(() => sizeExclusion(10), /PLURNK_SERVICE_SEARCH_MAX_BYTES must be a positive integer or empty/);
        }
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_SEARCH_MAX_BYTES; else process.env.PLURNK_SERVICE_SEARCH_MAX_BYTES = prior;
    }
});
