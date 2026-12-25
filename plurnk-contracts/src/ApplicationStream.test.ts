import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
    resolveExecutionStreamTarget,
    summarizeExecutionChannels,
} from "./index.ts";

describe("{§execution-output-identity} ApplicationStream helpers", () => {
    test("{§execution-output-identity} resolveExecutionStreamTarget resolves stream URIs and rooted/unrooted execution pathnames without doubling runtime prefixes", () => {
        const shStmt = { runtime: "sh" as const };
        const noteStmt = { op: "note" as const };

        assert.equal(
            resolveExecutionStreamTarget(shStmt, { attrs: { pathname: "/sh/5e8ea474" } }),
            "exec:///sh/5e8ea474",
        );
        assert.equal(
            resolveExecutionStreamTarget(shStmt, {}, { attrs: { pathname: "5e8ea474" } }),
            "exec:///sh/5e8ea474",
        );
        assert.equal(
            resolveExecutionStreamTarget(noteStmt, { attrs: { stream: "mcp:///gitea/123" } }),
            "mcp:///gitea/123",
        );
        assert.equal(resolveExecutionStreamTarget(noteStmt, { attrs: { pathname: "/note/1" } }), null);
        assert.equal(resolveExecutionStreamTarget(undefined, { attrs: { pathname: "/sh/1" } }), null);
    });

    test("{§execution-output-identity} summarizeExecutionChannels extracts result, stdout/stderr, and fallback channels with error flags", () => {
        assert.deepEqual(summarizeExecutionChannels(undefined), { errored: false });

        assert.deepEqual(
            summarizeExecutionChannels({
                results: { content: '{"ok":true}', state: "closed", mimetype: "application/json" },
            }),
            { content: '{"ok":true}', errored: false },
        );

        assert.deepEqual(
            summarizeExecutionChannels({
                stdout: { content: "line1", state: "closed", mimetype: "text/plain" },
                stderr: { content: "err1\n", state: "closed", mimetype: "text/plain" },
            }),
            { stdout: "line1", stderr: "err1\n", content: "line1\nerr1\n", errored: false },
        );

        assert.deepEqual(
            summarizeExecutionChannels({
                stdout: { content: "line1\n", state: "closed", mimetype: "text/plain" },
                stderr: { content: "err1\n", state: "errored", mimetype: "text/plain" },
            }),
            { stdout: "line1\n", stderr: "err1\n", content: "line1\nerr1\n", errored: true },
        );

        assert.deepEqual(
            summarizeExecutionChannels({
                events: { content: "a", state: "closed", mimetype: "text/plain" },
                diagnostics: { content: "b", state: "errored", mimetype: "text/plain" },
            }),
            { content: "a\nb", errored: true },
        );
    });
});
