import test from "node:test";
import assert from "node:assert/strict";
import type { ServiceStorageStatus } from "@plurnk/plurnk-contracts";
import StorageReadout from "./StorageReadout.ts";

const makeStatus = (overrides: Partial<ServiceStorageStatus> = {}): ServiceStorageStatus => ({
    state: "normal",
    scope: "auto",
    quotaBytes: 100 * 1024 * 1024,
    pressureThreshold: 0.8,
    headroomBytes: 8 * 1024 * 1024,
    usedBytes: 40 * 1024 * 1024,
    percent: 40,
    reclaimableBytes: 0,
    breakdown: {
        filesBytes: 25 * 1024 * 1024,
        extendedBytes: 6 * 1024 * 1024,
        sessionsBytes: 5 * 1024 * 1024,
        otherBytes: 4 * 1024 * 1024,
    },
    workspaces: [
        {
            id: 1,
            name: "alpha",
            projectRoot: "/srv/plurnk/alpha",
            projectLabel: "/srv/plurnk/alpha",
            archived: false,
            filesInScope: true,
            filesBytes: 15 * 1024 * 1024,
            extendedBytes: 4 * 1024 * 1024,
            sessionsBytes: 3 * 1024 * 1024,
            otherBytes: 1 * 1024 * 1024,
            totalBytes: 23 * 1024 * 1024,
            quotaBytes: null,
            percent: null,
            state: "unlimited",
            updatedAt: "2026-12-01T00:00:00.000Z",
        },
        {
            id: 2,
            name: "rockford",
            projectRoot: "/srv/plurnk/rockford",
            projectLabel: "/srv/plurnk/rockford",
            archived: true,
            filesInScope: true,
            filesBytes: 10 * 1024 * 1024,
            extendedBytes: 2 * 1024 * 1024,
            sessionsBytes: 2 * 1024 * 1024,
            otherBytes: 2 * 1024 * 1024,
            totalBytes: 16 * 1024 * 1024,
            quotaBytes: null,
            percent: null,
            state: "unlimited",
            updatedAt: "2026-11-15T00:00:00.000Z",
        },
    ],
    largest: [
        {
            kind: "workspace",
            workspaceId: 2,
            workspace: "rockford",
            archived: true,
            bytes: 16 * 1024 * 1024,
            updatedAt: "2026-11-15T00:00:00.000Z",
        },
        {
            kind: "file",
            workspaceId: 2,
            workspace: "rockford",
            path: "secret/client-bylaws.pdf",
            bytes: 9 * 1024 * 1024,
            modifiedAt: "2026-11-15T00:00:00.000Z",
        },
        {
            kind: "entry",
            workspaceId: 2,
            workspace: "rockford",
            path: "workspace:///foreign-draft.md",
            bytes: 3 * 1024 * 1024,
            updatedAt: "2026-11-15T00:00:00.000Z",
        },
        {
            kind: "file",
            workspaceId: 1,
            workspace: "alpha",
            path: "exports/archive.zip",
            bytes: 12 * 1024 * 1024,
            modifiedAt: "2026-12-01T00:00:00.000Z",
        },
        {
            kind: "entry",
            workspaceId: 1,
            workspace: "alpha",
            path: "workspace:///scratch-dump.md",
            bytes: 4 * 1024 * 1024,
            updatedAt: "2026-12-01T00:00:00.000Z",
        },
        {
            kind: "session",
            workspaceId: 1,
            workspace: "alpha",
            session: "old-audit",
            archived: false,
            bytes: 5 * 1024 * 1024,
            updatedAt: "2026-11-20T00:00:00.000Z",
        },
    ],
    workspace: {
        id: 1,
        name: "alpha",
        projectRoot: "/srv/plurnk/alpha",
        projectLabel: "/srv/plurnk/alpha",
        archived: false,
        filesInScope: true,
        filesBytes: 15 * 1024 * 1024,
        extendedBytes: 4 * 1024 * 1024,
        sessionsBytes: 3 * 1024 * 1024,
        otherBytes: 1 * 1024 * 1024,
        totalBytes: 23 * 1024 * 1024,
        quotaBytes: null,
        percent: null,
        state: "unlimited",
        updatedAt: "2026-12-01T00:00:00.000Z",
        sessions: [],
        topPaths: [],
        topEntries: [],
    },
    measuredAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
});

test("{§storage-quota} StorageReadout omits the packet section when unlimited or below pressure threshold", () => {
    assert.equal(StorageReadout.render(null, 1), "");
    assert.equal(StorageReadout.render(makeStatus({ state: "unlimited", quotaBytes: null, percent: null }), 1), "");
    assert.equal(StorageReadout.render(makeStatus({ state: "normal", percent: 79 }), 1), "");
});

test("{§storage-quota} StorageReadout emits compact domain-bucket JSON on daemon pressure and exceeded without leaking internals or foreign paths", () => {
    const pressureText = StorageReadout.render(
        makeStatus({
            state: "pressure",
            usedBytes: 85 * 1024 * 1024,
            percent: 85,
            reclaimableBytes: 2 * 1024 * 1024,
        }),
        1,
    );
    assert.notEqual(pressureText, "");
    const pressure = JSON.parse(pressureText) as Record<string, unknown>;
    assert.equal(pressure.state, "pressure");
    assert.equal(pressure.percent, 85);
    assert.equal("reclaimableBytes" in pressure, false, "omits internal reclaimableBytes from model packet gauge");
    assert.deepEqual(pressure.breakdown, {
        files: 25 * 1024 * 1024,
        extended: 6 * 1024 * 1024,
        sessions: 5 * 1024 * 1024,
        other: 4 * 1024 * 1024,
    });
    const largest = pressure.largest as Array<Record<string, unknown>>;
    assert.equal(largest.length, 4, "foreign file & Extended Storage paths are filtered out while foreign workspace summary and active entry stay");
    assert.equal(pressureText.includes("client-bylaws.pdf"), false, "never leaks another workspace's internal filename");
    assert.equal(pressureText.includes("foreign-draft.md"), false, "never leaks another workspace's Extended Storage entry");
    assert.equal(largest[0]?.kind, "workspace");
    assert.equal(largest[0]?.workspace, "rockford");
    assert.equal(largest[1]?.kind, "file");
    assert.equal(largest[1]?.path, "exports/archive.zip");
    assert.equal(largest[2]?.kind, "entry");
    assert.equal(largest[2]?.path, "workspace:///scratch-dump.md");
    assert.equal(largest[3]?.kind, "session");
    assert.equal(largest[3]?.session, "old-audit");

    const exceededText = StorageReadout.render(
        makeStatus({
            state: "exceeded",
            usedBytes: 102 * 1024 * 1024,
            percent: 102,
        }),
        1,
    );
    const exceeded = JSON.parse(exceededText) as Record<string, unknown>;
    assert.equal(exceeded.state, "exceeded");
    assert.equal(exceeded.percent, 102);
});

test("{§storage-quota} StorageReadout emits workspace-scoped JSON when only the active workspace quota is pressured or exceeded", () => {
    const text = StorageReadout.render(
        makeStatus({
            state: "unlimited",
            quotaBytes: null,
            percent: null,
            reclaimableBytes: 1 * 1024 * 1024,
            workspace: {
                id: 1,
                name: "alpha",
                projectRoot: "/srv/plurnk/alpha",
                projectLabel: "/srv/plurnk/alpha",
                archived: false,
                filesInScope: true,
                filesBytes: 15 * 1024 * 1024,
                extendedBytes: 4 * 1024 * 1024,
                sessionsBytes: 3 * 1024 * 1024,
                otherBytes: 1 * 1024 * 1024,
                totalBytes: 23 * 1024 * 1024,
                quotaBytes: 20 * 1024 * 1024,
                percent: 115,
                state: "exceeded",
                updatedAt: "2026-12-01T00:00:00.000Z",
                sessions: [],
                topPaths: [],
                topEntries: [],
            },
        }),
        1,
    );
    assert.notEqual(text, "");
    const parsed = JSON.parse(text) as {
        state: string;
        scope: string;
        workspace: string;
        percent: number;
        breakdown: Record<string, number>;
        largest: Array<{ workspace: string }>;
    };
    assert.equal(parsed.state, "exceeded");
    assert.equal(parsed.scope, "workspace");
    assert.equal(parsed.workspace, "alpha");
    assert.equal(parsed.percent, 115);
    assert.equal("reclaimableBytes" in parsed, false);
    assert.deepEqual(parsed.breakdown, {
        files: 15 * 1024 * 1024,
        extended: 4 * 1024 * 1024,
        sessions: 3 * 1024 * 1024,
        other: 1 * 1024 * 1024,
    });
    assert.ok(parsed.largest.every((item) => item.workspace === "alpha"));
});
