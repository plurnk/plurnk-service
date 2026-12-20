import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { lookup, resetCatalog } from "@plurnk/plurnk-models";
import HostPaths from "../config/HostPaths.ts";
import { OperationFailureError } from "../sql/results.ts";
import ServiceUpdater from "./ServiceUpdater.ts";

test("{§startup-admission} refuses update with 403 update-disabled when PLURNK_SERVICE_UPDATEABLE=0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plurnk-service-update-disabled-"));
    try {
        const hostPaths = new HostPaths({ home: dir, env: { PLURNK_SERVICE_STATE_ROOT: dir } });
        await assert.rejects(
            () => ServiceUpdater.run({
                env: { PLURNK_SERVICE_UPDATEABLE: "0" },
                hostPaths,
            }),
            (err: unknown) => {
                assert.ok(err instanceof OperationFailureError);
                assert.equal(err.result.status, 403);
                assert.equal(err.result.problem.type, "https://problems.plurnk.xyz/daemon/update/update-disabled");
                assert.match(err.message, /disabled by operator policy/);
                assert.doesNotMatch(err.message, /PLURNK_SERVICE_UPDATEABLE/);
                return true;
            },
        );
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("{§startup-admission} updates cached model catalog and reports package upgrade instructions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plurnk-service-update-run-"));
    try {
        const hostPaths = new HostPaths({ home: dir, env: { PLURNK_SERVICE_STATE_ROOT: dir } });
        const fakeApi = {
            openai: {
                id: "openai",
                name: "OpenAI",
                npm: "@ai-sdk/openai",
                env: ["OPENAI_API_KEY"],
                models: {
                    "gpt-update-test": {
                        name: "GPT Update Test",
                        reasoning: true,
                        reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }],
                        attachment: true,
                        tool_call: true,
                        modalities: { input: ["text"], output: ["text"] },
                        limit: { context: 256000, output: 32000 },
                    },
                },
            },
        };
        const fakeFetch: typeof globalThis.fetch = async () => new Response(JSON.stringify(fakeApi), {
            status: 200,
            headers: { "content-type": "application/json", etag: '"etag-update-1"' },
        });

        const sourceResult = await ServiceUpdater.run({
            env: { PLURNK_SERVICE_UPDATEABLE: "1" },
            hostPaths,
            fetch: fakeFetch,
            buildInfo: {
                package: "@plurnk/plurnk-service",
                version: "4.4.0",
                artifact: "source",
                path: dir,
                revision: "deadbeef",
                dirty: false,
            },
        });
        assert.equal(sourceResult.catalog.status, "updated");
        assert.equal(sourceResult.service.artifact, "source");
        assert.equal(sourceResult.service.version, "4.4.0");
        assert.equal(lookup("openai", "gpt-update-test")?.name, "GPT Update Test");
        assert.match(ServiceUpdater.formatReport(sourceResult), /catalog: updated/);
        assert.match(ServiceUpdater.formatReport(sourceResult), /source checkout/);
        assert.match(ServiceUpdater.formatReport(sourceResult), /npm install -g --ignore-scripts @plurnk\/plurnk-service@latest @plurnk\/plurnk@latest/);

        const distResult = await ServiceUpdater.run({
            env: { PLURNK_SERVICE_UPDATEABLE: "1" },
            hostPaths,
            fetch: async () => new Response(null, { status: 304 }),
            buildInfo: {
                package: "@plurnk/plurnk-service",
                version: "4.4.0",
                artifact: "dist",
                path: dir,
            },
        });
        assert.equal(distResult.catalog.status, "unchanged");
        assert.equal(distResult.service.artifact, "dist");
        assert.equal(distResult.service.version, "4.4.0");
        assert.match(
            ServiceUpdater.formatReport(distResult),
            /version: @plurnk\/plurnk-service@4\.4\.0 — to update packages, stop the daemon and run: npm install -g --ignore-scripts @plurnk\/plurnk-service@latest @plurnk\/plurnk@latest/,
        );
    } finally {
        resetCatalog();
        rmSync(dir, { recursive: true, force: true });
    }
});
