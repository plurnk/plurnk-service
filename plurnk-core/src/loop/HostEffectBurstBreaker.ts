// {§proposal-disposition} {§operator-config-workspace-settings}
// Per-workspace rolling host-effect burst circuit breaker (#1671). Bounds autonomous blast radius
// when automatic host-effect approval (`PLURNK_SERVICE_PROPOSALS=accept`, `PLURNK_SERVICE_EFFECT_HOST=accept`,
// or standing `allow_always`) is active, escalating back to human `review` (or `reject` when unattended)
// with a durable temporary lockout (`workspaces.settings.hostBurstTrippedUntil`) that expires after
// `PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC` unless a human reviewer resolves or permanently blocks it.

import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type { Db } from "../sql/Db.ts";
import type NoticeChannel from "../packet/NoticeChannel.ts";
import WorkspaceConfig from "../config/WorkspaceConfig.ts";
import WorkspaceSettings from "../config/workspace-settings.ts";

export interface HostEffectBurstPolicy {
    readonly max: number | null;
    readonly windowMs: number;
    readonly resetMs: number;
}

export default class HostEffectBurstBreaker {
    readonly #db: Db;
    readonly #notices: NoticeChannel;
    readonly #now: () => number;
    readonly #recentExecutions = new Map<number, number[]>();

    constructor({
        db,
        notices,
        now = Date.now,
    }: {
        readonly db: Db;
        readonly notices: NoticeChannel;
        readonly now?: () => number;
    }) {
        this.#db = db;
        this.#notices = notices;
        this.#now = now;
    }

    static parsePolicy(env: NodeJS.ProcessEnv = process.env): HostEffectBurstPolicy {
        const rawMax = Knob.integer("PLURNK_SERVICE_HOST_EFFECT_BURST_MAX", -1, env);
        if (rawMax === 0) {
            throw new ConfigurationError(
                "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX",
                "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX must be -1 (disabled) or a positive integer; got 0.",
            );
        }
        const windowSec = Knob.integer("PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC", 1, env);
        const resetSec = Knob.integer("PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC", 1, env);
        return {
            max: rawMax === -1 ? null : rawMax,
            windowMs: windowSec * 1000,
            resetMs: resetSec * 1000,
        };
    }

    static validateConfiguration(env: NodeJS.ProcessEnv = process.env): void {
        HostEffectBurstBreaker.parsePolicy(env);
    }

    async readWorkspacePolicy(workspaceId: number): Promise<HostEffectBurstPolicy> {
        const env = await WorkspaceConfig.resolve(this.#db, workspaceId);
        return HostEffectBurstBreaker.parsePolicy(env);
    }

    async hasStandingRejections(workspaceId: number): Promise<boolean> {
        if (this.#db.workspace_get_settings === undefined) return false;
        const settings = await WorkspaceSettings.read(this.#db, workspaceId);
        return Object.values(settings.permissions).includes("reject_always");
    }

    async evaluateAutoAccept({
        workspaceId,
        sessionId,
        loopId,
    }: {
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
    }): Promise<{ readonly tripped: boolean; readonly newlyTripped: boolean }> {
        const policy = await this.readWorkspacePolicy(workspaceId);
        if (policy.max === null) {
            return { tripped: false, newlyTripped: false };
        }
        const now = this.#now();
        if (this.#db.workspace_get_settings !== undefined) {
            const settings = await WorkspaceSettings.read(this.#db, workspaceId);
            if (settings.hostBurstTrippedUntil !== null) {
                const untilMs = Date.parse(settings.hostBurstTrippedUntil);
                if (untilMs > now) {
                    return { tripped: true, newlyTripped: false };
                }
                if (this.#db.workspace_host_burst_trip_update !== undefined) {
                    await this.#db.workspace_host_burst_trip_update.run({
                        workspace_id: workspaceId,
                        tripped_until: null,
                    });
                }
            }
        }
        const pruned = this.#pruneRecent(workspaceId, now, policy.windowMs);
        if (pruned.length >= policy.max) {
            const trippedUntil = new Date(now + policy.resetMs).toISOString();
            if (this.#db.workspace_host_burst_trip_update !== undefined) {
                await this.#db.workspace_host_burst_trip_update.run({
                    workspace_id: workspaceId,
                    tripped_until: trippedUntil,
                });
            }
            this.#notices.push(workspaceId, sessionId, loopId, {
                source: "engine:proposals",
                kind: "host_effect_burst_tripped",
                level: "warn",
                message: "Automatic host-effect approval is suspended after a burst of host operations; pending operations require human review.",
            });
            return { tripped: true, newlyTripped: true };
        }
        return { tripped: false, newlyTripped: false };
    }

    recordAutoAcceptedExecution(workspaceId: number): void {
        const now = this.#now();
        const current = this.#recentExecutions.get(workspaceId);
        if (current === undefined) {
            this.#recentExecutions.set(workspaceId, [now]);
            return;
        }
        current.push(now);
    }

    async clearWorkspaceTrip(workspaceId: number): Promise<void> {
        this.#recentExecutions.delete(workspaceId);
        if (this.#db.workspace_host_burst_trip_update !== undefined) {
            await this.#db.workspace_host_burst_trip_update.run({
                workspace_id: workspaceId,
                tripped_until: null,
            });
        }
    }

    evictWorkspace(workspaceId: number): void {
        this.#recentExecutions.delete(workspaceId);
    }

    #pruneRecent(workspaceId: number, now: number, windowMs: number): number[] {
        const current = this.#recentExecutions.get(workspaceId);
        if (current === undefined || current.length === 0) return [];
        const cutoff = now - windowMs;
        const retained = current.filter((timestamp) => timestamp > cutoff);
        if (retained.length === 0) {
            this.#recentExecutions.delete(workspaceId);
            return [];
        }
        if (retained.length !== current.length) {
            this.#recentExecutions.set(workspaceId, retained);
        }
        return retained;
    }
}
