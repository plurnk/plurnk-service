import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { Notice } from "@plurnk/plurnk-contracts";
import type { Db } from "../sql/Db.ts";
import HostEffectBurstBreaker from "./HostEffectBurstBreaker.ts";
import type NoticeChannel from "../packet/NoticeChannel.ts";

const KEYS = [
    "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC",
] as const;

const savedEnv = new Map<string, string | undefined>(KEYS.map((key) => [key, process.env[key]]));
afterEach(() => {
    for (const key of KEYS) {
        const previous = savedEnv.get(key);
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
    }
});

const mockHarness = (initialNow = 1_700_000_000_000) => {
    let now = initialNow;
    let settings = JSON.stringify({});
    const notices: Notice[] = [];
    const db = {
        workspace_get_settings: {
            get: async () => ({ settings }),
        },
        workspace_host_burst_trip_update: {
            run: async ({ tripped_until }: { workspace_id: number; tripped_until: string | null }) => {
                const parsed = JSON.parse(settings) as Record<string, unknown>;
                if (tripped_until === null) delete parsed.hostBurstTrippedUntil;
                else parsed.hostBurstTrippedUntil = tripped_until;
                settings = JSON.stringify(parsed);
                return { changes: 1 };
            },
        },
    } as unknown as Db;
    const noticeChannel = {
        push(_workspaceId: number, _sessionId: number, _loopId: number, notice: Notice) {
            notices.push(notice);
        },
    } as unknown as NoticeChannel;
    const breaker = new HostEffectBurstBreaker({
        db,
        notices: noticeChannel,
        now: () => now,
    });
    return {
        breaker,
        notices,
        readSettings: () => JSON.parse(settings) as Record<string, unknown>,
        advanceMs: (deltaMs: number) => { now += deltaMs; },
    };
};

test("{§proposal-disposition} {§operator-config-workspace-settings}: parsePolicy validates burst knobs and leaves -1 disabled", () => {
    assert.deepEqual(HostEffectBurstBreaker.parsePolicy({
        PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "-1",
        PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
        PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "86400",
    }), { max: null, windowMs: 60_000, resetMs: 86_400_000 });

    assert.throws(
        () => HostEffectBurstBreaker.parsePolicy({
            PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "0",
            PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
            PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "86400",
        }),
        ConfigurationError,
    );
    assert.throws(
        () => HostEffectBurstBreaker.parsePolicy({
            PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "3",
            PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "0",
            PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "86400",
        }),
        ConfigurationError,
    );
    assert.throws(
        () => HostEffectBurstBreaker.parsePolicy({
            PLURNK_SERVICE_HOST_EFFECT_BURST_MAX: "3",
            PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC: "60",
            PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC: "0",
        }),
        ConfigurationError,
    );
});

test("{§proposal-disposition}: rolling burst window trips on MAX+1, emits one qualitative notice, and resets on human resolution or 24h expiry", async () => {
    process.env.PLURNK_SERVICE_HOST_EFFECT_BURST_MAX = "2";
    process.env.PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC = "60";
    process.env.PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC = "86400";
    const { breaker, notices, readSettings, advanceMs } = mockHarness();

    // Calls 1 and 2 within 60s are admitted.
    assert.deepEqual(await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 }), {
        tripped: false,
        newlyTripped: false,
    });
    breaker.recordAutoAcceptedExecution(1);
    advanceMs(10_000);
    assert.deepEqual(await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 }), {
        tripped: false,
        newlyTripped: false,
    });
    breaker.recordAutoAcceptedExecution(1);

    // Call 3 within 60s trips the breaker and persists the 24h lockout.
    advanceMs(5_000);
    assert.deepEqual(await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 }), {
        tripped: true,
        newlyTripped: true,
    });
    assert.equal(notices.length, 1);
    assert.equal(notices[0]?.kind, "host_effect_burst_tripped");
    assert.doesNotMatch(notices[0]?.message ?? "", /86400|60|PLURNK_SERVICE_/u);
    assert.equal(typeof readSettings().hostBurstTrippedUntil, "string");

    // Subsequent calls during the 24h lockout stay tripped without duplicate notices, even after 60s window passes.
    advanceMs(120_000);
    assert.deepEqual(await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 }), {
        tripped: true,
        newlyTripped: false,
    });
    assert.equal(notices.length, 1);

    // After 24h without a permanent block, the temporary lockout expires so new calls can try again.
    advanceMs(86_400_000);
    assert.deepEqual(await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 }), {
        tripped: false,
        newlyTripped: false,
    });
    assert.equal(readSettings().hostBurstTrippedUntil, undefined);

    // Trip again, then verify explicit human resolution clears immediately before 24h.
    breaker.recordAutoAcceptedExecution(1);
    breaker.recordAutoAcceptedExecution(1);
    assert.equal((await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 })).tripped, true);
    await breaker.clearWorkspaceTrip(1);
    assert.equal(readSettings().hostBurstTrippedUntil, undefined);
    assert.equal((await breaker.evaluateAutoAccept({ workspaceId: 1, sessionId: 2, loopId: 3 })).tripped, false);
});
