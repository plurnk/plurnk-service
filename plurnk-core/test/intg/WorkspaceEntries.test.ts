import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { describe, type TestContext } from "node:test";
import {
    Problems,
    type ProblemDetails,
    type WorkspaceEntryChangedNotification,
} from "@plurnk/plurnk-contracts";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { Mock } from "@plurnk/plurnk-providers";
import Daemon from "../../src/server/Daemon.ts";
import { OperationFailureError } from "../../src/sql/results.ts";
import { openMigrated } from "./_db.ts";
import { bindListener, serviceUrl } from "./_http.ts";
import { fixtureExecutors, mcpMockTurn } from "./_mock.ts";
import { viableWindow } from "./_provider.ts";
import { waitForDb } from "./_rpc.ts";

const sha256Hex = (bytes: Uint8Array | string): string =>
    createHash("sha256")
        .update(typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes)
        .digest("hex");

const readStreamToBuffer = async (openStream: () => NodeJS.ReadableStream): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of openStream()) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
};

const expectProblem = async (run: () => Promise<unknown>): Promise<ProblemDetails> => {
    try {
        await run();
    } catch (error) {
        const problem =
            Problems.fromError(error) ??
            (error instanceof OperationFailureError ? error.result.problem : undefined);
        assert.ok(problem !== undefined, `Expected ProblemDetails, got ${String(error)}`);
        return problem;
    }
    assert.fail("Expected call to throw ProblemDetails");
};

const withEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    run: () => Promise<void>,
): Promise<void> => {
    const prior = new Map(Object.keys(overrides).map((k) => [k, process.env[k]]));
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await run();
    } finally {
        for (const [key, value] of prior) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const bootDaemon = async (
    t: TestContext,
    provider: Mock | null = null,
): Promise<{ readonly daemon: Daemon }> => {
    const db = await openMigrated();
    const daemon = new Daemon({ db, provider });
    t.after(async () => {
        await daemon.stop();
        await db.close();
    });
    await daemon.start();
    return { daemon };
};

describe("Workspace Extended Storage entries, CAS revisions, downloads, and Watch events", () => {
    test(
        "{§workspace-entries} {§methods} {§storage-quota} writeEntry and deleteEntry enforce SHA-256 revision CAS, binary and base64 wire fidelity, channel-scoped deletion, and 507 storage quota exemption",
        async (t) => {
            const { daemon } = await bootDaemon(t);
            const { workspaceId } = await daemon.createWorkspace({ name: "entries-cas-ws", projectRoot: null });
            const { sessionId } = await daemon.createSession({ workspaceId, name: "main" });

            // 1. UTF-8 createOnly write and SHA-256 revision
            const firstText = "# Design Notes\nLine two.\n";
            const created = await daemon.writeEntry({
                workspaceId,
                actor: "alice",
                target: "workspace:///notes.md",
                content: firstText,
                createOnly: true,
            });
            assert.equal(created.created, true);
            assert.equal(created.changed, true);
            assert.equal(created.channel, "body");
            assert.equal(created.mimetype, "text/markdown");
            assert.equal(created.bytes, Buffer.byteLength(firstText, "utf8"));
            assert.equal(created.revision, sha256Hex(firstText));

            // 2. createOnly: true and expectedRevision: null reject existing channel with 412 entry-revision-conflict
            const conflictCreate = await expectProblem(() =>
                daemon.writeEntry({
                    workspaceId,
                    target: "workspace:///notes.md",
                    content: "overwrite?\n",
                    createOnly: true,
                }),
            );
            assert.equal(conflictCreate.status, 412);
            assert.equal(conflictCreate.type, "https://problems.plurnk.xyz/daemon/entry/entry-revision-conflict");
            assert.equal(conflictCreate.expectedRevision, null);
            assert.equal(conflictCreate.actualRevision, created.revision);

            const conflictNullRev = await expectProblem(() =>
                daemon.writeEntry({
                    workspaceId,
                    target: "workspace:///notes.md",
                    content: "overwrite?\n",
                    expectedRevision: null,
                }),
            );
            assert.equal(conflictNullRev.status, 412);

            const staleHash = "0".repeat(64);
            const conflictStale = await expectProblem(() =>
                daemon.writeEntry({
                    workspaceId,
                    target: "workspace:///notes.md",
                    content: "overwrite?\n",
                    expectedRevision: staleHash,
                }),
            );
            assert.equal(conflictStale.status, 412);
            assert.equal(conflictStale.expectedRevision, staleHash);
            assert.equal(conflictStale.actualRevision, created.revision);

            // 3. Matching expectedRevision (case-insensitive hex) + base64-encoded UTF-8 text write
            const updatedText = "# Design Notes\nUpdated via base64 UTF-8.\n";
            const updated = await daemon.writeEntry({
                workspaceId,
                target: "workspace:///notes.md",
                content: Buffer.from(updatedText, "utf8").toString("base64"),
                encoding: "base64",
                mimetype: "text/markdown",
                expectedRevision: (created.revision ?? "").toUpperCase(),
            });
            assert.equal(updated.created, false);
            assert.equal(updated.revision, sha256Hex(updatedText));

            // 4. Append mode updates revision over concatenated UTF-8 bytes
            const appended = await daemon.writeEntry({
                workspaceId,
                target: "workspace:///notes.md",
                content: "Appended line.\n",
                mode: "append",
                expectedRevision: updated.revision,
            });
            assert.equal(appended.revision, sha256Hex(`${updatedText}Appended line.\n`));

            // 5. Binary PNG write (both Uint8Array bytes and base64) computes SHA-256 over raw binary bytes, not base64 string!
            const rawPng = Buffer.from([
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                0x00, 0xff, 0xfe, 0x80, 0x7f, 0x42, 0x10, 0x99,
            ]);
            const pngWrite = await daemon.writeEntry({
                workspaceId,
                target: "workspace:///icon.png",
                bytes: rawPng,
                mimetype: "image/png",
                createOnly: true,
            });
            assert.equal(pngWrite.created, true);
            assert.equal(pngWrite.mimetype, "image/png");
            assert.equal(pngWrite.bytes, rawPng.byteLength);
            assert.equal(pngWrite.revision, sha256Hex(rawPng));

            const rawPng2 = Buffer.concat([rawPng, Buffer.from([0xde, 0xad, 0xbe, 0xef])]);
            const pngWriteB64 = await daemon.writeEntry({
                workspaceId,
                target: "workspace:///icon.png",
                content: rawPng2.toString("base64"),
                encoding: "base64",
                mimetype: "image/png",
                expectedRevision: pngWrite.revision,
            });
            assert.equal(pngWriteB64.bytes, rawPng2.byteLength);
            assert.equal(pngWriteB64.revision, sha256Hex(rawPng2));

            // 6. Named channel write + channel-scoped deleteEntry + whole-entry cleanup
            const sidecar = await daemon.writeEntry({
                workspaceId,
                target: "workspace:///notes.md",
                channel: "meta",
                content: '{"owner":"alice"}\n',
                mimetype: "application/json",
            });
            assert.equal(sidecar.channel, "meta");

            const badDeleteCas = await expectProblem(() =>
                daemon.deleteEntry({
                    workspaceId,
                    target: "workspace:///notes.md",
                    channel: "meta",
                    expectedRevision: staleHash,
                }),
            );
            assert.equal(badDeleteCas.status, 412);

            const deletedMeta = await daemon.deleteEntry({
                workspaceId,
                target: "workspace:///notes.md",
                channel: "meta",
                expectedRevision: sidecar.revision,
            });
            assert.deepEqual(deletedMeta, {
                deleted: true,
                target: "workspace:///notes.md",
                channel: "meta",
                previousRevision: sidecar.revision,
            });
            // Primary body channel remains intact after #meta deletion.
            const stillThere = await daemon.readEntry({ workspaceId, target: "workspace:///notes.md" });
            assert.equal(stillThere.status, 200);
            assert.equal(stillThere.entry?.channels.body?.content, `${updatedText}Appended line.\n`);

            // 7. session:// entries require sessionId on deleteEntry; non-deletable schemes are rejected.
            const sessWritten = await daemon.writeEntry({
                workspaceId,
                sessionId,
                target: "session://main/scratch.txt",
                content: "ephemeral\n",
            });
            const missingSessionOnDelete = await expectProblem(() =>
                daemon.deleteEntry({
                    workspaceId,
                    target: "session://main/scratch.txt",
                }),
            );
            assert.equal(missingSessionOnDelete.status, 400);

            const deletedSessionEntry = await daemon.deleteEntry({
                workspaceId,
                sessionId,
                target: "session://main/scratch.txt",
                expectedRevision: sessWritten.revision,
            });
            assert.equal(deletedSessionEntry.deleted, true);
            assert.equal(deletedSessionEntry.previousRevision, sessWritten.revision);

            const badSchemeDelete = await expectProblem(() =>
                daemon.deleteEntry({
                    workspaceId,
                    target: "skill://plurnk/SKILL.md",
                }),
            );
            assert.equal(badSchemeDelete.status, 400);

            // 8. Storage quota (507): growing writeEntry fails 507, shrinking replacement succeeds, and deleteEntry is 507-exempt!
            const bigPayload = "X".repeat(4096);
            const bigWritten = await daemon.writeEntry({
                workspaceId,
                target: "workspace:///quota-blob.txt",
                content: bigPayload,
            });
            await withEnv({ PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES: "1" }, async () => {
                await daemon.storageStatus({ workspaceId, refresh: true });
                const blockedGrow = await expectProblem(() =>
                    daemon.writeEntry({
                        workspaceId,
                        target: "workspace:///over-quota.txt",
                        content: "blocked by 1-byte workspace quota\n",
                    }),
                );
                assert.equal(blockedGrow.status, 507);

                // Shrinking replacement is admitted even when over quota.
                const shrunk = await daemon.writeEntry({
                    workspaceId,
                    target: "workspace:///quota-blob.txt",
                    content: "tiny\n",
                    expectedRevision: bigWritten.revision,
                });
                assert.equal(shrunk.bytes, 5);

                // deleteEntry is exempt from 507 quota so over-quota workspaces can reclaim space!
                const deletedOverQuota = await daemon.deleteEntry({
                    workspaceId,
                    target: "workspace:///quota-blob.txt",
                    expectedRevision: shrunk.revision,
                });
                assert.equal(deletedOverQuota.deleted, true);
                assert.equal(deletedOverQuota.previousRevision, shrunk.revision);
            });

            // Repeat delete on absent entry returns 404 entry-not-found.
            const notFound = await expectProblem(() =>
                daemon.deleteEntry({
                    workspaceId,
                    target: "workspace:///quota-blob.txt",
                }),
            );
            assert.equal(notFound.status, 404);
        },
    );

    test(
        "{§workspace-entries} {§methods} openWorkspaceEntryDownload streams raw binary skill assets, outbound message attachments, and sessionless workspace entries with exact SHA-256 revisions",
        async (t) => {
            const projectRoot = await mkdtemp(join(tmpdir(), "plurnk-entry-download-"));
            t.after(async () => {
                await rm(projectRoot, { recursive: true, force: true });
            });
            const skillDir = join(projectRoot, ".agents", "skills", "brand-kit", "assets");
            await mkdir(skillDir, { recursive: true });
            await writeFile(
                join(projectRoot, ".agents", "skills", "brand-kit", "SKILL.md"),
                ["---", "name: brand-kit", "description: Bundled brand assets.", "---", "Use assets/logo.png.", ""].join("\n"),
            );
            // Non-UTF8 binary PNG bytes that would corrupt under UTF-8 decoding!
            const rawSkillPng = Buffer.from([
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0xc3, 0x28,
            ]);
            await writeFile(join(skillDir, "logo.png"), rawSkillPng);

            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    mcpMockTurn(
                        'await plurnk.done({ text: "Here is your rendered chart.", attachments: ["workspace:///chart.png"] });',
                    ),
                ],
            });
            const { daemon } = await bootDaemon(t, provider);
            const { workspaceId } = await daemon.createWorkspace({ name: "download-ws", projectRoot });
            await daemon.activateWorkspace({ workspaceId });

            // 1. Sessionless binary skill asset download streams exact raw bytes and SHA-256 revision!
            const skillDl = await daemon.openWorkspaceEntryDownload({
                workspaceId,
                target: "skill://brand-kit/assets/logo.png",
            });
            assert.equal(skillDl.target, "skill://brand-kit/assets/logo.png");
            assert.equal(skillDl.mimetype, "image/png");
            assert.equal(skillDl.binary, true);
            assert.equal(skillDl.sizeBytes, rawSkillPng.byteLength);
            assert.equal(skillDl.revision, sha256Hex(rawSkillPng));
            assert.deepEqual(await readStreamToBuffer(skillDl.openStream), rawSkillPng);

            // 2. Sessionless workspace:/// binary download + outbound message attachment download
            const chartPng = Buffer.from([
                0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
                0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00,
            ]);
            await daemon.writeEntry({
                workspaceId,
                target: "workspace:///chart.png",
                bytes: chartPng,
                mimetype: "image/png",
            });

            const wsChartDl = await daemon.openWorkspaceEntryDownload({
                workspaceId,
                target: "workspace:///chart.png",
            });
            assert.equal(wsChartDl.binary, true);
            assert.equal(wsChartDl.mimetype, "image/png");
            assert.equal(wsChartDl.revision, sha256Hex(chartPng));
            assert.deepEqual(await readStreamToBuffer(wsChartDl.openStream), chartPng);

            // Run model turn attaching workspace:///chart.png, then delete workspace:///chart.png to prove plurnk:///messages/* reads retained bytes!
            const { sessionId } = await daemon.createSession({ workspaceId, name: "main" });
            const { loopId } = await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Generate chart.",
                source: "acp://operator/sessions/main/messages/m1",
            });
            await waitForDb(
                async () => (await daemon.listSessionLoops({ workspaceId, sessionId })).find((l) => l.id === loopId),
                (loop) => loop?.status === 200,
                { timeoutMs: 10_000 },
            );
            await daemon.deleteEntry({ workspaceId, target: "workspace:///chart.png" });

            const logRows = await daemon.readLog({ workspaceId, sessionId, loopId });
            const doneRow = logRows.find((r) => r.op === "done");
            assert.ok(doneRow !== undefined);
            const attachmentUri = `plurnk:///messages/main/${loopId}/${doneRow.id}/0/chart.png`;
            const attDl = await daemon.openWorkspaceEntryDownload({
                workspaceId,
                target: attachmentUri,
            });
            assert.equal(attDl.mimetype, "image/png");
            assert.equal(attDl.binary, true);
            assert.equal(attDl.sizeBytes, chartPng.byteLength);
            assert.equal(attDl.revision, sha256Hex(chartPng));
            assert.deepEqual(await readStreamToBuffer(attDl.openStream), chartPng);

            // 3. session:// and log:/// require sessionId on openWorkspaceEntryDownload
            await daemon.writeEntry({
                workspaceId,
                sessionId,
                target: "session://main/local.txt",
                content: "session local\n",
            });
            const missingSessionProblem = await expectProblem(() =>
                daemon.openWorkspaceEntryDownload({
                    workspaceId,
                    target: "session://main/local.txt",
                }),
            );
            assert.equal(missingSessionProblem.status, 400);

            const withSessionDl = await daemon.openWorkspaceEntryDownload({
                workspaceId,
                sessionId,
                target: "session://main/local.txt",
            });
            assert.equal((await readStreamToBuffer(withSessionDl.openStream)).toString("utf8"), "session local\n");
        },
    );

    test(
        "{§workspace-entries} {§notifications} xyz.plurnk.workspace.entry-changed emits once per committed workspace:/// create, write, move, and delete across client and model sources",
        async (t) => {
            const provider = new Mock({
                contextWindow: viableWindow() * 4,
                responses: [
                    mcpMockTurn('await plurnk.edit({ path: "workspace:///model-doc.md", text: "v1\\n" });'),
                    mcpMockTurn('await plurnk.edit({ path: "workspace:///model-doc.md", range: "1,1", text: "v2" });'),
                    mcpMockTurn('await plurnk.move({ from: "workspace:///model-doc.md", to: "workspace:///model-moved.md" });'),
                    mcpMockTurn(
                        [
                            'await plurnk.kill({ path: "workspace:///model-moved.md" });',
                            'await plurnk.done({ text: "Model entry lifecycle complete." });',
                        ].join("\n"),
                    ),
                ],
            });
            const { daemon } = await bootDaemon(t, provider);
            const { workspaceId } = await daemon.createWorkspace({ name: "entry-events-ws", projectRoot: null });
            const events: WorkspaceEntryChangedNotification[] = [];
            const off = daemon.subscribeToEvents(
                (_ws, event, payload) => {
                    if (event === "xyz.plurnk.workspace.entry-changed") {
                        events.push(payload as WorkspaceEntryChangedNotification);
                    }
                },
                { workspaceId, events: ["xyz.plurnk.workspace.entry-changed"] },
            );
            t.after(off);

            // Client writeEntry (create + write), client dispatchClientAction (move), client deleteEntry (delete)
            const c1 = await daemon.writeEntry({
                workspaceId,
                actor: "alice",
                target: "workspace:///client-doc.md",
                content: "hello\n",
                createOnly: true,
            });
            const c2 = await daemon.writeEntry({
                workspaceId,
                actor: "alice",
                target: "workspace:///client-doc.md",
                content: "hello world\n",
                expectedRevision: c1.revision,
            });
            const moveParsed = PlurnkParser.parseStatements(
                'plurnk.move({ from: "workspace:///client-doc.md", to: "workspace:///client-renamed.md" })',
                { executors: fixtureExecutors("") },
            );
            const moveItem = moveParsed.items[0];
            assert.equal(moveItem?.kind, "statement");
            await daemon.dispatchClientAction({
                workspaceId,
                actor: "alice",
                statements: [moveItem.statement],
            });
            await daemon.deleteEntry({
                workspaceId,
                actor: "alice",
                target: "workspace:///client-renamed.md",
            });

            // Model turn (create -> write -> move -> delete)
            const { sessionId } = await daemon.createSession({ workspaceId, name: "main" });
            const { loopId } = await daemon.runLoop({
                workspaceId,
                sessionId,
                prompt: "Mutate workspace entries.",
                source: "acp://operator/sessions/main/messages/m-events",
            });
            await waitForDb(
                async () => (await daemon.listSessionLoops({ workspaceId, sessionId })).find((l) => l.id === loopId),
                (loop) => loop?.status === 200,
                { timeoutMs: 10_000 },
            );

            assert.deepEqual(
                events.map((e) => ({
                    target: e.target,
                    source: e.source,
                    event: e.event,
                    revision: e.revision,
                    actor: e.actor ?? null,
                })),
                [
                    {
                        target: "workspace:///client-doc.md",
                        source: "client",
                        event: "create",
                        revision: c1.revision,
                        actor: "alice",
                    },
                    {
                        target: "workspace:///client-doc.md",
                        source: "client",
                        event: "write",
                        revision: c2.revision,
                        actor: "alice",
                    },
                    {
                        target: "workspace:///client-renamed.md",
                        source: "client",
                        event: "move",
                        revision: c2.revision,
                        actor: "alice",
                    },
                    {
                        target: "workspace:///client-doc.md",
                        source: "client",
                        event: "delete",
                        revision: null,
                        actor: "alice",
                    },
                    {
                        target: "workspace:///client-renamed.md",
                        source: "client",
                        event: "delete",
                        revision: null,
                        actor: "alice",
                    },
                    {
                        target: "workspace:///model-doc.md",
                        source: "model",
                        event: "create",
                        revision: sha256Hex("v1\n"),
                        actor: null,
                    },
                    {
                        target: "workspace:///model-doc.md",
                        source: "model",
                        event: "write",
                        revision: sha256Hex("v2\n"),
                        actor: null,
                    },
                    {
                        target: "workspace:///model-moved.md",
                        source: "model",
                        event: "move",
                        revision: sha256Hex("v2\n"),
                        actor: null,
                    },
                    {
                        target: "workspace:///model-doc.md",
                        source: "model",
                        event: "delete",
                        revision: null,
                        actor: null,
                    },
                    {
                        target: "workspace:///model-moved.md",
                        source: "model",
                        event: "delete",
                        revision: null,
                        actor: null,
                    },
                ],
            );
        },
    );

    test(
        "{§workspace-entries} {§workspace-files} {§acp-workspace-entries} real-daemon HTTP /entries and /files downloads resolve skill:// and workspace:/// .svg and non-handler media extensions via mimetypeForExtension with active-content sandbox headers while keeping VM text channels on text/markdown",
        async (t) => {
            const sandbox = await mkdtemp(join(tmpdir(), "plurnk-svg-http-intg-"));
            t.after(async () => {
                await rm(sandbox, { recursive: true, force: true });
            });
            const projectRoot = join(sandbox, "science-ws");
            const skillDir = join(projectRoot, ".agents", "skills", "science-curriculum");
            await mkdir(join(skillDir, "figures"), { recursive: true });
            await mkdir(join(skillDir, "media"), { recursive: true });
            await mkdir(join(projectRoot, "figures"), { recursive: true });
            await mkdir(join(projectRoot, "media"), { recursive: true });

            await writeFile(
                join(skillDir, "SKILL.md"),
                [
                    "---",
                    "name: science-curriculum",
                    "description: Bundled SVG figures and media clips.",
                    "---",
                    "Embed figures/leaf.svg and media/clip.mp4.",
                    "",
                ].join("\n"),
                "utf8",
            );
            const svgMarkup = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>\n';
            const mp4Bytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0xff, 0xfe]);
            const avifBytes = Buffer.from([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x80, 0x99]);
            const corruptSvgBytes = Buffer.from("<svg>\0binary-smuggled</svg>", "latin1");

            await writeFile(join(skillDir, "figures", "leaf.svg"), svgMarkup, "utf8");
            await writeFile(join(skillDir, "figures", "corrupt.svg"), corruptSvgBytes);
            await writeFile(join(skillDir, "media", "clip.mp4"), mp4Bytes);
            await writeFile(join(skillDir, "media", "hero.avif"), avifBytes);

            await withEnv({ PLURNK_SERVICE_PROJECT_ROOT_BASE: sandbox }, async () => {
                const db = await openMigrated();
                const http = await bindListener();
                const provider = new Mock({
                    contextWindow: viableWindow() * 4,
                    responses: [
                        mcpMockTurn(`await plurnk.edit({ path: "workspace:///figures/generated.svg", text: ${JSON.stringify(svgMarkup)} });`),
                        mcpMockTurn('await plurnk.done({ text: "Wrote workspace SVG." });'),
                    ],
                });
                const daemon = new Daemon({ db, provider, http });
                t.after(async () => {
                    await daemon.stop();
                    await http.close();
                    await db.close();
                });
                await daemon.start();
                http.admit();
                const baseUrl = serviceUrl(http);

                const { workspaceId } = await daemon.createWorkspace({ name: "science", projectRoot });
                await daemon.activateWorkspace({ workspaceId });
                await daemon.writeWorkspaceFile({
                    workspaceId,
                    path: "figures/diagram.svg",
                    content: svgMarkup,
                    createOnly: true,
                });
                await daemon.uploadWorkspaceFile({
                    workspaceId,
                    path: "media/clip.mp4",
                    stream: Readable.from([mp4Bytes]),
                    createOnly: true,
                });

                // 1. Model writes workspace:///figures/generated.svg without explicit MIME (VM stores text/markdown).
                const { sessionId } = await daemon.createSession({ workspaceId, name: "main" });
                const { loopId } = await daemon.runLoop({
                    workspaceId,
                    sessionId,
                    prompt: "Create SVG diagram.",
                    source: "acp://operator/sessions/main/messages/m1",
                });
                await waitForDb(
                    async () => (await daemon.listSessionLoops({ workspaceId, sessionId })).find((l) => l.id === loopId),
                    (loop) => loop?.status === 200,
                    { timeoutMs: 10_000 },
                );

                const vmEntry = await daemon.readEntry({
                    workspaceId,
                    target: "workspace:///figures/generated.svg",
                });
                assert.equal(
                    vmEntry.entry?.channels.body?.mimetype,
                    "text/markdown",
                    "VM channel storage keeps TEXT_PRIMITIVE_MIMETYPE untouched for line-anchored read/edit",
                );

                // 2. Real HTTP GET /acp/:workspaceId/entries?target=skill://science-curriculum/figures/leaf.svg
                const skillSvgUrl = `${baseUrl}/acp/${workspaceId}/entries?target=${encodeURIComponent("skill://science-curriculum/figures/leaf.svg")}`;
                const skillSvgRes = await fetch(skillSvgUrl);
                assert.equal(skillSvgRes.status, 200);
                assert.equal(skillSvgRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
                assert.equal(skillSvgRes.headers.get("content-security-policy"), "sandbox");
                assert.match(skillSvgRes.headers.get("content-disposition") ?? "", /^attachment; filename="leaf\.svg"/u);
                assert.equal(skillSvgRes.headers.get("x-content-type-options"), "nosniff");
                assert.equal(skillSvgRes.headers.get("etag"), `"${sha256Hex(svgMarkup)}"`);
                assert.equal(await skillSvgRes.text(), svgMarkup);

                const skillSvg304 = await fetch(skillSvgUrl, {
                    headers: { "if-none-match": `"${sha256Hex(svgMarkup)}"` },
                });
                assert.equal(skillSvg304.status, 304);
                assert.equal(skillSvg304.headers.get("content-security-policy"), "sandbox");

                // 3. Real HTTP GET /acp/:workspaceId/entries for binary non-handler skill media (.mp4, .avif) and NUL-guarded .svg
                const skillMp4Res = await fetch(
                    `${baseUrl}/acp/${workspaceId}/entries?target=${encodeURIComponent("skill://science-curriculum/media/clip.mp4")}`,
                );
                assert.equal(skillMp4Res.status, 200);
                assert.equal(skillMp4Res.headers.get("content-type"), "video/mp4");
                assert.equal(skillMp4Res.headers.get("content-disposition"), null);
                assert.deepEqual(Buffer.from(await skillMp4Res.arrayBuffer()), mp4Bytes);

                const skillAvifRes = await fetch(
                    `${baseUrl}/acp/${workspaceId}/entries?target=${encodeURIComponent("skill://science-curriculum/media/hero.avif")}`,
                );
                assert.equal(skillAvifRes.status, 200);
                assert.equal(skillAvifRes.headers.get("content-type"), "image/avif");
                assert.deepEqual(Buffer.from(await skillAvifRes.arrayBuffer()), avifBytes);

                const corruptSvgRes = await fetch(
                    `${baseUrl}/acp/${workspaceId}/entries?target=${encodeURIComponent("skill://science-curriculum/figures/corrupt.svg")}`,
                );
                assert.equal(corruptSvgRes.status, 200);
                assert.equal(corruptSvgRes.headers.get("content-type"), "application/octet-stream");
                assert.deepEqual(Buffer.from(await corruptSvgRes.arrayBuffer()), corruptSvgBytes);

                // 4. Real HTTP GET /acp/:workspaceId/entries?target=workspace:///figures/generated.svg
                const wsSvgRes = await fetch(
                    `${baseUrl}/acp/${workspaceId}/entries?target=${encodeURIComponent("workspace:///figures/generated.svg")}`,
                );
                assert.equal(wsSvgRes.status, 200);
                assert.equal(wsSvgRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
                assert.equal(wsSvgRes.headers.get("content-security-policy"), "sandbox");
                assert.match(wsSvgRes.headers.get("content-disposition") ?? "", /^attachment; filename="generated\.svg"/u);
                assert.equal(await wsSvgRes.text(), svgMarkup);

                // 5. Real HTTP GET /acp/:workspaceId/files?path=figures/diagram.svg & media/clip.mp4 vs collaborative readWorkspaceFile
                const fileSvgRes = await fetch(`${baseUrl}/acp/${workspaceId}/files?path=${encodeURIComponent("figures/diagram.svg")}`);
                assert.equal(fileSvgRes.status, 200);
                assert.equal(fileSvgRes.headers.get("content-type"), "image/svg+xml; charset=utf-8");
                assert.equal(fileSvgRes.headers.get("content-security-policy"), "sandbox");
                assert.match(fileSvgRes.headers.get("content-disposition") ?? "", /^attachment; filename="diagram\.svg"/u);
                assert.equal(await fileSvgRes.text(), svgMarkup);

                const fileMp4Res = await fetch(`${baseUrl}/acp/${workspaceId}/files?path=${encodeURIComponent("media/clip.mp4")}`);
                assert.equal(fileMp4Res.status, 200);
                assert.equal(fileMp4Res.headers.get("content-type"), "video/mp4");
                assert.deepEqual(Buffer.from(await fileMp4Res.arrayBuffer()), mp4Bytes);

                const editorRead = await daemon.readWorkspaceFile({ workspaceId, path: "figures/diagram.svg" });
                assert.equal(editorRead.mimetype, "text/markdown", "collaborative editor read remains editable text/markdown");
                assert.equal(editorRead.content, svgMarkup);
            });
        },
    );
});
