import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseEnv } from "node:util";
import { resolveModuleOptions } from "./config.ts";
import createDaemonModule from "./daemon-module.ts";
import AcpDefault, { Module, SessionTranslator, terminalIdForEntry } from "./index.ts";

test("{§acp-daemon-client} package root and daemon-module export Module, SessionTranslator, and terminalIdForEntry", () => {
    assert.equal(AcpDefault, Module);
    assert.equal(typeof SessionTranslator, "function");
    assert.equal(terminalIdForEntry(42), "term:42");
    assert.ok(createDaemonModule() instanceof Module);
});

test("{§acp-history-window} package .env.defaults configures 25-loop initial replay window bounded by 200000 chars", () => {
    const defaults = parseEnv(readFileSync(new URL("../.env.defaults", import.meta.url), "utf8"));
    const resolved = resolveModuleOptions({ env: defaults });
    assert.equal(resolved.historyLoops, 25);
    assert.equal(resolved.historyPageChars, 200000);
});
