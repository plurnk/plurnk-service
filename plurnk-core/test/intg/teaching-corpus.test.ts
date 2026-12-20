// {§teaching-corpus} — required first-party teaching fails at the real
// package-resolution/materialization boundary; manifest-owned depth is the optional case.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MCP_WIRE_TOOL } from "@plurnk/plurnk-contracts";
import { TEACHING_CORPUS } from "@plurnk/plurnk-meta";
import { Mock, chatMessageText } from "@plurnk/plurnk-providers";
import Engine from "../../src/loop/Engine.ts";
import SchemeRegistry from "../../src/schemes/SchemeRegistry.ts";
import { contentWeight } from "../../src/sql/content-weight.ts";
import { liveTextReader, teachingCorpusReader } from "../../src/teaching/teaching-corpus.ts";
import LoopDocs from "../../src/server/loopDocs.ts";
import PlurnkSkill from "../../src/teaching/PlurnkSkill.ts";
import { applyEditTeachingOverride } from "../_live-harness.ts";
import { parseLogRecords } from "../LogRecords.ts";
import { DEFAULT_MIMETYPES } from "./_scheme.ts";
import Paths from "../../src/Paths.ts";
import { insertSession, insertWorkspace, openMigrated } from "./_db.ts";
import { connect, rpcCall, runLoopToTerminal, withDaemon } from "./_rpc.ts";

const corpusRoot = async (): Promise<string> => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-teaching-"));
    await mkdir(join(root, "docs"));
    for (const [name, { source }] of Object.entries(TEACHING_CORPUS.docs)) {
        if (name === "session") continue;
        await writeFile(join(root, source), await readFile(new URL(`../../../plurnk-meta/${source}`, import.meta.url)));
    }
    return root;
};

test("{§teaching-corpus} language and session references are served from their published sources", async () => {
    const skill = await PlurnkSkill.load(resolve("../node_modules"));
    for (const name of ["pattern", "session"] as const) {
        const resource = skill.resource(`${name}.md`);
        const size = await resource.size();
        assert.ok(size !== null && size > 0);
        const bytes = await resource.read(0, size);
        assert.equal(Buffer.from(bytes).toString("utf8"), await readFile(Paths.teachingSource(TEACHING_CORPUS.docs[name].source), "utf8"));
    }
    const docs = await new SchemeRegistry().docs();
    assert.equal(docs.find(({ name }) => name === "pattern")?.scheme, null, "a language reference declares no new runtime scheme");
    assert.equal(docs.find(({ name }) => name === "session")?.scheme, "session");
});

test("{§teaching-corpus} required built-in corpus absence rejects workspace doc materialization with its filesystem cause", async () => {
    const root = await corpusRoot();
    const db = await openMigrated();
    try {
        const schemes = new SchemeRegistry({ readTeaching: teachingCorpusReader(root) });
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const workspaceId = await insertWorkspace(db, `teaching-absent-${crypto.randomUUID()}`);
        await insertSession(db, workspaceId);

        await assert.rejects(
            () => LoopDocs.materialize(engine, db, workspaceId),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /required teaching source 'docs\/session\.md' could not be read/);
                assert.equal((error.cause as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
                return true;
            },
        );
    } finally {
        await db.close();
        await rm(root, { recursive: true, force: true });
    }
});

test("{§teaching-corpus} a failed required corpus read is not reclassified as optional absence", async () => {
    const root = await corpusRoot();
    const db = await openMigrated();
    try {
        await mkdir(join(root, TEACHING_CORPUS.docs.session.source));
        const schemes = new SchemeRegistry({ readTeaching: teachingCorpusReader(root) });
        const engine = new Engine({ db, schemes, mimetypes: DEFAULT_MIMETYPES });
        const workspaceId = await insertWorkspace(db, `teaching-unreadable-${crypto.randomUUID()}`);
        await insertSession(db, workspaceId);

        await assert.rejects(
            () => LoopDocs.materialize(engine, db, workspaceId),
            (error: unknown) => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /required teaching source 'docs\/session\.md' could not be read/);
                assert.ok(error.cause instanceof Error, "the underlying read failure is preserved as cause");
                return true;
            },
        );
    } finally {
        await db.close();
        await rm(root, { recursive: true, force: true });
    }
});

test("{§teaching-corpus} {§packet-inject} transient ENOENT after an initial read serves the last read text while live edits still apply immediately", async () => {
    const root = await corpusRoot();
    const sessionDoc = join(root, TEACHING_CORPUS.docs.session.source);
    const cardPath = join(root, "plurnk.md");
    try {
        await writeFile(sessionDoc, "# session v1\n");
        await writeFile(cardPath, "# card v1\n");
        const readTeaching = teachingCorpusReader(root);
        const readCard = liveTextReader(cardPath);

        assert.equal(await readTeaching(TEACHING_CORPUS.docs.session.source), "# session v1\n");
        assert.equal(await readCard(), "# card v1\n");

        // Live edit on disk takes effect immediately on the next read.
        await writeFile(sessionDoc, "# session v2\n");
        await writeFile(cardPath, "# card v2\n");
        assert.equal(await readTeaching(TEACHING_CORPUS.docs.session.source), "# session v2\n");
        assert.equal(await readCard(), "# card v2\n");

        // Transient ENOENT during a concurrent build:clean serves the last read content.
        await rm(sessionDoc);
        await rm(cardPath);
        assert.equal(await readTeaching(TEACHING_CORPUS.docs.session.source), "# session v2\n");
        assert.equal(await readCard(), "# card v2\n");

        // Subsequent rebuild picks up updated content again; non-ENOENT still rejects.
        await writeFile(sessionDoc, "# session v3\n");
        assert.equal(await readTeaching(TEACHING_CORPUS.docs.session.source), "# session v3\n");
        await rm(sessionDoc);
        await mkdir(sessionDoc);
        await assert.rejects(() => readTeaching(TEACHING_CORPUS.docs.session.source), /could not be read/);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test("{§tokenomics} {§session-initialization-entry} {§teaching-corpus} Turn-0 packet floor, operating card, and universal mcp wire tool stay within chars/2 weight ceilings", async () => {
    const cardText = await readFile(Paths.instructionsSystem, "utf8");
    const cardWeight = contentWeight(cardText);
    assert.ok(cardWeight <= 125, `plurnk.md weight ${cardWeight} exceeded ceiling 125`);

    const wireToolWeight = contentWeight(JSON.stringify(MCP_WIRE_TOOL));
    assert.ok(wireToolWeight <= 200, `MCP_WIRE_TOOL JSON weight ${wireToolWeight} exceeded ceiling 200`);

    const prevFilesItems = process.env.PLURNK_SERVICE_FILES_ITEMS;
    process.env.PLURNK_SERVICE_FILES_ITEMS = "-1";
    const root = await mkdtemp(join(tmpdir(), "plurnk-turn0-floor-"));
    try {
        const provider = new Mock({
            contextWindow: 65_536,
            responses: [{
                assistant: {
                    content: "",
                    reasoning: null,
                    toolCalls: [{ id: "floor_0", name: "mcp", arguments: { server: "plurnk", tool: "done", aside: "complete floor probe", arguments: { text: "ok" } } }],
                },
            }],
        });

        await withDaemon(provider, async (_db, _daemon, addr) => {
            const ws = await connect(addr);
            try {
                await rpcCall(ws, 1, "workspace.create", {
                    name: `floor-${crypto.randomUUID()}`,
                    projectRoot: root,
                });
                await runLoopToTerminal(ws, 2, { prompt: "ping" });
            } finally {
                ws.close();
            }
        });

        const messages = provider.received[0];
        assert.ok(messages !== undefined, "expected first model call to be captured");
        const system = messages.filter((m) => m.role === "system").map((m) => chatMessageText(m)).join("\n");
        const userAndTool = messages.filter((m) => m.role === "user" || m.role === "tool").map((m) => chatMessageText(m)).join("\n\n");
        const assistant = messages.filter((m) => m.role === "assistant").map((m) => chatMessageText(m)).join("\n\n");

        const logSection = /(?:^|\n)## Log\n([\s\S]*?)(?=\n## |$)/u.exec(userAndTool);
        assert.ok(logSection !== null, "expected Turn-0 packet to contain ## Log section");
        const rows = parseLogRecords(logSection[1].trim()).map((row) => ({
            logPath: row.logPath,
            active: row.tokens ?? 0,
        }));
        const rowActive = rows.reduce((sum, row) => sum + row.active, 0);
        const totalTextWeight = contentWeight(system) + contentWeight(userAndTool) + contentWeight(assistant);
        const breakdown = rows.map((row) => `${row.logPath}=${row.active}`).join(", ");

        assert.ok(
            rowActive <= 6_250,
            `Turn-0 active log weight ${rowActive} exceeded ceiling 6250 (${breakdown})`,
        );
        assert.ok(
            totalTextWeight <= 6_600,
            `Turn-0 wire text weight ${totalTextWeight} exceeded ceiling 6600 (${breakdown})`,
        );
    } finally {
        if (prevFilesItems === undefined) delete process.env.PLURNK_SERVICE_FILES_ITEMS;
        else process.env.PLURNK_SERVICE_FILES_ITEMS = prevFilesItems;
        await rm(root, { recursive: true, force: true });
    }
});

test("{§teaching-corpus} {§tools-resource-materialization} applyEditTeachingOverride projects into mcp:///plurnk.md and mcp:///plurnk/edit.json for one daemon while leaving a sibling default daemon byte-identical", async () => {
    const readMcpResources = async (override?: Parameters<typeof applyEditTeachingOverride>[1]) => {
        const provider = new Mock({
            contextWindow: 65_536,
            responses: [{
                assistant: {
                    content: "",
                    reasoning: null,
                    toolCalls: [{ id: "override_0", name: "mcp", arguments: { server: "plurnk", tool: "done", aside: "done", arguments: { text: "ok" } } }],
                },
            }],
        });
        return withDaemon(provider, async (_db, daemon, addr) => {
            if (override !== undefined) applyEditTeachingOverride(daemon, override);
            const ws = await connect(addr);
            try {
                await rpcCall(ws, 1, "workspace.create", { name: `edit-override-${crypto.randomUUID()}` });
                await runLoopToTerminal(ws, 2, { prompt: "ping" });
                const plurnkMd = (await rpcCall(ws, 3, "entry.read", { target: "mcp:///plurnk.md" })).result as {
                    status: number;
                    entry?: { channels?: { body?: { content?: string } } };
                };
                const editJson = (await rpcCall(ws, 4, "entry.read", { target: "mcp:///plurnk/edit.json" })).result as {
                    status: number;
                    entry?: { channels?: { body?: { content?: string } } };
                };
                assert.equal(plurnkMd.status, 200);
                assert.equal(editJson.status, 200);
                return {
                    plurnkMd: plurnkMd.entry?.channels?.body?.content ?? "",
                    editJson: editJson.entry?.channels?.body?.content ?? "",
                };
            } finally {
                ws.close();
            }
        });
    };

    const baselineBefore = await readMcpResources();
    const overridden = await readMcpResources({
        summary: "ARM_SUMMARY_SENTINEL: create or edit text by range or pattern.",
        rangeDescription: "ARM_RANGE_SENTINEL: 1-based line or @hash scope.",
        examples: [{ path: "arm.txt", range: "2", text: "arm-line" }],
        details: "ARM_DETAILS_SENTINEL: gutter lines start at column 1 after >.",
    });
    const baselineAfter = await readMcpResources();

    assert.ok(overridden.plurnkMd.includes("ARM_SUMMARY_SENTINEL: create or edit text by range or pattern."));
    const parsedEditJson = JSON.parse(overridden.editJson) as {
        description?: string;
        properties?: { range?: { description?: string } };
        examples?: unknown[];
    };
    assert.equal(parsedEditJson.description, "ARM_DETAILS_SENTINEL: gutter lines start at column 1 after >.");
    assert.equal(parsedEditJson.properties?.range?.description, "ARM_RANGE_SENTINEL: 1-based line or @hash scope.");
    assert.deepEqual(parsedEditJson.examples, [{ path: "arm.txt", range: "2", text: "arm-line" }]);

    // Default daemon boots before and after in the same process remain byte-identical.
    assert.equal(baselineAfter.plurnkMd, baselineBefore.plurnkMd);
    assert.equal(baselineAfter.editJson, baselineBefore.editJson);
    assert.equal(baselineAfter.plurnkMd.includes("ARM_SUMMARY_SENTINEL"), false);
    assert.equal(baselineAfter.editJson.includes("ARM_RANGE_SENTINEL"), false);
});
