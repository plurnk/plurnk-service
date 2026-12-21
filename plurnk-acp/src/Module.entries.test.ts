import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
import {
    Validator,
    isRecord,
    type AcpDiscovery,
    type LogEntryWire,
} from "@plurnk/plurnk-contracts";
import { projectResponseAttachments } from "./log-entry-projection.ts";
import SessionTranslator from "./SessionTranslator.ts";
import { WsConstructor, createAcpClient, createHarness, makeLogEntry } from "../test/harness.ts";

const makeReplyLogEntry = (
    op: "send" | "done" | "fail",
    rxObj: Record<string, unknown>,
): LogEntryWire =>
    makeLogEntry({
        id: 42,
        sessionId: 7,
        sessionName: "main",
        loopId: 3,
        loopSeq: 1,
        turnId: 5,
        turnSeq: 1,
        sequence: 2,
        origin: "model",
        source: null,
        op,
        scheme: null,
        state: "resolved",
        statusRx: 200,
        tx: { op, body: { raw: `Reply via ${op}` } },
        rx: { status: 200, repliedTo: ["message://main/operator_1"], ...rxObj },
        attrs: { kind: "response" },
    });

describe("{§acp-workspace-entries} {§acp-plurnk-metadata} plurnk-acp entry actions and reply attachment projection", () => {
    test(
        "{§acp-action-binding} {§acp-workspace-entries}: discover advertises entry.delete and extended binary/CAS entry.write schema",
        async () => {
            const h = await createHarness();
            try {
                const stream = createWebSocketStream(h.wsUrl, { WebSocket: WsConstructor });
                await createAcpClient().connectWith(stream, async (ctx) => {
                    const discovered = Validator.assertAcpDiscovery(
                        await ctx.request<AcpDiscovery>("_plurnk/action", { kind: "discover", params: {} }),
                    );
                    const writeAction = discovered.actions["entry.write"];
                    const deleteAction = discovered.actions["entry.delete"];
                    assert.ok(writeAction !== undefined, "entry.write is advertised in discover");
                    assert.ok(deleteAction !== undefined, "entry.delete is advertised in discover");
                    const writeProps = (writeAction.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
                    assert.ok("mimetype" in writeProps);
                    assert.ok("encoding" in writeProps);
                    assert.ok("expectedRevision" in writeProps);
                    assert.ok("createOnly" in writeProps);
                    const deleteProps = (deleteAction.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
                    assert.ok("target" in deleteProps);
                    assert.ok("channel" in deleteProps);
                    assert.ok("expectedRevision" in deleteProps);
                });
            } finally {
                await h.close();
            }
        },
    );

    test(
        "{§acp-plurnk-metadata} {§acp-workspace-entries}: projectResponseAttachments and SessionTranslator project _meta.plurnk.attachments and ACP v2 resource_link, image, and audio blocks across send, done, and fail",
        () => {
            const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
            const wavB64 = Buffer.from("RIFF", "utf8").toString("base64");

            for (const op of ["send", "done", "fail"] as const) {
                const entry = makeReplyLogEntry(op, {
                    attachments: [
                        {
                            name: "report.md",
                            mediaType: "text/markdown",
                            contentHash: "a".repeat(64),
                            target: "workspace:///report.md",
                        },
                        {
                            uri: "workspace:///inline.png",
                            name: "inline.png",
                            mimeType: "image/png",
                            blob: pngB64,
                        },
                        {
                            uri: "workspace:///clip.wav",
                            name: "clip.wav",
                            mimeType: "audio/wav",
                            blob: wavB64,
                        },
                    ],
                });

                const projected = projectResponseAttachments({
                    entry,
                    parsedRx: entry.rx,
                    attrs: isRecord(entry.attrs) ? entry.attrs : {},
                    workspaceId: 9,
                    sessionName: "main",
                    origin: "https://aoe.example.test",
                });
                assert.equal(projected.attachments.length, 3);
                assert.equal(projected.attachments[0]?.uri, "plurnk:///messages/main/3/42/0/report.md");
                assert.equal(
                    projected.attachments[0]?.url,
                    `https://aoe.example.test/acp/9/entries?target=${encodeURIComponent("plurnk:///messages/main/3/42/0/report.md")}`,
                );
                assert.equal(projected.attachments[0]?.name, "report.md");
                assert.equal(projected.attachments[0]?.mimeType, "text/markdown");

                assert.deepEqual(projected.contentBlocks, [
                    {
                        type: "resource_link",
                        uri: `https://aoe.example.test/acp/9/entries?target=${encodeURIComponent("plurnk:///messages/main/3/42/0/report.md")}`,
                        name: "report.md",
                        mimeType: "text/markdown",
                    },
                    {
                        type: "image",
                        data: pngB64,
                        mimeType: "image/png",
                        uri: `https://aoe.example.test/acp/9/entries?target=${encodeURIComponent("workspace:///inline.png")}`,
                    },
                    {
                        type: "audio",
                        data: wavB64,
                        mimeType: "audio/wav",
                    },
                ]);

                const translator = new SessionTranslator({
                    acpSessionId: "9#main",
                    workspaceId: 9,
                    sessionId: 7,
                    origin: "https://aoe.example.test",
                });
                const liveUpdates = translator.logEntry({ entry }).map((u) => u.update);
                const messageChunks = liveUpdates.filter((u) => u.sessionUpdate === "agent_message_chunk");
                assert.equal(messageChunks.length, 4, `${op} emits text chunk + 3 attachment chunks`);
                const firstMeta = (messageChunks[0] as { _meta?: { plurnk?: { attachments?: unknown } } })._meta?.plurnk?.attachments;
                assert.deepEqual(firstMeta, projected.attachments);
                assert.equal(liveUpdates.at(-1)?.sessionUpdate, "cursor_update", "cursor_update follows all attachment chunks");
            }
        },
    );
});
