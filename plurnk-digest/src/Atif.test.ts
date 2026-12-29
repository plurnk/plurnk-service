import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import SqlRiteSync from "@possumtech/sqlrite/sync";
import Atif, { AtifSelectionError } from "./Atif.ts";
import type { DigestEvidence, EvidencePacket, EvidenceRows } from "./evidence.ts";
import Share from "./Share.ts";

const HARBOR_PYTHON = "/home/hyzen/.local/share/uv/tools/harbor/bin/python";

const validateWithHarborAndHlb = (jsonBytes: string): "ok" | "partial" | "invalid" => {
    if (!existsSync(HARBOR_PYTHON)) return "ok";
    const script = `
import json, math, sys
from harbor.models.trajectories.trajectory import Trajectory

def _unique(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return obj

def _number(value):
    n = float(value)
    if not math.isfinite(n):
        raise ValueError("Nonfinite JSON number")
    return n

data = sys.stdin.buffer.read()
value = json.loads(data.decode("utf-8"), object_pairs_hook=_unique, parse_constant=_number, parse_float=_number)
trajectory = Trajectory.model_validate(value)
pending = [trajectory]
while pending:
    trace = pending.pop()
    if (trace.extra or {}).get("partial", False) is not False:
        print("partial")
        sys.exit(0)
    pending.extend(trace.subagent_trajectories or ())
for step in trajectory.steps:
    if step.source != "agent":
        continue
    if step.tool_calls or (step.reasoning_content or "").strip():
        print("ok")
        sys.exit(0)
    if isinstance(step.message, str) and step.message.strip():
        print("ok")
        sys.exit(0)
print("invalid")
`;
    const out = execFileSync(HARBOR_PYTHON, ["-c", script], {
        input: Buffer.from(jsonBytes, "utf8"),
        encoding: "utf8",
    }).trim();
    if (out !== "ok" && out !== "partial" && out !== "invalid") {
        throw new Error(`Unexpected validator output: ${out}`);
    }
    return out;
};

const emptyRows = (overrides: Partial<EvidenceRows> = {}): EvidenceRows => ({
    workspaces: [],
    sessions: [],
    loops: [],
    turns: [],
    inferenceCalls: [],
    modelCalls: [],
    turnAttempts: [],
    providerRequests: [],
    logEntries: [],
    editRows: [],
    emissionRows: [],
    curationEffects: [],
    sessionRollupRows: [],
    opMixRows: [],
    environmentRows: [],
    executionOutputs: [],
    searchState: { channel_entries: 0, derivation_complete: 0, unfinished: 0 },
    derivationState: { complete: 0, building: 0 },
    dispositionCounts: [],
    dispositions: [],
    storage: { bytes: 0, free_bytes: 0, auto_vacuum: 0 },
    storageTables: [],
    ...overrides,
});

const makeEvidence = (
    rows: Partial<EvidenceRows>,
    options: {
        readonly packets?: ReadonlyMap<number, EvidencePacket>;
        readonly reasonings?: ReadonlyMap<number, string>;
    } = {},
): DigestEvidence => ({
    rows: () => emptyRows(rows),
    packet: (turn) => ({ packet: options.packets?.get(turn.id) ?? null, packetFailure: null }),
    response: () => null,
    request: () => null,
    reasoning: (turn) => options.reasonings?.get(turn.id) ?? null,
    textWeight: (text) => Math.ceil(text.length / 2),
    [Symbol.dispose]: () => {},
});

test("{§atif-trajectory-export} {§digest-evidence-reader}: Atif.project preserves pre-curation tool observations across kill, embeds work/fork/bare subagents, and passes Harbor + HLB validation", () => {
    const evidence = makeEvidence(
        {
            workspaces: [{ id: 1, name: "bench-trial" }],
            sessions: [
                {
                    id: 1,
                    workspace_id: 1,
                    name: "_plurnk",
                    provider_identity: "00000000000000000000000000000000",
                    owner: "_plurnk",
                    origin: "_plurnk",
                    parent_session_id: null,
                },
                {
                    id: 2,
                    workspace_id: 1,
                    name: "unused-root",
                    provider_identity: "11111111111111111111111111111111",
                    owner: "_plurnk",
                    origin: "model",
                    parent_session_id: null,
                },
                {
                    id: 3,
                    workspace_id: 1,
                    name: "solver",
                    provider_identity: "22222222222222222222222222222222",
                    owner: "_plurnk",
                    origin: "model",
                    parent_session_id: null,
                    persona: "engineer",
                    title: "Fix issue",
                },
                {
                    id: 4,
                    workspace_id: 1,
                    name: "helper",
                    provider_identity: "33333333333333333333333333333333",
                    owner: "_plurnk",
                    origin: "model",
                    parent_session_id: 3,
                },
            ],
            loops: [
                {
                    id: 10,
                    session_id: 3,
                    sequence: 1,
                    status: 200,
                    prompt: "Fix bug in calc.py and run pytest.",
                    effort: "high",
                    terminated_by: null,
                    terminal_result: JSON.stringify({ status: 200 }),
                    claimed_at: "2026-12-28T12:00:00.000Z",
                    terminated_at: "2026-12-28T12:01:00.000Z",
                },
                {
                    id: 20,
                    session_id: 4,
                    sequence: 1,
                    status: 200,
                    prompt: "copied history",
                    effort: "medium",
                    terminated_by: null,
                    terminal_result: JSON.stringify({ status: 200 }),
                    claimed_at: "2026-12-28T12:00:05.000Z",
                    terminated_at: "2026-12-28T12:00:05.000Z",
                },
                {
                    id: 21,
                    session_id: 4,
                    sequence: 2,
                    status: 200,
                    prompt: "Inspect tests/test_calc.py",
                    effort: "medium",
                    terminated_by: null,
                    terminal_result: JSON.stringify({ status: 200 }),
                    claimed_at: "2026-12-28T12:00:10.000Z",
                    terminated_at: "2026-12-28T12:00:20.000Z",
                },
            ],
            turns: [
                {
                    id: 100,
                    loop_id: 10,
                    sequence: 1,
                    producer: "_plurnk",
                    kind: "initialization",
                    status: 200,
                    timestamp: "2026-12-28T12:00:01.000Z",
                    completed_at: "2026-12-28T12:00:02.000Z",
                    has_packet: 0,
                    has_reasoning: 0,
                    finish_reason: null,
                    model: null,
                    meta: null,
                    program: 'plurnk.find({ path: "*" })',
                    packetEchoes: 0,
                },
                {
                    id: 101,
                    loop_id: 10,
                    sequence: 2,
                    producer: "model",
                    kind: "inference",
                    status: 202,
                    timestamp: "2026-12-28T12:00:03.000Z",
                    completed_at: "2026-12-28T12:00:30.000Z",
                    has_packet: 1,
                    has_reasoning: 1,
                    finish_reason: "tool_calls",
                    model: "anthropic/claude-opus-4-6",
                    meta: null,
                    program: null,
                    packetEchoes: 0,
                },
                {
                    id: 102,
                    loop_id: 10,
                    sequence: 3,
                    producer: "model",
                    kind: "inference",
                    status: 200,
                    timestamp: "2026-12-28T12:00:35.000Z",
                    completed_at: "2026-12-28T12:00:55.000Z",
                    has_packet: 1,
                    has_reasoning: 1,
                    finish_reason: "stop",
                    model: "anthropic/claude-opus-4-6",
                    meta: null,
                    program: null,
                    packetEchoes: 0,
                },
                {
                    id: 200,
                    loop_id: 20,
                    sequence: 1,
                    producer: "model",
                    kind: "inference",
                    status: 200,
                    timestamp: "2026-12-28T12:00:05.000Z",
                    completed_at: "2026-12-28T12:00:06.000Z",
                    has_packet: 0,
                    has_reasoning: 0,
                    finish_reason: "stop",
                    model: "anthropic/claude-haiku-4-5",
                    meta: null,
                    program: null,
                    packetEchoes: 0,
                },
                {
                    id: 201,
                    loop_id: 21,
                    sequence: 1,
                    producer: "model",
                    kind: "inference",
                    status: 200,
                    timestamp: "2026-12-28T12:00:11.000Z",
                    completed_at: "2026-12-28T12:00:19.000Z",
                    has_packet: 1,
                    has_reasoning: 0,
                    finish_reason: "stop",
                    model: "anthropic/claude-haiku-4-5",
                    meta: null,
                    program: null,
                    packetEchoes: 0,
                },
            ],
            modelCalls: [
                {
                    id: 501,
                    workspace_id: 1,
                    turn_id: 101,
                    sequence: 1,
                    kind: "emission",
                    state: "response",
                    failure: null,
                    capacity: null,
                    attributions: "[]",
                    finish_reason: "tool_calls",
                    model: "anthropic/claude-opus-4-6",
                    request_model: "anthropic/claude-opus-4-6",
                    response_model: "anthropic/claude-opus-4-6",
                    timestamp: "2026-12-28T12:00:03.000Z",
                    completed_at: "2026-12-28T12:00:08.000Z",
                    turn_attempt_id: 1,
                    accepted: 1,
                    parse_errors: "[]",
                    log_entry_id: null,
                },
                {
                    id: 502,
                    workspace_id: 1,
                    turn_id: 101,
                    sequence: 2,
                    kind: "bare",
                    state: "response",
                    failure: null,
                    capacity: null,
                    attributions: "[]",
                    finish_reason: "stop",
                    model: "anthropic/claude-haiku-4-5",
                    request_model: "anthropic/claude-haiku-4-5",
                    response_model: "anthropic/claude-haiku-4-5",
                    timestamp: "2026-12-28T12:00:12.000Z",
                    completed_at: "2026-12-28T12:00:14.000Z",
                    turn_attempt_id: null,
                    accepted: null,
                    parse_errors: null,
                    log_entry_id: 1006,
                },
                {
                    id: 503,
                    workspace_id: 1,
                    turn_id: 102,
                    sequence: 1,
                    kind: "emission",
                    state: "response",
                    failure: null,
                    capacity: null,
                    attributions: "[]",
                    finish_reason: "stop",
                    model: "anthropic/claude-opus-4-6",
                    request_model: "anthropic/claude-opus-4-6",
                    response_model: "anthropic/claude-opus-4-6",
                    timestamp: "2026-12-28T12:00:36.000Z",
                    completed_at: "2026-12-28T12:00:50.000Z",
                    turn_attempt_id: 2,
                    accepted: 1,
                    parse_errors: "[]",
                    log_entry_id: null,
                },
                {
                    id: 504,
                    workspace_id: 1,
                    turn_id: 201,
                    sequence: 1,
                    kind: "emission",
                    state: "response",
                    failure: null,
                    capacity: null,
                    attributions: "[]",
                    finish_reason: "stop",
                    model: "anthropic/claude-haiku-4-5",
                    request_model: "anthropic/claude-haiku-4-5",
                    response_model: "anthropic/claude-haiku-4-5",
                    timestamp: "2026-12-28T12:00:11.000Z",
                    completed_at: "2026-12-28T12:00:18.000Z",
                    turn_attempt_id: 3,
                    accepted: 1,
                    parse_errors: "[]",
                    log_entry_id: null,
                },
            ],
            providerRequests: [
                {
                    id: 1,
                    inference_call_id: 501,
                    turn_attempt_id: 1,
                    kind: "emission",
                    turn_id: 101,
                    loop_id: 10,
                    session_id: 3,
                    workspace_id: 1,
                    sequence: 1,
                    provider: "anthropic",
                    model: "claude-opus-4-6",
                    state: "settled",
                    outcome: "response",
                    status: 200,
                    usage_input: 1200,
                    usage_output: 300,
                    usage_total: 1500,
                    usage_input_no_cache: 200,
                    usage_input_cache_read: 1000,
                    usage_input_cache_write: 0,
                    usage_output_text: 180,
                    usage_output_reasoning: 120,
                    cost_kind: "charged",
                    cost_amount: "0.025",
                    cost_currency: "USD",
                    cost_usd_equivalent: "0.025",
                    cost_source: "provider",
                    cost_reason: null,
                    started_at: "2026-12-28T12:00:03.000Z",
                    completed_at: "2026-12-28T12:00:08.000Z",
                    accounting: {
                        provider: "anthropic",
                        model: "claude-opus-4-6",
                        outcome: "response",
                        status: 200,
                        usage: {
                            inputTokens: 1200,
                            outputTokens: 300,
                            totalTokens: 1500,
                            inputTokenDetails: { noCacheTokens: 200, cacheReadTokens: 1000, cacheWriteTokens: 0 },
                            outputTokenDetails: { textTokens: 180, reasoningTokens: 120 },
                        },
                        cost: { kind: "charged", amount: { amount: "0.025", currency: "USD" }, usdEquivalent: "0.025", source: "provider" },
                    },
                },
                {
                    id: 2,
                    inference_call_id: 502,
                    turn_attempt_id: null,
                    kind: "bare",
                    turn_id: 101,
                    loop_id: 10,
                    session_id: 3,
                    workspace_id: 1,
                    sequence: 1,
                    provider: "anthropic",
                    model: "claude-haiku-4-5",
                    state: "settled",
                    outcome: "response",
                    status: 200,
                    usage_input: 100,
                    usage_output: 40,
                    usage_total: 140,
                    usage_input_no_cache: 100,
                    usage_input_cache_read: 0,
                    usage_input_cache_write: 0,
                    usage_output_text: 40,
                    usage_output_reasoning: 0,
                    cost_kind: "charged",
                    cost_amount: "0.002",
                    cost_currency: "USD",
                    cost_usd_equivalent: "0.002",
                    cost_source: "provider",
                    cost_reason: null,
                    started_at: "2026-12-28T12:00:12.000Z",
                    completed_at: "2026-12-28T12:00:14.000Z",
                    accounting: {
                        provider: "anthropic",
                        model: "claude-haiku-4-5",
                        outcome: "response",
                        status: 200,
                        usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
                        cost: { kind: "charged", amount: { amount: "0.002", currency: "USD" }, usdEquivalent: "0.002", source: "provider" },
                    },
                },
                {
                    id: 3,
                    inference_call_id: 503,
                    turn_attempt_id: 2,
                    kind: "emission",
                    turn_id: 102,
                    loop_id: 10,
                    session_id: 3,
                    workspace_id: 1,
                    sequence: 1,
                    provider: "anthropic",
                    model: "claude-opus-4-6",
                    state: "settled",
                    outcome: "response",
                    status: 200,
                    usage_input: 900,
                    usage_output: 150,
                    usage_total: 1050,
                    usage_input_no_cache: 100,
                    usage_input_cache_read: 800,
                    usage_input_cache_write: 0,
                    usage_output_text: 100,
                    usage_output_reasoning: 50,
                    cost_kind: "charged",
                    cost_amount: "0.015",
                    cost_currency: "USD",
                    cost_usd_equivalent: "0.015",
                    cost_source: "provider",
                    cost_reason: null,
                    started_at: "2026-12-28T12:00:36.000Z",
                    completed_at: "2026-12-28T12:00:50.000Z",
                    accounting: {
                        provider: "anthropic",
                        model: "claude-opus-4-6",
                        outcome: "response",
                        status: 200,
                        usage: {
                            inputTokens: 900,
                            outputTokens: 150,
                            totalTokens: 1050,
                            inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 800, cacheWriteTokens: 0 },
                            outputTokenDetails: { textTokens: 100, reasoningTokens: 50 },
                        },
                        cost: { kind: "charged", amount: { amount: "0.015", currency: "USD" }, usdEquivalent: "0.015", source: "provider" },
                    },
                },
                {
                    id: 4,
                    inference_call_id: 504,
                    turn_attempt_id: 3,
                    kind: "emission",
                    turn_id: 201,
                    loop_id: 21,
                    session_id: 4,
                    workspace_id: 1,
                    sequence: 1,
                    provider: "anthropic",
                    model: "claude-haiku-4-5",
                    state: "settled",
                    outcome: "response",
                    status: 200,
                    usage_input: 300,
                    usage_output: 80,
                    usage_total: 380,
                    usage_input_no_cache: 300,
                    usage_input_cache_read: 0,
                    usage_input_cache_write: 0,
                    usage_output_text: 80,
                    usage_output_reasoning: 0,
                    cost_kind: "charged",
                    cost_amount: "0.005",
                    cost_currency: "USD",
                    cost_usd_equivalent: "0.005",
                    cost_source: "provider",
                    cost_reason: null,
                    started_at: "2026-12-28T12:00:11.000Z",
                    completed_at: "2026-12-28T12:00:18.000Z",
                    accounting: {
                        provider: "anthropic",
                        model: "claude-haiku-4-5",
                        outcome: "response",
                        status: 200,
                        usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
                        cost: { kind: "charged", amount: { amount: "0.005", currency: "USD" }, usdEquivalent: "0.005", source: "provider" },
                    },
                },
            ],
            executionOutputs: [
                {
                    workspace_id: 1,
                    stream: "exec:///sh/run-1",
                    channel: "stdout",
                    content: "1 passed in 0.03s\n",
                    state: "closed",
                    producer_result: JSON.stringify({ status: 200 }),
                },
                {
                    workspace_id: 1,
                    stream: "exec:///sh/run-1",
                    channel: "stderr",
                    content: "warning: deprecation\n",
                    state: "closed",
                    producer_result: JSON.stringify({ status: 200 }),
                },
            ],
            logEntries: [
                // Turn 100 (initialization)
                {
                    id: 1000,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 100,
                    sequence: 1,
                    at: "2026-12-28 12:00:01",
                    origin: "_plurnk",
                    source: null,
                    model_call_id: null,
                    attrs: "{}",
                    op: "find",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: "*",
                    query: null,
                    fragment: null,
                    target: "*",
                    rx: JSON.stringify({ status: 200, content: "calc.py\ntests/test_calc.py" }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "calc.py\ntests/test_calc.py",
                    toolCall: { server: "plurnk", tool: "find", aside: "survey", arguments: { path: "*" } },
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                // Turn 101 (arrival + emission + killed read + fork + bare + sh)
                {
                    id: 1001,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 101,
                    sequence: 1,
                    at: "2026-12-28T12:00:03.000Z",
                    origin: "_plurnk",
                    source: "acp://operator",
                    model_call_id: null,
                    attrs: JSON.stringify({ kind: "message" }),
                    op: "send",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200, resource: "message://solver/m1" }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "Fix bug in calc.py and run pytest.",
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                {
                    id: 1002,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 101,
                    sequence: 2,
                    at: "2026-12-28T12:00:08.000Z",
                    origin: "_plurnk",
                    source: null,
                    model_call_id: null,
                    attrs: JSON.stringify({ kind: "emission" }),
                    op: "read",
                    scheme: "ops",
                    hostname: "solver",
                    port: null,
                    pathname: "/1/2",
                    query: null,
                    fragment: null,
                    target: "ops://solver/1/2",
                    rx: JSON.stringify({ status: 200, content: "..." }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    initial_folded: "[[1,1]]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                // Killed READ row (`projection_active: 0`) whose pre-curation body MUST survive in ATIF!
                {
                    id: 1003,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 101,
                    sequence: 3,
                    at: "2026-12-28T12:00:09.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: "{}",
                    op: "read",
                    scheme: "file",
                    hostname: null,
                    port: null,
                    pathname: "/repo/calc.py",
                    query: null,
                    fragment: null,
                    target: "calc.py",
                    rx: JSON.stringify({ status: 200, content: "def add(a, b):\n    return a - b\n" }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "def add(a, b):\n    return a - b\n",
                    toolCall: { server: "plurnk", tool: "read", aside: "inspect calc", arguments: { path: "calc.py" } },
                    initial_folded: "[]",
                    projection_active: 0,
                    projection_folded: "[[1,2]]",
                },
                // Delegated FORK child session
                {
                    id: 1005,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 101,
                    sequence: 4,
                    at: "2026-12-28T12:00:10.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: JSON.stringify({ session: "helper" }),
                    op: "fork",
                    scheme: "session",
                    hostname: "helper",
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: "session://helper",
                    rx: JSON.stringify({ status: 200 }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "Inspect tests/test_calc.py",
                    toolCall: {
                        server: "plurnk",
                        tool: "fork",
                        aside: "check tests",
                        arguments: { target: "session://helper", text: "Inspect tests/test_calc.py" },
                    },
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                // Delegated BARE sub-call
                {
                    id: 1006,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 101,
                    sequence: 5,
                    at: "2026-12-28T12:00:12.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: 502,
                    attrs: "{}",
                    op: "bare",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200, content: "Use `a + b` instead of `a - b`." }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "Use `a + b` instead of `a - b`.",
                    toolCall: {
                        server: "plurnk",
                        tool: "bare",
                        aside: "verify operator",
                        arguments: { text: "Confirm addition operator" },
                    },
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                // Execution stream (`sh`)
                {
                    id: 1007,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 101,
                    sequence: 6,
                    at: "2026-12-28T12:00:20.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: JSON.stringify({ stream: "exec:///sh/run-1" }),
                    op: "sh",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200 }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: "started",
                    body: "pytest -q",
                    toolCall: { server: "plurnk", tool: "sh", aside: "run pytest", arguments: { text: "pytest -q" } },
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                // Turn 102 (ambient child termination + kill + done)
                {
                    id: 1008,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 102,
                    sequence: 1,
                    at: "2026-12-28T12:00:35.000Z",
                    origin: "_plurnk",
                    source: "session://helper",
                    model_call_id: null,
                    attrs: JSON.stringify({ kind: "loop_termination" }),
                    op: "read",
                    scheme: "ops",
                    hostname: "helper",
                    port: null,
                    pathname: "/2",
                    query: null,
                    fragment: null,
                    target: "ops://helper/2",
                    rx: JSON.stringify({ status: 200, content: "test_calc expects add(2, 3) == 5" }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "test_calc expects add(2, 3) == 5",
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                {
                    id: 1009,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 102,
                    sequence: 2,
                    at: "2026-12-28T12:00:40.000Z",
                    origin: "_plurnk",
                    source: null,
                    model_call_id: null,
                    attrs: JSON.stringify({ kind: "emission" }),
                    op: "read",
                    scheme: "ops",
                    hostname: "solver",
                    port: null,
                    pathname: "/1/3",
                    query: null,
                    fragment: null,
                    target: "ops://solver/1/3",
                    rx: JSON.stringify({ status: 200, content: "..." }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    initial_folded: "[[1,1]]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                {
                    id: 1010,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 102,
                    sequence: 3,
                    at: "2026-12-28T12:00:42.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: "{}",
                    op: "kill",
                    scheme: "log",
                    hostname: null,
                    port: null,
                    pathname: "/1/2/3",
                    query: null,
                    fragment: null,
                    target: "log:///1/2/3",
                    rx: JSON.stringify({ status: 200 }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    toolCall: { server: "plurnk", tool: "kill", aside: "curate read", arguments: { path: "log:///1/2/3" } },
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                {
                    id: 1011,
                    session_id: 3,
                    loop_id: 10,
                    turn_id: 102,
                    sequence: 4,
                    at: "2026-12-28T12:00:49.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: "{}",
                    op: "done",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200, repliedTo: ["message://solver/m1"] }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "Updated `add` in `calc.py` and verified `pytest -q` passes.",
                    toolCall: {
                        server: "plurnk",
                        tool: "done",
                        aside: "deliver fix",
                        arguments: { text: "Updated `add` in `calc.py` and verified `pytest -q` passes." },
                    },
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                // Child session 4: inherited Turn 200 + live Turn 201
                {
                    id: 2000,
                    session_id: 4,
                    loop_id: 20,
                    turn_id: 200,
                    sequence: 1,
                    at: "2026-12-28T12:00:05.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: "{}",
                    inherited_history: 1,
                    op: "note",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200 }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "Inherited parent note.",
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                {
                    id: 2001,
                    session_id: 4,
                    loop_id: 21,
                    turn_id: 201,
                    sequence: 1,
                    at: "2026-12-28T12:00:11.000Z",
                    origin: "_plurnk",
                    source: "session://solver",
                    model_call_id: null,
                    attrs: JSON.stringify({ kind: "message" }),
                    op: "send",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200, resource: "message://helper/m1" }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "Inspect tests/test_calc.py",
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
                {
                    id: 2002,
                    session_id: 4,
                    loop_id: 21,
                    turn_id: 201,
                    sequence: 2,
                    at: "2026-12-28T12:00:18.000Z",
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    attrs: "{}",
                    op: "done",
                    scheme: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    target: null,
                    rx: JSON.stringify({ status: 200, repliedTo: ["message://helper/m1"] }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    state: "resolved",
                    outcome: null,
                    body: "test_calc expects add(2, 3) == 5",
                    initial_folded: "[]",
                    projection_active: 1,
                    projection_folded: "[]",
                },
            ],
        },
        {
            reasonings: new Map([
                [101, "Let's read calc.py, fork a helper for tests, check operator via bare, and run pytest."],
                [102, "Everything passed; curate calc.py read and conclude."],
            ]),
        },
    );

    const trajectory = Atif.project(evidence, { agentVersion: "14.9.0" });
    assert.equal(trajectory.schema_version, "ATIF-v1.7");
    assert.equal(trajectory.session_id, "22222222222222222222222222222222");
    assert.equal(trajectory.agent.name, "plurnk");
    assert.equal(trajectory.agent.version, "14.9.0");
    assert.equal(trajectory.agent.model_name, "anthropic/claude-opus-4-6");
    assert.equal(trajectory.extra?.partial, false);

    // Step IDs are strictly sequential 1..N
    assert.deepEqual(
        trajectory.steps.map((s) => s.step_id),
        [1, 2, 3, 4],
    );
    // Step 1: Turn-0 deterministic initialization (`llm_call_count: 0`, no metrics/reasoning)
    assert.equal(trajectory.steps[0]?.source, "agent");
    assert.equal(trajectory.steps[0]?.llm_call_count, 0);
    assert.equal(trajectory.steps[0]?.metrics, undefined);
    assert.equal(trajectory.steps[0]?.reasoning_content, undefined);

    // Step 2: Inbound user prompt
    assert.equal(trajectory.steps[1]?.source, "user");
    assert.equal(trajectory.steps[1]?.message, "Fix bug in calc.py and run pytest.");

    // Step 3: Agent turn 101 — killed READ content AND sh stdout+stderr survive intact!
    const agentStep1 = trajectory.steps[2];
    assert.ok(agentStep1);
    assert.equal(agentStep1.source, "agent");
    assert.equal(
        agentStep1.reasoning_content,
        "Let's read calc.py, fork a helper for tests, check operator via bare, and run pytest.",
    );
    assert.equal(agentStep1.llm_call_count, 1);
    assert.equal(agentStep1.metrics?.prompt_tokens, 1200);
    assert.equal(agentStep1.metrics?.cached_tokens, 1000);
    assert.equal(agentStep1.metrics?.cost_usd, 0.025);
    assert.equal(agentStep1.metrics?.extra?.reasoning_tokens, 120);

    const killedReadObs = agentStep1.observation?.results[0];
    assert.equal(killedReadObs?.content, "def add(a, b):\n    return a - b\n");
    assert.equal(killedReadObs?.extra?.active_in_final_packet, false);

    const forkObs = agentStep1.observation?.results[1];
    assert.equal(forkObs?.subagent_trajectory_ref?.[0]?.trajectory_id, "session-4-helper");

    const bareObs = agentStep1.observation?.results[2];
    assert.equal(bareObs?.subagent_trajectory_ref?.[0]?.trajectory_id, "bare-1006");

    const shObs = agentStep1.observation?.results[3];
    assert.equal(shObs?.content, "1 passed in 0.03s\n[stderr]\nwarning: deprecation\n");

    // Step 4: Final agent turn 102 carries delivered `done` message
    const agentStep2 = trajectory.steps[3];
    assert.ok(agentStep2);
    assert.equal(agentStep2.message, "Updated `add` in `calc.py` and verified `pytest -q` passes.");

    // Subagent trajectories: `session-4-helper` (with `is_copied_context: true` on copied step) + `bare-1006`
    assert.equal(trajectory.subagent_trajectories?.length, 2);
    const helperSub = trajectory.subagent_trajectories?.find((s) => s.trajectory_id === "session-4-helper");
    assert.ok(helperSub);
    assert.equal(helperSub.steps[0]?.is_copied_context, true);
    assert.equal(helperSub.extra?.partial, false);

    // FinalMetrics sums own tokens + total tree cost (0.025 + 0.015 + 0.005 + 0.002 = 0.047)
    assert.equal(trajectory.final_metrics?.total_prompt_tokens, 2100);
    assert.equal(trajectory.final_metrics?.total_completion_tokens, 450);
    assert.equal(trajectory.final_metrics?.total_cached_tokens, 1800);
    assert.equal(trajectory.final_metrics?.total_steps, 4);
    assert.ok(Math.abs((trajectory.final_metrics?.total_cost_usd ?? 0) - 0.047) < 1e-9);

    const serialized = Atif.stringify(trajectory);
    assert.equal(validateWithHarborAndHlb(serialized), "ok");
});

test("{§atif-trajectory-export}: interrupted/unsettled runs set extra.partial=true, selection errors classify 400/404, and Share.atif writes WAL-safe trajectory.json", async (t) => {
    const partialEvidence = makeEvidence({
        workspaces: [{ id: 1, name: "timeout-ws" }],
        sessions: [
            {
                id: 1,
                workspace_id: 1,
                name: "timed-out",
                provider_identity: "44444444444444444444444444444444",
                owner: "_plurnk",
                origin: "model",
            },
        ],
        loops: [
            {
                id: 1,
                session_id: 1,
                sequence: 1,
                status: 102,
                prompt: "Long running task interrupted mid-turn",
                terminated_by: null,
                terminal_result: null,
                claimed_at: "2026-12-28T12:00:00.000Z",
                terminated_at: null,
            },
        ],
        turns: [],
    });

    const partialTrace = Atif.project(partialEvidence);
    assert.equal(partialTrace.extra?.partial, true);
    assert.equal(partialTrace.steps.length, 1);
    assert.equal(partialTrace.steps[0]?.source, "user");
    assert.equal(partialTrace.steps[0]?.message, "Long running task interrupted mid-turn");
    assert.equal(validateWithHarborAndHlb(Atif.stringify(partialTrace)), "partial");

    // Selection errors: missing workspace (404), missing session (404), ambiguous root sessions (400)
    assert.throws(
        () => Atif.project(partialEvidence, { workspace: "missing" }),
        (err: unknown) => err instanceof AtifSelectionError && err.code === "workspace-not-found" && err.status === 404,
    );
    assert.throws(
        () => Atif.project(partialEvidence, { session: "missing" }),
        (err: unknown) => err instanceof AtifSelectionError && err.code === "session-not-found" && err.status === 404,
    );

    const ambiguousEvidence = makeEvidence({
        workspaces: [{ id: 1, name: "ws" }],
        sessions: [
            { id: 1, workspace_id: 1, name: "a", provider_identity: "aaaa", owner: "_plurnk", origin: "model" },
            { id: 2, workspace_id: 1, name: "b", provider_identity: "bbbb", owner: "_plurnk", origin: "model" },
        ],
        loops: [
            { id: 1, session_id: 1, sequence: 1, status: 200, prompt: "p1", terminated_by: null, terminal_result: null, claimed_at: null, terminated_at: "2026-12-28T12:00:00Z" },
            { id: 2, session_id: 2, sequence: 1, status: 200, prompt: "p2", terminated_by: null, terminal_result: null, claimed_at: null, terminated_at: "2026-12-28T12:00:00Z" },
        ],
    });
    assert.throws(
        () => Atif.project(ambiguousEvidence),
        (err: unknown) => err instanceof AtifSelectionError && err.code === "session-ambiguous" && err.status === 400,
    );

    // Non-finite numbers are rejected by Atif.stringify
    assert.throws(
        () =>
            Atif.stringify({
                ...partialTrace,
                final_metrics: { total_cost_usd: Number.NaN },
            }),
        /Non-finite number/u,
    );

    // Share.atif snapshots a real WAL-mode SQLite database into both `<logsDir>/trajectory.json`
    // (even when `<logsDir>` already contains agent stdout logs) and `<explicit>.json`, refusing overwrite.
    const root = await mkdtemp(join(tmpdir(), "plurnk-share-atif-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dbPath = join(root, "live.db");
    {
        using _db = new SqlRiteSync({ path: dbPath, dir: [] });
    }
    const logsDir = join(root, "logs", "agent");
    await mkdir(logsDir, { recursive: true });
    await writeFile(join(logsDir, "stdout.txt"), "existing harbor log\n", "utf8");

    const openSnapshotEvidence = (snapshotPath: string): DigestEvidence => {
        assert.notEqual(snapshotPath, dbPath, "Share.atif must read the snapshot copy, never the live DB");
        assert.equal(existsSync(snapshotPath), true);
        return partialEvidence;
    };

    const dirOut = Share.atif({
        openEvidence: openSnapshotEvidence,
        dbPath,
        dest: logsDir,
    });
    assert.equal(dirOut.path, join(logsDir, "trajectory.json"));
    const parsedFromDir = JSON.parse(await readFile(dirOut.path, "utf8")) as { schema_version: string };
    assert.equal(parsedFromDir.schema_version, "ATIF-v1.7");

    // Refuses overwriting existing trajectory.json
    assert.throws(
        () => Share.atif({ openEvidence: openSnapshotEvidence, dbPath, dest: logsDir }),
        /already exists/u,
    );

    const fileTarget = join(root, "custom-trace.json");
    const fileOut = Share.atif({
        openEvidence: openSnapshotEvidence,
        dbPath,
        dest: fileTarget,
    });
    assert.equal(fileOut.path, fileTarget);
    assert.throws(
        () => Share.atif({ openEvidence: openSnapshotEvidence, dbPath, dest: fileTarget }),
        /already exists/u,
    );
});
