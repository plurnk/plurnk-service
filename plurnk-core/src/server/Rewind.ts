// {§log-wire-format} {§acp-overview} — rewind a session's conversation history and, when rooted,
// its settled file mutations after an ACPv2 cursor (`before:<L>/<T>/<S>` or `after:<L>/<T>/<S>`).
import { errnoCode, type PlurnkStatement, type RewindReport } from "@plurnk/plurnk-contracts";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { applyPatch, parsePatch, reversePatch, type StructuredPatch } from "diff";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Db } from "../sql/Db.ts";
import Fork, { ForkCursorInvalidError } from "../session/fork.ts";
import { entryAddress } from "../sql/plurnk-uri.ts";
import { daemonFailure } from "./daemon-results.ts";

type MutationRow = {
    id: number;
    loop_seq: number;
    turn_seq: number;
    sequence: number;
    op: string;
    scheme: string | null;
    pathname: string | null;
    patch: string | null;
};

type Restored = RewindReport["restored"][number];
type Skipped = RewindReport["skipped"][number];
type Stopped = Exclude<RewindReport["stopped"], null>;

export interface RewindSeam {
    readonly db: Db;
    projectRoot(workspaceId: number): Promise<string | null>;
    executorTags(workspaceId: number): readonly string[];
    apply(statement: PlurnkStatement): Promise<{ status: number; problem?: { detail?: string } }>;
}

export default class Rewind {
    static async resolveCursor(
        db: Db,
        sessionId: number,
        rawCursor: string,
    ): Promise<{ readonly cursorId: string; readonly throughId: number }> {
        if (typeof rawCursor !== "string" || rawCursor.trim().length === 0) {
            throw daemonFailure(
                "daemon:rewind",
                "cursor-invalid",
                400,
                "Rewind 'cursorId' must be a non-empty string.",
                { cursorId: rawCursor, retryable: false },
            );
        }
        try {
            return await Fork.resolveRewindCursor(db, sessionId, rawCursor);
        } catch (cause) {
            if (cause instanceof ForkCursorInvalidError) {
                throw daemonFailure("daemon:rewind", "cursor-invalid", 400, cause.message, {
                    cursorId: cause.cursorId,
                    retryable: false,
                });
            }
            throw cause;
        }
    }

    static async reverseFiles(
        seam: RewindSeam,
        args: {
            readonly workspaceId: number;
            readonly sessionId: number;
            readonly throughId: number;
        },
    ): Promise<{ readonly restored: Restored[]; readonly skipped: Skipped[]; readonly stopped: Stopped | null }> {
        const root = await seam.projectRoot(args.workspaceId);
        if (root === null) {
            return { restored: [], skipped: [], stopped: null };
        }
        const rows = await seam.db.log_file_mutations_after_id.all<MutationRow>({
            session_id: args.sessionId,
            through_id: args.throughId,
        });
        const restored: Restored[] = [];
        const skipped: Skipped[] = [];
        if (rows.length === 0) {
            return { restored, skipped, stopped: null };
        }
        const executors = seam.executorTags(args.workspaceId);
        for (const row of rows) {
            const rowCoordinate = `${row.loop_seq}/${row.turn_seq}/${row.sequence}`;
            if (row.patch === null) {
                if (row.scheme === null || row.scheme === "file") {
                    skipped.push({ coordinate: rowCoordinate, reason: "no-patch" });
                }
                continue;
            }
            for (const file of parsePatch(row.patch).toReversed()) {
                const outcome = await Rewind.#reverseFile(
                    seam,
                    { root, executors, file, coordinate: rowCoordinate },
                    restored,
                );
                if (outcome === "already-reversed") {
                    skipped.push({ coordinate: rowCoordinate, reason: "already-reversed" });
                    continue;
                }
                if (outcome !== null) {
                    return { restored, skipped, stopped: outcome };
                }
            }
        }
        return { restored, skipped, stopped: null };
    }

    static async truncateHistory(
        db: Db,
        sessionId: number,
        throughId: number,
    ): Promise<void> {
        const hadPostCursor =
            (await db.rewind_has_entries_after.get<{ present: 0 | 1 }>({
                session_id: sessionId,
                through_id: throughId,
            }))?.present ?? 0;
        await db.rewind_truncate_history({
            session_id: sessionId,
            through_id: throughId,
            had_post_cursor_entries: hadPostCursor,
        });
    }

    static async #reverseFile(
        seam: RewindSeam,
        {
            root,
            executors,
            file,
            coordinate,
        }: {
            root: string;
            executors: readonly string[];
            file: StructuredPatch;
            coordinate: string;
        },
        restored: Restored[],
    ): Promise<Stopped | "already-reversed" | null> {
        const path = file.oldFileName;
        if (typeof path !== "string" || path.length === 0) {
            throw new Error(`log:///${coordinate} keeps a patch that names no file.`);
        }
        let current: string | null;
        try {
            current = await readFile(join(root, path), "utf8");
        } catch (cause) {
            if (errnoCode(cause) !== "ENOENT") throw cause;
            current = null;
        }
        const created = file.hunks.every((hunk) => hunk.oldLines === 0);
        const removed = !created && file.hunks.every((hunk) => hunk.newLines === 0);
        const alreadyReversed = (): boolean => applyPatch(current ?? "", file) !== false;
        if (removed ? current !== null : current === null) {
            if (alreadyReversed()) return "already-reversed";
            return {
                coordinate,
                path,
                reason: "drift",
                detail: `'${path}' ${current === null ? "no longer exists" : "exists again"}; log:///${coordinate} ${removed ? "removed" : "wrote"} it.`,
            };
        }
        const previous = applyPatch(current ?? "", reversePatch(file));
        if (previous === false) {
            if (alreadyReversed()) return "already-reversed";
            return {
                coordinate,
                path,
                reason: "drift",
                detail: `'${path}' no longer holds what log:///${coordinate} wrote.`,
            };
        }
        const action: Restored["action"] = created ? "delete" : removed ? "create" : "update";
        const target = entryAddress("file", "", path, root);
        const source =
            action === "delete"
                ? `plurnk.kill(${JSON.stringify({ path: target })})`
                : `plurnk.edit(${JSON.stringify(
                      action === "update"
                          ? { path: target, range: "1,-1", text: previous }
                          : { path: target, text: previous },
                  )})`;
        const { items } = PlurnkParser.parseStatements(source, { executors: [...executors] });
        const item = items[0];
        if (items.length !== 1 || item?.kind !== "statement") {
            throw new Error(
                `rewind of log:///${coordinate} built an operation the parser refused: ${source.slice(0, 120)}`,
            );
        }
        const result = await seam.apply(item.statement);
        if (result.status >= 300) {
            return {
                coordinate,
                path,
                reason: "refused",
                detail: result.problem?.detail ?? `The reversing operation answered ${result.status}.`,
            };
        }
        restored.push({ coordinate, path, action });
        return null;
    }
}
