import assert from "node:assert/strict";
import test from "node:test";
import type { CreateElicitationRequest } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { ElicitationGateController } from "./client-gates.ts";

test("{§acp-daemon-client} {§acp-proposal-resolve} ElicitationGateController hoists originMessageId and targetActor from interaction or _meta.plurnk", async () => {
    const fromInteractionReq: CreateElicitationRequest = {
        scope: "session",
        sessionId: "1#chat",
        mode: "form",
        elicitationId: "int:42",
        toolCallId: "int:42",
        message: "Pick a color",
        requestedSchema: {
            type: "object",
            properties: { color: { type: "string" } },
            required: ["color"],
        },
        _meta: {
            plurnk: {
                interaction: {
                    interactionId: 42,
                    sessionId: 1,
                    loopId: 2,
                    turnId: 1,
                    recipient: "acp://operator",
                    originMessageId: "msg-alice-1",
                    targetActor: { id: "tg_101", handle: "alice", name: "Alice" },
                    request: {
                        toolName: "question",
                        mode: "form",
                        message: "Pick a color",
                        requestedSchema: {
                            type: "object",
                            properties: { color: { type: "string" } },
                            required: ["color"],
                        },
                    },
                },
            },
        },
    };

    let settled = 0;
    const ac1 = new AbortController();
    const gate1 = new ElicitationGateController(fromInteractionReq, ac1.signal, () => {
        settled += 1;
    });
    assert.equal(gate1.originMessageId, "msg-alice-1");
    assert.deepEqual(gate1.targetActor, { id: "tg_101", handle: "alice", name: "Alice" });
    assert.equal(gate1.accept({ color: "blue" }), true);
    assert.equal(settled, 1);

    const fromMetaFallbackReq: CreateElicitationRequest = {
        scope: "session",
        sessionId: "1#chat",
        mode: "url",
        elicitationId: "mcp-oauth:1:gitea",
        url: "https://example.com/oauth",
        message: "Authorize gitea",
        _meta: {
            plurnk: {
                actorProfile: { id: "tg_202", handle: "bob" },
            },
        },
    };
    const ac2 = new AbortController();
    const gate2 = new ElicitationGateController(fromMetaFallbackReq, ac2.signal, () => {});
    assert.equal(gate2.originMessageId, undefined);
    assert.deepEqual(gate2.targetActor, { id: "tg_202", handle: "bob" });
    assert.equal(gate2.decline(), true);
});
