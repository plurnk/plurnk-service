// {§methods-workspace-create} {§tokenomics}: client attachments are ordinary markerless READs
// dispatched before inference. Each lands whole when it fits the remaining budget, or as a 413
// with the prefix that fits. Source content remains readable; no recovery turn is manufactured.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Daemon from "../../src/server/Daemon.ts";
import type { Db } from "../../src/sql/Db.ts";
import { RESULT_EXCEEDS_BUDGET } from "../../src/packet/ContextFit.ts";
import { localPath, readStmt } from "./_dsl.ts";
import { logEntries, packetSection } from "./_packet.ts";
import { TEST_OWNER } from "./_approval.ts";
import { initializeDemoRepository } from "./_git.ts";

export interface AttachmentFixture {
    readonly workspace: string;
    readonly answer: string;
    readonly content: string;
    readonly telemetry: string;
    readonly prompt: string;
    readonly openPaths: string[];
    readonly cleanup: () => Promise<void>;
}

export const seedAttachmentFixture = async (): Promise<AttachmentFixture> => {
    const workspace = await mkdtemp(join(tmpdir(), "plurnk-context-fit-"));
    const answer = "CEDAR-HARBOR-27";
    const telemetry = `Telemetry: ${"sample nominal; ".repeat(150)}\n`;
    const content = `${telemetry}Recovery site: ${answer}.\n`;
    const otherPaths = Array.from({ length: 15 }, (_, index) => `telemetry-${index + 1}.txt`);
    try {
        await writeFile(join(workspace, "incident.txt"), content);
        await Promise.all(otherPaths.map((path) => writeFile(join(workspace, path), telemetry)));
        initializeDemoRepository(workspace, "incident report");
    } catch (error) {
        await rm(workspace, { recursive: true, force: true });
        throw error;
    }
    return {
        workspace,
        answer,
        content,
        telemetry,
        prompt: "Which recovery site is recorded in the attached incident report?",
        openPaths: [...otherPaths, "incident.txt"],
        cleanup: (): Promise<void> => rm(workspace, { recursive: true, force: true }),
    };
};

export const assertContextFitEvidence = async ({ db, daemon, workspaceId, sessionId, turnIds, fixture }: {
    db: Db;
    daemon: Daemon;
    workspaceId: number;
    sessionId: number;
    turnIds: number[];
    fixture: AttachmentFixture;
}): Promise<{ landed: number; receipts: number; modelTurns: number; landedActive: boolean }> => {
    const turns = await Promise.all(turnIds.map(async (id) => {
        const row = await db.test_get_turn.get<{
            id: number; loop_id: number; sequence: number; producer: string;
            kind: string; status: number; packet: string | null;
        }>({ id });
        assert.ok(row, `turn ${id} is durable`);
        return row;
    }));
    assert.ok(turns.every(({ kind }) => kind !== "overflow"), "no recovery turn is manufactured");
    for (const { packet } of turns) {
        if (packet === null) continue;
        assert.doesNotMatch(packetSection(JSON.parse(packet), "budget"), /WARNING|MUST/u, "the gauge carries no mandate ({§tokenomics})");
    }
    const firstModel = turns.find(({ producer, kind, packet }) => producer === "model" && kind === "inference" && packet !== null);
    assert.ok(firstModel?.packet, "the model received a request");
    const visibleLogText = (rawPacket: string): string => {
        const parsed: unknown = JSON.parse(rawPacket);
        return [packetSection(parsed, "log"), packetSection(parsed, "tool-result")].filter(Boolean).join("\n\n");
    };
    assert.equal(visibleLogText(firstModel.packet).includes(fixture.answer), false, "the opening packet does not reveal the answer before recovery");
    assert.ok(turns.some(({ id, producer, packet }) => id !== firstModel.id && producer === "model" && packet !== null
        && visibleLogText(packet).includes(fixture.answer)), "a later model request contains the recovered answer");
    const loop = await db.engine_loop_sequence.get<{ sequence: number }>({ loop_id: firstModel.loop_id });
    assert.ok(loop);

    const rows = await db.test_log_entries_by_loop.all<{
        id: number; turn_id: number; sequence: number; op: string | null; scheme: string | null; origin: string;
        pathname: string | null; rx: string; folded: string; active: number; status_rx: number;
    }>({ loop_id: firstModel.loop_id });
    const attachments = rows.filter((row) => row.op === "read" && row.scheme === null && row.origin === "_plurnk"
        && fixture.openPaths.includes(row.pathname ?? ""));
    assert.deepEqual(attachments.map(({ pathname }) => pathname), fixture.openPaths, "every attachment produced exactly one ordinary READ row, in order");
    const landed = attachments.filter(({ status_rx }) => status_rx === 200);
    const receipts = attachments.filter(({ status_rx }) => status_rx === 413);
    assert.equal(landed.length + receipts.length, attachments.length, "each attachment either landed whole or is a receipt; nothing else");
    const firstPacket = JSON.parse(firstModel.packet);
    const projected = logEntries(firstPacket);
    const firstNotices = packetSection(firstPacket, "notices");
    for (const row of landed) {
        const expected = row.pathname === "incident.txt" ? fixture.content : fixture.telemetry;
        assert.equal((JSON.parse(row.rx) as { content: string }).content, expected, `${row.pathname} landed whole`);
    }
    for (const row of receipts) {
        const rx = JSON.parse(row.rx) as { content: string | null; problem: { type: string; detail: string; lines: number; tokens: number; remaining: number; delivered?: number } };
        const expected = row.pathname === "incident.txt" ? fixture.content : fixture.telemetry;
        const coordinate: string = `log:///${loop.sequence}/${firstModel.sequence}/${row.sequence}/read`;
        const visible: Record<string, unknown> | undefined = projected.find((entry) => entry.logPath === coordinate);
        if (rx.content === null) {
            assert.equal(rx.problem.delivered, undefined, `${row.pathname}: a receipt without a prefix delivered nothing`);
            assert.equal(row.active, 0, `${row.pathname}: a bodiless 413 receipt initializes inactive`);
            assert.equal(visible, undefined, `${row.pathname}: a bodiless 413 receipt stays out of ## Log`);
            assert.ok(firstNotices.includes(`413 read (${row.pathname}):`), `${row.pathname}: bodiless 413 receipt surfaces in ## Notices`);
        } else {
            assert.ok((rx.problem.delivered ?? 0) > 0 && expected.startsWith(rx.content), `${row.pathname}: a receipt's body is the prefix of lines that fit`);
            assert.ok(visible !== undefined, `${row.pathname}: a prefix-bearing 413 receipt remains in ## Log`);
        }
        assert.equal(rx.problem.type, RESULT_EXCEEDS_BUDGET);
        assert.ok(rx.problem.lines > 0 && rx.problem.tokens > rx.problem.remaining, "the receipt names the size and what remained");
        assert.match(rx.problem.detail, /exceeds remaining budget \(\d+ tokens\)/u, "the receipt names the token budget facts ({§tokenomics})");
    }

    const incident = attachments.find(({ pathname }) => pathname === "incident.txt")!;
    assert.ok(incident);
    assert.equal(incident.status_rx, 413, "the incident attachment needed recovery, not just the unrelated telemetry");
    // A person's READ, acting for the session ({§connection-lifecycle}).
    const [recovered] = await daemon.dispatchClientAction({
        workspaceId, actor: TEST_OWNER, contextSessionId: sessionId, statements: [readStmt(localPath("incident.txt"), { marks: [2] })],
    });
    assert.equal(recovered.status, 200, "the source stays readable by range whatever its row's fate ({§tokenomics})");
    assert.match(String(recovered.content), new RegExp(fixture.answer, "u"));
    const firstLanded = landed[0];
    if (firstLanded !== undefined && firstLanded.active === 0) {
        const effects = await db.test_log_curation_effects_by_session.all<{
            operation_log_entry_id: number; target_log_entry_id: number;
            active_before: number; active_after: number;
        }>({ session_id: sessionId });
        const retirement = effects.find((effect) => effect.target_log_entry_id === firstLanded.id
            && effect.active_before === 1 && effect.active_after === 0);
        assert.ok(retirement, "retirement has a durable curation effect, not missing history");
        const operation = rows.find(({ id }) => id === retirement.operation_log_entry_id);
        assert.ok(operation);
        assert.equal(operation.op, "kill");
        assert.equal(operation.status_rx, 200, "a successful KILL accounts for the inactive projection");
    }
    assert.equal(await readFile(join(fixture.workspace, "incident.txt"), "utf8"), fixture.content, "curation never alters the source file");
    return {
        landed: landed.length,
        receipts: receipts.length,
        modelTurns: turns.filter(({ kind }) => kind === "inference").length,
        landedActive: landed.every(({ active }) => active === 1),
    };
};
