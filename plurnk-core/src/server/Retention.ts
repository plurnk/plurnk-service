// {§content-store} — the operator's retention policy, read once from the environment and run
// as set statements: on the daemon's cadence while it runs, and as a shutdown step before the
// planner statistics. Packet/response retention is separate from unreferenced-content collection.
import type { Db } from "../sql/Db.ts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import ChannelSegments from "../schemes/ChannelSegments.ts";
import ContentUse from "../sql/ContentUse.ts";

export interface RetentionPolicy {
    readonly retainPacketTurns: number;   // -1 = every packet
    readonly retainPacketMs: number;      // -1 = no age limit
    readonly retainResponseTurns: number; // -1 = every response body
    readonly retainResponseMs: number;    // -1 = no age limit
    readonly retainPressureTurns: number; // -1 = disabled, >= 0 = target completed-turn window under quota pressure
    readonly retainStreamBytes: number;   // -1 = no byte limit, >0 = max retained bytes per stream
    readonly retainStreamMs: number;      // -1 = no age limit
    readonly streamSegmentBytes: number;  // >0 = target bytes per stream segment
    readonly intervalMs: number;          // 0 = shutdown only
    readonly autoVacuum: AutoVacuum;
    readonly reclaimMinFreeBytes: number; // 0 = reclaim every pass
}

type AutoVacuum = "incremental" | "none";

// SQLite's PRAGMA auto_vacuum codes for the modes the daemon manages.
const AUTO_VACUUM_CODE: Readonly<Record<AutoVacuum, number>> = Object.freeze({ none: 0, incremental: 2 });

export const retentionPolicy = (env: NodeJS.ProcessEnv = process.env): RetentionPolicy => {
    const retainStreamBytes = Knob.integer("PLURNK_SERVICE_RETAIN_STREAM_BYTES", -1, env);
    if (retainStreamBytes === 0) {
        throw new ConfigurationError(
            "PLURNK_SERVICE_RETAIN_STREAM_BYTES",
            "PLURNK_SERVICE_RETAIN_STREAM_BYTES must be -1 or a positive safe integer byte count, got 0.",
        );
    }
    return {
        retainPacketTurns: Knob.integer("PLURNK_SERVICE_RETAIN_PACKET_TURNS", -1, env),
        retainPacketMs: Knob.integer("PLURNK_SERVICE_RETAIN_PACKET_MS", -1, env),
        retainResponseTurns: Knob.integer("PLURNK_SERVICE_RETAIN_RESPONSE_TURNS", -1, env),
        retainResponseMs: Knob.integer("PLURNK_SERVICE_RETAIN_RESPONSE_MS", -1, env),
        retainPressureTurns: Knob.integer("PLURNK_SERVICE_RETAIN_PRESSURE_TURNS", -1, env),
        retainStreamBytes,
        retainStreamMs: Knob.integer("PLURNK_SERVICE_RETAIN_STREAM_MS", -1, env),
        streamSegmentBytes: Knob.integer("PLURNK_SERVICE_STREAM_SEGMENT_BYTES", 1, env),
        intervalMs: Knob.integer("PLURNK_SERVICE_RETENTION_INTERVAL_MS", 0, env),
        autoVacuum: Knob.choice("PLURNK_SERVICE_AUTO_VACUUM", ["incremental", "none"], env),
        reclaimMinFreeBytes: Knob.integer("PLURNK_SERVICE_RECLAIM_MIN_FREE_BYTES", 0, env),
    };
};

export default class Retention {
    readonly #db: Db;
    readonly #policy: RetentionPolicy;
    #timer: ReturnType<typeof setInterval> | null = null;

    constructor(db: Db, policy: RetentionPolicy) {
        this.#db = db;
        this.#policy = policy;
    }

    get policy(): RetentionPolicy { return this.#policy; }

    // {§content-store} {§host-resource-cache} — once per open: evict any legacy tenant rows for
    // host-backed read-only projections (`skill://plurnk/**` and host-configured local skills), convert
    // auto-vacuum mode when policy differs, and reclaim any freelist pages + checkpoint/truncate startup
    // or migration `-wal` before serving (#1698, #1712, #1840).
    async prepareStorage(hostSkillAuthorities: readonly string[] = ["plurnk"]): Promise<{ converted: boolean; pagesBefore: number; pagesAfter: number; evictedHostEntries: number }> {
        const before = await this.#pages();
        const authorities = JSON.stringify([...new Set(["plurnk", ...hostSkillAuthorities])]);
        const evictedHostEntries = await ContentUse.collect(this.#db, async () => {
            const evicted = await this.#db.retention_evict_host_cached_entries.run({ authorities });
            if (evicted.changes > 0) {
                await this.#db.retention_collect_derivations.run({});
                await this.#db.retention_collect_contents.run({});
                await this.#db.retention_collect_native_contents.run({});
            }
            return evicted.changes;
        }) ?? 0;
        if (evictedHostEntries > 0) {
            await this.#db.retention_optimize_fts.run({});
        }
        const mode = await this.#db.retention_auto_vacuum_mode.get<{ auto_vacuum: number }>({});
        if (mode?.auto_vacuum === AUTO_VACUUM_CODE[this.#policy.autoVacuum]) {
            await this.#reclaim(true);
            await this.#db.retention_wal_truncate.run({});
            const after = await this.#pages();
            return { converted: false, pagesBefore: before.pages, pagesAfter: after.pages, evictedHostEntries };
        }
        if (this.#policy.autoVacuum === "incremental") await this.#db.retention_convert_incremental({});
        else await this.#db.retention_convert_none({});
        await this.#db.retention_wal_truncate.run({});
        const after = await this.#pages();
        return { converted: true, pagesBefore: before.pages, pagesAfter: after.pages, evictedHostEntries };
    }

    async #pages(): Promise<{ pages: number; free: number; pageSize: number }> {
        const row = await this.#db.retention_page_counts.get<{ pages: number; free: number; pageSize: number }>({});
        if (row === undefined) throw new Error("page counts are unavailable");
        return row;
    }

    // Release expired compositions, response bodies, and sealed stream head segments before collecting unreferenced content.
    async run(
        now: number = Date.now(),
        options: {
            readonly forceVacuum?: boolean;
            readonly waitForIdle?: boolean;
            readonly aggressiveStreamTrim?: boolean;
            readonly pressure?: boolean;
            readonly emergencyForensicDrain?: boolean;
            readonly workspaceId?: number;
            readonly evictDerivations?: boolean;
            readonly onCollected?: () => void;
        } = {},
    ): Promise<{ retiredPackets: number; retiredResponses: number; evictedStreamSegments: number; collectedItems: number; collectedDerivations: number; collectedContents: number; reclaimedPages: number }> {
        const {
            retainPacketTurns,
            retainPacketMs,
            retainResponseTurns,
            retainResponseMs,
            retainPressureTurns,
            retainStreamBytes,
            retainStreamMs,
        } = this.#policy;
        const keepPacketTurns = options.emergencyForensicDrain === true
            ? 0
            : options.pressure === true && retainPressureTurns >= 0
                ? (retainPacketTurns < 0 ? retainPressureTurns : Math.min(retainPacketTurns, retainPressureTurns))
                : retainPacketTurns;
        const keepResponseTurns = options.emergencyForensicDrain === true
            ? 0
            : options.pressure === true && retainPressureTurns >= 0
                ? (retainResponseTurns < 0 ? retainPressureTurns : Math.min(retainResponseTurns, retainPressureTurns))
                : retainResponseTurns;
        const workspaceScope = options.workspaceId ?? null;
        const packets = await this.#db.retention_retire_packets.run({
            keep_turns: keepPacketTurns,
            keep_ms: retainPacketMs,
            now_ms: now,
            workspace_id: workspaceScope,
        });
        const responses = await this.#db.retention_retire_responses.run({
            keep_turns: keepResponseTurns,
            keep_ms: retainResponseMs,
            now_ms: now,
            workspace_id: workspaceScope,
        });
        if (options.pressure === true || options.emergencyForensicDrain === true) {
            await this.#db.retention_collect_consumed_ambient_events.run({
                workspace_id: workspaceScope,
            });
        }
        const streams = await ChannelSegments.rotateByPolicy(this.#db, {
            maxBytes: options.aggressiveStreamTrim === true ? 0 : retainStreamBytes,
            maxAgeMs: retainStreamMs,
            nowMs: now,
            ...(options.workspaceId === undefined ? {} : { workspaceId: options.workspaceId }),
        });
        const collected = await this.collectAndReclaim({
            ...options,
            ...(options.pressure === true && options.evictDerivations === undefined ? { evictDerivations: true } : {}),
        });
        return {
            retiredPackets: packets.changes,
            retiredResponses: responses.changes,
            evictedStreamSegments: streams.evictedSegments,
            ...collected,
        };
    }

    // {§storage-quota} {§content-store} Collect unreferenced derivations and contents (including
    // unified packet-section items) immediately after session/workspace deletion, return freed pages
    // via incremental_vacuum, and truncate WAL without expiring live turns' retention windows.
    async collectAndReclaim(
        options: {
            readonly forceVacuum?: boolean;
            readonly pressure?: boolean;
            readonly evictDerivations?: boolean;
            readonly workspaceId?: number;
            readonly waitForIdle?: boolean;
            readonly onCollected?: () => void;
        } = {},
    ): Promise<{ collectedItems: number; collectedDerivations: number; collectedContents: number; reclaimedPages: number }> {
        const collectFn = options.waitForIdle === true ? ContentUse.collectWhenIdle : ContentUse.collect;
        const collected = await collectFn(this.#db, async () => {
            if (options.evictDerivations === true) {
                const scope = { workspace_id: options.workspaceId ?? null };
                await this.#db.retention_evict_entry_derivations.run(scope);
                await this.#db.retention_evict_log_derivations.run(scope);
                await this.#db.retention_evict_turn_source_derivations.run(scope);
            }
            const derivations = await this.#db.retention_collect_derivations.run({});
            const contents = await this.#db.retention_collect_contents.run({});
            const native = await this.#db.retention_collect_native_contents.run({});
            return { derivations: derivations.changes, contents: contents.changes + native.changes };
        });
        if (collected !== null) options.onCollected?.();
        const collectedDerivations = collected?.derivations ?? 0;
        if (options.forceVacuum === true || (options.pressure === true && collectedDerivations > 0)) {
            await this.#db.retention_optimize_fts.run({});
        } else if (collectedDerivations > 0) {
            await this.#db.retention_merge_fts.run({});
        }
        const reclaimedPages = await this.#reclaim(options.forceVacuum === true);
        // `.run`, not `.all`: `.all` is served by a read-only reader, and a checkpoint there is an I/O error.
        await this.#db.retention_wal_truncate.run({});
        await this.#db.maintenance_shrink_memory.run({});
        return {
            collectedItems: 0,
            collectedDerivations,
            collectedContents: collected?.contents ?? 0,
            reclaimedPages,
        };
    }

    // {§content-store} {§storage-quota} Purge payloads of oldest-killed retired (active=0) log rows
    // and unreferenced completed-turn ops/reasoning sources from the hidden recycle bin under a hard
    // physical quota ceiling, then GC orphaned contents/derivations, compact FTS5, and vacuum (#1713).
    async purgeRecycleBin(options: {
        readonly limit?: number;
        readonly workspaceId?: number;
        readonly waitForIdle?: boolean;
        readonly onCollected?: () => void;
    } = {}): Promise<{ readonly purgedLogs: number; readonly purgedSources: number; readonly collectedContents: number; readonly reclaimedPages: number }> {
        const limit = Math.max(1, Math.floor(options.limit ?? 64));
        const scope = { workspace_id: options.workspaceId ?? null, limit };
        const collectFn = options.waitForIdle === true ? ContentUse.collectWhenIdle : ContentUse.collect;
        const purged = await collectFn(this.#db, async () => {
            await this.#db.retention_ensure_empty_content.run({});
            const logs = await this.#db.retention_purge_log_bin.run(scope);
            const sources = await this.#db.retention_purge_turn_source_bin.run(scope);
            const packets = await this.#db.retention_purge_retired_turn_packets.run({ workspace_id: options.workspaceId ?? null });
            const derivations = await this.#db.retention_collect_derivations.run({});
            const contents = await this.#db.retention_collect_contents.run({});
            const native = await this.#db.retention_collect_native_contents.run({});
            return {
                purgedLogs: logs.changes,
                purgedSources: sources.changes + packets.changes,
                collectedDerivations: derivations.changes,
                collectedContents: contents.changes + native.changes,
            };
        });
        if (purged === null) {
            return { purgedLogs: 0, purgedSources: 0, collectedContents: 0, reclaimedPages: 0 };
        }
        options.onCollected?.();
        if (purged.collectedDerivations > 0 || purged.purgedLogs > 0 || purged.purgedSources > 0) {
            await this.#db.retention_optimize_fts.run({});
        }
        const reclaimedPages = await this.#reclaim(true);
        await this.#db.retention_wal_truncate.run({});
        await this.#db.maintenance_shrink_memory.run({});
        return {
            purgedLogs: purged.purgedLogs,
            purgedSources: purged.purgedSources,
            collectedContents: purged.collectedContents,
            reclaimedPages,
        };
    }

    // {§content-store} — free pages go back to the OS once they reach the policy's floor;
    // below it they stay for SQLite to reuse. Under auto_vacuum=none there is nothing to step.
    async #reclaim(force = false): Promise<number> {
        if (this.#policy.autoVacuum === "none") return 0;
        const { free, pageSize } = await this.#pages();
        if (free === 0 || (!force && free * pageSize < this.#policy.reclaimMinFreeBytes)) return 0;
        // SQLite frees one page per step of this pragma; stepping it to completion frees them all.
        await this.#db.retention_incremental_vacuum.all({});
        return free - (await this.#pages()).free;
    }

    // The cadence: unref'd so an idle daemon still exits; a pass that fails reports through the
    // caller's handler and does not stop the cadence.
    start(onError: (cause: unknown) => void): void {
        if (this.#policy.intervalMs === 0 || this.#timer !== null) return;
        this.#timer = setInterval(() => { this.run().catch(onError); }, this.#policy.intervalMs);
        this.#timer.unref();
    }

    stop(): void {
        if (this.#timer !== null) clearInterval(this.#timer);
        this.#timer = null;
    }
}
