import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import SqlRiteCore from "@possumtech/sqlrite/core";
import { inspectRenoCensus } from "./reno-census.mjs";

test("{§reno} {§test-artifact-retention} inspectRenoCensus separates actionable model failures, capacity 413/507 statuses, client rows, and rejected turn_attempts", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "plurnk-reno-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));

    const sessionDbPath = join(dir, "specimen.db");
    {
        using db = SqlRiteCore.openDb({ path: sessionDbPath });
        db.exec(`
            CREATE TABLE log_entries (
                id INTEGER PRIMARY KEY,
                origin TEXT NOT NULL,
                op TEXT,
                scheme TEXT,
                status_rx INTEGER NOT NULL,
                rx TEXT NOT NULL
            );
            CREATE TABLE inference_calls (
                id INTEGER PRIMARY KEY,
                request_model TEXT NOT NULL
            );
            CREATE TABLE model_calls (
                id INTEGER PRIMARY KEY,
                finish_reason TEXT,
                response_model TEXT
            );
            CREATE TABLE turn_attempts (
                id INTEGER PRIMARY KEY,
                model_call_id INTEGER NOT NULL,
                accepted INTEGER,
                parse_errors TEXT NOT NULL
            );
        `);

        const insertLog = db.prepare(
            "INSERT INTO log_entries (origin, op, scheme, status_rx, rx) VALUES ($origin, $op, $scheme, $status_rx, $rx)",
        );
        insertLog.run({ origin: "model", op: "read", scheme: "file", status_rx: 200, rx: "ok" });
        insertLog.run({
            origin: "model",
            op: "edit",
            scheme: "file",
            status_rx: 400,
            rx: JSON.stringify({
                status: 400,
                problem: {
                    type: "urn:plurnk:problem:invalid-range",
                    title: "Invalid range",
                    status: 400,
                    detail: "Range anchor mismatch on src/a.ts.",
                },
            }),
        });
        insertLog.run({
            origin: "model",
            op: "read",
            scheme: "file",
            status_rx: 507,
            rx: JSON.stringify({
                status: 507,
                problem: {
                    type: "urn:plurnk:problem:budget-exceeded",
                    title: "Budget exceeded",
                    status: 507,
                    detail: "Read exceeds remaining context budget.",
                },
            }),
        });
        // Client-origin 400 must not count toward model RENO friction.
        insertLog.run({
            origin: "client",
            op: "edit",
            scheme: "file",
            status_rx: 400,
            rx: JSON.stringify({ status: 400, problem: { type: "urn:plurnk:problem:client-bad-request", detail: "Client refusal" } }),
        });

        db.exec(`
            INSERT INTO inference_calls (id, request_model) VALUES (1, 'openai/test-model'), (2, 'openai/test-model');
            INSERT INTO model_calls (id, finish_reason, response_model) VALUES (1, 'tool_calls', 'test-model'), (2, 'stop', 'test-model');
            INSERT INTO turn_attempts (id, model_call_id, accepted, parse_errors) VALUES
                (1, 1, 1, '[]'),
                (2, 2, 0, '[{"message":"bare assistant prose without terminal tool call"}]');
        `);
    }

    // Auxiliary non-session SQLite file (e.g. host.db) should be skipped cleanly.
    const auxDbPath = join(dir, "host.db");
    {
        using aux = SqlRiteCore.openDb({ path: auxDbPath });
        aux.exec("CREATE TABLE cache_meta (key TEXT PRIMARY KEY, value TEXT);");
    }

    const report = await inspectRenoCensus([dir]);
    assert.deepEqual(report.databases, { discovered: 2, inspected: 1, skipped: 1 });
    assert.equal(report.operations.total, 3);
    assert.equal(report.operations.actionableFailures, 1);
    assert.equal(report.operations.capacityStatuses, 1);
    assert.equal(report.operations.actionableByFamily.length, 1);
    assert.equal(report.operations.actionableByFamily[0].op, "edit");
    assert.equal(report.operations.actionableByFamily[0].code, "urn:plurnk:problem:invalid-range");
    assert.equal(report.operations.capacityByFamily.length, 1);
    assert.equal(report.operations.capacityByFamily[0].status, 507);

    assert.equal(report.emissionAttempts.total, 2);
    assert.equal(report.emissionAttempts.accepted, 1);
    assert.equal(report.emissionAttempts.rejected, 1);
    assert.equal(report.emissionAttempts.rejectedByReason.length, 1);
    assert.equal(report.emissionAttempts.rejectedByReason[0].finishReason, "stop");
    assert.match(report.emissionAttempts.rejectedByReason[0].error, /bare assistant prose/u);
});
