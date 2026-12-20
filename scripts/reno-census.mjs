// {§reno} {§test-artifact-retention} {§share-packet-names} — Forensic RENO friction census across
// benchmark and dogfood SQLite databases: aggregates model-origin operation refusals (separating
// 413/507 capacity/quota statuses from actionable friction) and rejected emission turn_attempts.
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import SqlRiteCore from "@possumtech/sqlrite/core";
import { Share } from "@plurnk/plurnk-digest";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: npm run audit:reno -- <db-or-dir>... [--json]
Summarizes model-origin operation failures (status_rx >= 400, separating 413/507 capacity/quota rows from actionable friction) and rejected emission attempts (turn_attempts.accepted = 0) across one or more SQLite databases or directories ({§reno}, {§test-artifact-retention}). Live WAL databases are snapshotted via Share.snapshot before read-only inspection ({§share-packet-names}).
Reads: <db-or-dir>... recursively for *.db files.
Writes: Markdown or JSON summary to stdout.
`);

const CAPACITY_STATUSES = new Set([413, 507]);

const discoverDatabases = async (inputs) => {
    const found = new Set();
    const walk = async (target) => {
        const info = await stat(target);
        if (info.isFile()) {
            if (target.endsWith(".db")) found.add(resolve(target));
            return;
        }
        if (!info.isDirectory()) return;
        const entries = await readdir(target, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name === "node_modules" || entry.name === ".git") continue;
            const child = join(target, entry.name);
            if (entry.isDirectory()) {
                await walk(child);
            } else if (entry.isFile() && entry.name.endsWith(".db")) {
                found.add(resolve(child));
            }
        }
    };
    for (const input of inputs) await walk(resolve(input));
    return [...found].toSorted();
};

const extractProblemSummary = (rx, statusRx) => {
    if (typeof rx === "string" && rx.trim().startsWith("{")) {
        try {
            const parsed = JSON.parse(rx);
            const problem = parsed !== null && typeof parsed === "object" && typeof parsed.problem === "object" && parsed.problem !== null
                ? parsed.problem
                : parsed;
            if (problem !== null && typeof problem === "object") {
                const code = typeof problem.type === "string" && problem.type.length > 0
                    ? problem.type
                    : (typeof problem.title === "string" && problem.title.length > 0 ? problem.title : String(statusRx));
                const detail = typeof problem.detail === "string" && problem.detail.length > 0
                    ? problem.detail
                    : (typeof problem.title === "string" ? problem.title : "");
                return { code, detail: detail.replaceAll(/\s+/gu, " ").trim().slice(0, 180) };
            }
        } catch {
            // Fall through to plain text excerpt.
        }
    }
    const excerpt = typeof rx === "string" && rx.trim().length > 0
        ? rx.replaceAll(/\s+/gu, " ").trim().slice(0, 180)
        : "(purged or empty)";
    return { code: String(statusRx), detail: excerpt };
};

const extractFirstParseError = (raw) => {
    if (typeof raw !== "string" || raw.length === 0) return "(none)";
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
            const first = parsed[0];
            if (typeof first === "string") return first.replaceAll(/\s+/gu, " ").trim().slice(0, 180);
            if (first !== null && typeof first === "object") {
                const msg = typeof first.message === "string"
                    ? first.message
                    : (typeof first.detail === "string" ? first.detail : JSON.stringify(first));
                return msg.replaceAll(/\s+/gu, " ").trim().slice(0, 180);
            }
        }
    } catch {
        // Return raw excerpt below.
    }
    return raw.replaceAll(/\s+/gu, " ").trim().slice(0, 180);
};

export const inspectRenoCensus = async (inputs) => {
    const dbPaths = await discoverDatabases(inputs);
    const actionableMap = new Map();
    const capacityMap = new Map();
    const rejectedMap = new Map();

    let inspectedDatabases = 0;
    let skippedDatabases = 0;
    let modelOperations = 0;
    let actionableFailureTotal = 0;
    let capacityStatusTotal = 0;
    let emissionAttemptsTotal = 0;
    let emissionAttemptsAccepted = 0;
    let emissionAttemptsRejected = 0;

    const scratch = await mkdtemp(join(tmpdir(), "plurnk-reno-census-"));
    try {
        let snapSeq = 0;
        for (const source of dbPaths) {
            let readablePath = source;
            if (existsSync(`${source}-wal`)) {
                snapSeq += 1;
                readablePath = join(scratch, `snap-${snapSeq}.db`);
                Share.snapshot(source, readablePath);
            }

            using db = SqlRiteCore.openDb({ path: readablePath, readOnly: true });
            const objects = new Set(
                db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')").all().map((row) => row.name),
            );
            if (!objects.has("log_entries") || !objects.has("turn_attempts")) {
                skippedDatabases += 1;
                continue;
            }
            inspectedDatabases += 1;

            const opCountRow = db.prepare(
                "SELECT COUNT(*) AS n FROM log_entries WHERE origin = 'model' AND op IS NOT NULL",
            ).get();
            modelOperations += Number(opCountRow?.n ?? 0);

            const failedRows = db.prepare(
                "SELECT op, scheme, status_rx, rx FROM log_entries WHERE origin = 'model' AND op IS NOT NULL AND status_rx >= 400",
            ).all();
            for (const row of failedRows) {
                const status = Number(row.status_rx);
                const op = String(row.op);
                const scheme = row.scheme == null ? "-" : String(row.scheme);
                const { code, detail } = extractProblemSummary(row.rx, status);
                const key = `${op}\0${scheme}\0${status}\0${code}`;
                const bucketMap = CAPACITY_STATUSES.has(status) ? capacityMap : actionableMap;
                if (CAPACITY_STATUSES.has(status)) capacityStatusTotal += 1;
                else actionableFailureTotal += 1;

                const existing = bucketMap.get(key);
                if (existing === undefined) {
                    bucketMap.set(key, { op, scheme, status, code, count: 1, sampleDetail: detail });
                } else {
                    existing.count += 1;
                }
            }

            const attemptRollup = db.prepare(
                "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN accepted = 1 THEN 1 ELSE 0 END), 0) AS accepted, COALESCE(SUM(CASE WHEN accepted = 0 THEN 1 ELSE 0 END), 0) AS rejected FROM turn_attempts",
            ).get();
            emissionAttemptsTotal += Number(attemptRollup?.total ?? 0);
            emissionAttemptsAccepted += Number(attemptRollup?.accepted ?? 0);
            emissionAttemptsRejected += Number(attemptRollup?.rejected ?? 0);

            if (objects.has("model_calls") && objects.has("inference_calls")) {
                const rejectedRows = db.prepare(`
                    SELECT a.parse_errors,
                           mc.finish_reason,
                           COALESCE(mc.response_model, ic.request_model) AS model
                    FROM turn_attempts a
                    JOIN model_calls mc ON mc.id = a.model_call_id
                    JOIN inference_calls ic ON ic.id = mc.id
                    WHERE a.accepted = 0
                `).all();
                for (const row of rejectedRows) {
                    const finishReason = row.finish_reason == null ? "none" : String(row.finish_reason);
                    const error = extractFirstParseError(row.parse_errors);
                    const model = row.model == null ? "unknown" : String(row.model);
                    const key = `${finishReason}\0${error}`;
                    const existing = rejectedMap.get(key);
                    if (existing === undefined) {
                        rejectedMap.set(key, { finishReason, error, count: 1, models: new Set([model]) });
                    } else {
                        existing.count += 1;
                        existing.models.add(model);
                    }
                }
            }
        }
    } finally {
        await rm(scratch, { recursive: true, force: true });
    }

    const byCountDesc = (left, right) => right.count - left.count || String(left.op ?? left.error).localeCompare(String(right.op ?? right.error));

    return {
        databases: {
            discovered: dbPaths.length,
            inspected: inspectedDatabases,
            skipped: skippedDatabases,
        },
        operations: {
            total: modelOperations,
            actionableFailures: actionableFailureTotal,
            capacityStatuses: capacityStatusTotal,
            actionableByFamily: [...actionableMap.values()].toSorted(byCountDesc),
            capacityByFamily: [...capacityMap.values()].toSorted(byCountDesc),
        },
        emissionAttempts: {
            total: emissionAttemptsTotal,
            accepted: emissionAttemptsAccepted,
            rejected: emissionAttemptsRejected,
            rejectedByReason: [...rejectedMap.values()]
                .map(({ models, ...rest }) => ({ ...rest, models: [...models].toSorted() }))
                .toSorted(byCountDesc),
        },
    };
};

const renderMarkdown = (report) => {
    const lines = [
        "# RENO Friction Census",
        "",
        `- Databases: ${report.databases.inspected} inspected (${report.databases.skipped} non-session skipped)`,
        `- Model operations: ${report.operations.total} total, ${report.operations.actionableFailures} actionable failure(s), ${report.operations.capacityStatuses} capacity/quota status row(s) (413/507)`,
        `- Emission attempts: ${report.emissionAttempts.total} total (${report.emissionAttempts.accepted} accepted, ${report.emissionAttempts.rejected} rejected)`,
    ];

    if (report.operations.actionableByFamily.length > 0) {
        lines.push("", "## Actionable Model Operation Failures", "", "| Count | Op | Scheme | Status | Problem | Sample Detail |", "| ---: | --- | --- | ---: | --- | --- |");
        for (const row of report.operations.actionableByFamily) {
            lines.push(`| ${row.count} | \`${row.op}\` | \`${row.scheme}\` | ${row.status} | \`${row.code}\` | ${row.sampleDetail.replaceAll("|", "\\|")} |`);
        }
    }

    if (report.operations.capacityByFamily.length > 0) {
        lines.push("", "## Capacity / Quota Status Rows (413 / 507)", "", "| Count | Op | Scheme | Status | Problem | Sample Detail |", "| ---: | --- | --- | ---: | --- | --- |");
        for (const row of report.operations.capacityByFamily) {
            lines.push(`| ${row.count} | \`${row.op}\` | \`${row.scheme}\` | ${row.status} | \`${row.code}\` | ${row.sampleDetail.replaceAll("|", "\\|")} |`);
        }
    }

    if (report.emissionAttempts.rejectedByReason.length > 0) {
        lines.push("", "## Rejected Emission Attempts (`accepted = 0`)", "", "| Count | Finish Reason | Models | First Parse Error |", "| ---: | --- | --- | --- |");
        for (const row of report.emissionAttempts.rejectedByReason) {
            lines.push(`| ${row.count} | \`${row.finishReason}\` | ${row.models.join(", ")} | ${row.error.replaceAll("|", "\\|")} |`);
        }
    }

    return lines.join("\n");
};

if (import.meta.main) {
    const rawArgs = process.argv.slice(2);
    const jsonFlag = rawArgs.includes("--json");
    const targets = rawArgs.filter((arg) => arg !== "--json");
    if (targets.length === 0) {
        process.stderr.write("usage: npm run audit:reno -- <db-or-dir>... [--json]\n");
        process.exit(1);
    }
    const report = await inspectRenoCensus(targets);
    if (jsonFlag) {
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
        process.stdout.write(`${renderMarkdown(report)}\n`);
    }
}
