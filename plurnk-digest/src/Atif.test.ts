import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import SqlRiteSync from "@possumtech/sqlrite/sync";
import Atif, { AtifSelectionError } from "./Atif.ts";
import type { DigestEvidence, EvidencePacket, EvidenceRows } from "./evidence.ts";
import Share from "./Share.ts";

const assertUniqueJsonObjectKeys = (jsonBytes: string): void => {
    let idx = 0;
    const len = jsonBytes.length;
    const skipWs = (): void => {
        while (idx < len) {
            const ch = jsonBytes.charCodeAt(idx);
            if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) idx += 1;
            else break;
        }
    };
    const readString = (): string => {
        const start = idx;
        idx += 1;
        while (idx < len) {
            const ch = jsonBytes.charCodeAt(idx);
            if (ch === 0x5c) {
                idx += 2;
                continue;
            }
            if (ch === 0x22) {
                idx += 1;
                return JSON.parse(jsonBytes.slice(start, idx)) as string;
            }
            idx += 1;
        }
        throw new Error("Unterminated JSON string");
    };
    const skipValue = (): void => {
        skipWs();
        const ch = jsonBytes.charCodeAt(idx);
        if (ch === 0x7b) {
            idx += 1;
            skipWs();
            if (jsonBytes.charCodeAt(idx) === 0x7d) {
                idx += 1;
                return;
            }
            const seen = new Set<string>();
            while (idx < len) {
                skipWs();
                const key = readString();
                if (seen.has(key)) throw new Error(`Duplicate JSON field: ${key}`);
                seen.add(key);
                skipWs();
                if (jsonBytes.charCodeAt(idx) !== 0x3a) throw new Error("Expected ':' in JSON object");
                idx += 1;
                skipValue();
                skipWs();
                const sep = jsonBytes.charCodeAt(idx);
                if (sep === 0x2c) {
                    idx += 1;
                    continue;
                }
                if (sep === 0x7d) {
                    idx += 1;
                    return;
                }
                throw new Error("Expected ',' or '}' in JSON object");
            }
        } else if (ch === 0x5b) {
            idx += 1;
            skipWs();
            if (jsonBytes.charCodeAt(idx) === 0x5d) {
                idx += 1;
                return;
            }
            while (idx < len) {
                skipValue();
                skipWs();
                const sep = jsonBytes.charCodeAt(idx);
                if (sep === 0x2c) {
                    idx += 1;
                    continue;
                }
                if (sep === 0x5d) {
                    idx += 1;
                    return;
                }
                throw new Error("Expected ',' or ']' in JSON array");
            }
        } else if (ch === 0x22) {
            readString();
        } else {
            while (idx < len) {
                const c = jsonBytes.charCodeAt(idx);
                if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) {
                    break;
                }
                idx += 1;
            }
        }
    };
    skipValue();
};

const TRAJECTORY_KEYS = new Set([
    "schema_version",
    "session_id",
    "trajectory_id",
    "agent",
    "steps",
    "notes",
    "final_metrics",
    "continued_trajectory_ref",
    "extra",
    "subagent_trajectories",
]);
const AGENT_KEYS = new Set(["name", "version", "model_name", "tool_definitions", "extra"]);
const STEP_KEYS = new Set([
    "step_id",
    "timestamp",
    "source",
    "model_name",
    "reasoning_effort",
    "message",
    "reasoning_content",
    "tool_calls",
    "observation",
    "metrics",
    "is_copied_context",
    "llm_call_count",
    "extra",
]);
const TOOL_CALL_KEYS = new Set(["tool_call_id", "function_name", "arguments", "extra"]);
const OBSERVATION_KEYS = new Set(["results"]);
const OBSERVATION_RESULT_KEYS = new Set(["source_call_id", "content", "subagent_trajectory_ref", "extra"]);
const SUBAGENT_REF_KEYS = new Set(["trajectory_id", "session_id", "trajectory_path", "extra"]);
const METRICS_KEYS = new Set(["prompt_tokens", "completion_tokens", "cached_tokens", "cost_usd", "extra"]);
const FINAL_METRICS_KEYS = new Set([
    "total_prompt_tokens",
    "total_completion_tokens",
    "total_cached_tokens",
    "total_cost_usd",
    "total_steps",
    "extra",
]);

const asStrictObject = (value: unknown, allowed: ReadonlySet<string>, label: string): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${label} must be a JSON object`);
    }
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
        if (!allowed.has(key)) throw new Error(`${label} contains unexpected key '${key}'`);
    }
    return record;
};

const assertOptionalRecord = (value: unknown, label: string): Record<string, unknown> | undefined => {
    if (value === undefined) return undefined;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${label} must be a JSON object`);
    }
    return value as Record<string, unknown>;
};

const assertOptionalFiniteNumber = (value: unknown, label: string): void => {
    if (value === undefined) return;
    if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`${label} must be a finite number`);
    }
};

const validateAtifTrajectory = (value: unknown, label = "trajectory"): Record<string, unknown> => {
    const trace = asStrictObject(value, TRAJECTORY_KEYS, label);
    if (trace.schema_version !== "ATIF-v1.7") {
        throw new Error(`${label}.schema_version must be 'ATIF-v1.7'`);
    }
    const agent = asStrictObject(trace.agent, AGENT_KEYS, `${label}.agent`);
    if (typeof agent.name !== "string" || agent.name.length === 0) {
        throw new Error(`${label}.agent.name must be a non-empty string`);
    }
    if (typeof agent.version !== "string" || agent.version.length === 0) {
        throw new Error(`${label}.agent.version must be a non-empty string`);
    }
    if (agent.tool_definitions !== undefined) {
        if (!Array.isArray(agent.tool_definitions) || agent.tool_definitions.length === 0) {
            throw new Error(`${label}.agent.tool_definitions must be a non-empty array when present`);
        }
        for (const item of agent.tool_definitions) {
            const def = asStrictObject(item, new Set(["type", "function"]), `${label}.agent.tool_definitions[]`);
            if (def.type !== "function") {
                throw new Error(`${label}.agent.tool_definitions[].type must be 'function'`);
            }
            const fn = asStrictObject(
                def.function,
                new Set(["name", "description", "parameters"]),
                `${label}.agent.tool_definitions[].function`,
            );
            if (typeof fn.name !== "string" || fn.name.length === 0) {
                throw new Error(`${label}.agent.tool_definitions[].function.name must be a non-empty string`);
            }
            if (fn.description !== undefined && typeof fn.description !== "string") {
                throw new Error(`${label}.agent.tool_definitions[].function.description must be a string`);
            }
            assertOptionalRecord(fn.parameters, `${label}.agent.tool_definitions[].function.parameters`);
        }
    }
    assertOptionalRecord(agent.extra, `${label}.agent.extra`);
    assertOptionalRecord(trace.extra, `${label}.extra`);

    if (!Array.isArray(trace.steps) || trace.steps.length === 0) {
        throw new Error(`${label}.steps must be a non-empty array`);
    }
    for (let i = 0; i < trace.steps.length; i += 1) {
        const stepLabel = `${label}.steps[${i}]`;
        const step = asStrictObject(trace.steps[i], STEP_KEYS, stepLabel);
        if (step.step_id !== i + 1) throw new Error(`${stepLabel}.step_id must equal ${i + 1}`);
        if (step.source !== "system" && step.source !== "user" && step.source !== "agent") {
            throw new Error(`${stepLabel}.source is invalid`);
        }
        if (typeof step.message !== "string") throw new Error(`${stepLabel}.message must be a string`);
        assertOptionalRecord(step.extra, `${stepLabel}.extra`);
        if (step.source !== "agent") {
            if (
                step.model_name !== undefined
                || step.reasoning_effort !== undefined
                || step.tool_calls !== undefined
                || step.reasoning_content !== undefined
                || step.metrics !== undefined
            ) {
                throw new Error(`${stepLabel} (${step.source}) cannot carry agent-only fields`);
            }
        }
        if (step.tool_calls !== undefined) {
            if (!Array.isArray(step.tool_calls)) throw new Error(`${stepLabel}.tool_calls must be an array`);
            for (const tc of step.tool_calls) {
                const call = asStrictObject(tc, TOOL_CALL_KEYS, `${stepLabel}.tool_calls[]`);
                if (typeof call.tool_call_id !== "string" || call.tool_call_id.length === 0) {
                    throw new Error(`${stepLabel}.tool_calls[].tool_call_id must be non-empty`);
                }
                if (typeof call.function_name !== "string" || call.function_name.length === 0) {
                    throw new Error(`${stepLabel}.tool_calls[].function_name must be non-empty`);
                }
                assertOptionalRecord(call.arguments, `${stepLabel}.tool_calls[].arguments`);
                if (call.arguments === undefined) {
                    throw new Error(`${stepLabel}.tool_calls[].arguments is required`);
                }
            }
        }
        if (step.observation !== undefined) {
            const obs = asStrictObject(step.observation, OBSERVATION_KEYS, `${stepLabel}.observation`);
            if (!Array.isArray(obs.results)) throw new Error(`${stepLabel}.observation.results must be an array`);
            for (const item of obs.results) {
                const res = asStrictObject(item, OBSERVATION_RESULT_KEYS, `${stepLabel}.observation.results[]`);
                assertOptionalRecord(res.extra, `${stepLabel}.observation.results[].extra`);
                if (res.subagent_trajectory_ref !== undefined) {
                    if (!Array.isArray(res.subagent_trajectory_ref)) {
                        throw new Error(`${stepLabel}.observation.results[].subagent_trajectory_ref must be an array`);
                    }
                    for (const ref of res.subagent_trajectory_ref) {
                        const r = asStrictObject(ref, SUBAGENT_REF_KEYS, `${stepLabel}.subagent_trajectory_ref[]`);
                        assertOptionalRecord(r.extra, `${stepLabel}.subagent_trajectory_ref[].extra`);
                    }
                }
            }
        }
        if (step.metrics !== undefined) {
            const m = asStrictObject(step.metrics, METRICS_KEYS, `${stepLabel}.metrics`);
            assertOptionalFiniteNumber(m.prompt_tokens, `${stepLabel}.metrics.prompt_tokens`);
            assertOptionalFiniteNumber(m.completion_tokens, `${stepLabel}.metrics.completion_tokens`);
            assertOptionalFiniteNumber(m.cached_tokens, `${stepLabel}.metrics.cached_tokens`);
            assertOptionalFiniteNumber(m.cost_usd, `${stepLabel}.metrics.cost_usd`);
            assertOptionalRecord(m.extra, `${stepLabel}.metrics.extra`);
        }
    }

    if (trace.final_metrics !== undefined) {
        const fm = asStrictObject(trace.final_metrics, FINAL_METRICS_KEYS, `${label}.final_metrics`);
        assertOptionalFiniteNumber(fm.total_prompt_tokens, `${label}.final_metrics.total_prompt_tokens`);
        assertOptionalFiniteNumber(fm.total_completion_tokens, `${label}.final_metrics.total_completion_tokens`);
        assertOptionalFiniteNumber(fm.total_cached_tokens, `${label}.final_metrics.total_cached_tokens`);
        assertOptionalFiniteNumber(fm.total_cost_usd, `${label}.final_metrics.total_cost_usd`);
        assertOptionalFiniteNumber(fm.total_steps, `${label}.final_metrics.total_steps`);
        assertOptionalRecord(fm.extra, `${label}.final_metrics.extra`);
    }

    if (trace.subagent_trajectories !== undefined) {
        if (!Array.isArray(trace.subagent_trajectories)) {
            throw new Error(`${label}.subagent_trajectories must be an array`);
        }
        for (let i = 0; i < trace.subagent_trajectories.length; i += 1) {
            validateAtifTrajectory(trace.subagent_trajectories[i], `${label}.subagent_trajectories[${i}]`);
        }
    }
    return trace;
};

const resolveHarborPythonFromPath = (): string | null => {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
        if (dir.length === 0) continue;
        const cli = join(dir, "harbor");
        if (!existsSync(cli)) continue;
        try {
            const firstLine = readFileSync(cli, "utf8").split("\n", 1)[0] ?? "";
            if (!firstLine.startsWith("#!")) continue;
            const tokens = firstLine.slice(2).trim().split(/\s+/u);
            const candidate = tokens[0] === "/usr/bin/env" ? tokens[1] : tokens[0];
            if (candidate && candidate.includes("python") && (!candidate.startsWith("/") || existsSync(candidate))) {
                return candidate;
            }
        } catch {
            continue;
        }
    }
    return null;
};

const HARBOR_PYTHON = resolveHarborPythonFromPath();

const validateWithHarborAndHlb = (jsonBytes: string): "ok" | "partial" | "invalid" => {
    const parsed: unknown = JSON.parse(jsonBytes);
    assertUniqueJsonObjectKeys(jsonBytes);
    const root = validateAtifTrajectory(parsed);

    let verdict: "ok" | "partial" | "invalid" = "invalid";
    const pending: Array<Record<string, unknown>> = [root];
    while (pending.length > 0) {
        const trace = pending.pop();
        if (!trace) continue;
        const extra = assertOptionalRecord(trace.extra, "extra");
        if ((extra?.partial ?? false) !== false) {
            verdict = "partial";
            break;
        }
        if (Array.isArray(trace.subagent_trajectories)) {
            for (const sub of trace.subagent_trajectories) {
                pending.push(sub as Record<string, unknown>);
            }
        }
    }
    if (verdict !== "partial") {
        for (const rawStep of root.steps as Array<Record<string, unknown>>) {
            if (rawStep.source !== "agent") continue;
            const calls = Array.isArray(rawStep.tool_calls) ? rawStep.tool_calls : [];
            const reasoning = typeof rawStep.reasoning_content === "string" ? rawStep.reasoning_content.trim() : "";
            const message = typeof rawStep.message === "string" ? rawStep.message.trim() : "";
            if (calls.length > 0 || reasoning.length > 0 || message.length > 0) {
                verdict = "ok";
                break;
            }
        }
    }

    if (HARBOR_PYTHON !== null) {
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
        assert.equal(out, verdict, "Harbor Pydantic verdict must match pure-TypeScript ATIF validator");
    }

    return verdict;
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
                    status: 102,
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
            packets: new Map([
                [
                    101,
                    {
                        assistant: {
                            content: 'plurnk.read({"path":"calc.py"}) // inspect calc.py',
                            reasoning: null,
                        },
                        assistantRaw: null,
                        attributions: [],
                        attachments: [],
                        weight: 100,
                        budget: 32768,
                        slot: () => "",
                        messages: () => [],
                    },
                ],
            ]),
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
    assert.equal(agentStep1.message, "", "tool-call turn must not echo ops:// program text into step.message");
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
    const bareSub = trajectory.subagent_trajectories?.find((s) => s.trajectory_id === "bare-1006");
    assert.ok(bareSub);
    assert.equal(bareSub.steps[0]?.reasoning_effort, undefined);
    assert.equal(bareSub.steps[1]?.reasoning_effort, "high");

    // FinalMetrics rolls up own + subagent tokens and cost symmetrically while preserving own_* and subagent_* breakdowns
    assert.equal(trajectory.final_metrics?.total_prompt_tokens, 2500);
    assert.equal(trajectory.final_metrics?.total_completion_tokens, 570);
    assert.equal(trajectory.final_metrics?.total_cached_tokens, 1800);
    assert.equal(trajectory.final_metrics?.total_steps, 4);
    assert.ok(Math.abs((trajectory.final_metrics?.total_cost_usd ?? 0) - 0.047) < 1e-9);
    assert.equal(trajectory.final_metrics?.extra?.subagent_count, 2);
    assert.equal(trajectory.final_metrics?.extra?.own_prompt_tokens, 2100);
    assert.equal(trajectory.final_metrics?.extra?.own_completion_tokens, 450);
    assert.equal(trajectory.final_metrics?.extra?.own_cached_tokens, 1800);
    assert.ok(Math.abs((Number(trajectory.final_metrics?.extra?.own_cost_usd) || 0) - 0.04) < 1e-9);
    assert.equal(trajectory.final_metrics?.extra?.subagent_prompt_tokens, 400);
    assert.equal(trajectory.final_metrics?.extra?.subagent_completion_tokens, 120);
    assert.equal(trajectory.final_metrics?.extra?.subagent_cached_tokens, 0);
    assert.ok(Math.abs((Number(trajectory.final_metrics?.extra?.subagent_cost_usd) || 0) - 0.007) < 1e-9);
    assert.equal(trajectory.agent.tool_definitions, undefined);

    const serialized = Atif.stringify(trajectory);
    assert.equal(validateWithHarborAndHlb(serialized), "ok");
});

test("{§atif-trajectory-export}: settled cancelled/failed Turn-1 subagents without agent output stay extra.partial=false while unsettled subagents mark root partial", () => {
    const cancelledTreeEvidence = makeEvidence({
        workspaces: [{ id: 1, name: "cancel-ws" }],
        sessions: [
            { id: 1, workspace_id: 1, name: "root", provider_identity: "1111", owner: "_plurnk", origin: "model", parent_session_id: null },
            { id: 2, workspace_id: 1, name: "cancelled-child", provider_identity: "2222", owner: "_plurnk", origin: "model", parent_session_id: 1 },
            { id: 3, workspace_id: 1, name: "unused-child", provider_identity: "3333", owner: "_plurnk", origin: "model", parent_session_id: 1 },
        ],
        loops: [
            {
                id: 10,
                session_id: 1,
                sequence: 1,
                status: 499,
                prompt: "Decode image",
                terminated_by: "cancel",
                terminal_result: null,
                claimed_at: "2026-12-29T12:00:00.000Z",
                terminated_at: "2026-12-29T12:05:00.000Z",
            },
            {
                id: 20,
                session_id: 2,
                sequence: 1,
                status: 499,
                prompt: "Run glyph OCR",
                terminated_by: "cancel",
                terminal_result: null,
                claimed_at: "2026-12-29T12:01:00.000Z",
                terminated_at: "2026-12-29T12:05:00.000Z",
            },
        ],
        turns: [
            {
                id: 101,
                loop_id: 10,
                sequence: 1,
                kind: "inference",
                producer: "model",
                model: "test/model",
                status: 202,
                finish_reason: "tool_calls",
                timestamp: "2026-12-29T12:00:01.000Z",
                completed_at: "2026-12-29T12:01:00.000Z",
                has_packet: 0,
                has_reasoning: 0,
                meta: null,
                program: null,
                packetEchoes: 0,
            },
            {
                id: 201,
                loop_id: 20,
                sequence: 1,
                kind: "inference",
                producer: "model",
                model: "test/model",
                status: 499,
                finish_reason: null,
                timestamp: "2026-12-29T12:01:01.000Z",
                completed_at: "2026-12-29T12:05:00.000Z",
                has_packet: 0,
                has_reasoning: 0,
                meta: null,
                program: null,
                packetEchoes: 0,
            },
        ],
        logEntries: [
            {
                id: 1,
                session_id: 1,
                loop_id: 10,
                turn_id: 101,
                sequence: 1,
                origin: "_plurnk",
                source: "acp://operator",
                op: "send",
                scheme: "session",
                hostname: "root",
                port: null,
                pathname: null,
                query: null,
                fragment: null,
                target: "session://root",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                mimetype_rx: "application/json",
                body: "Decode image",
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
                attrs: JSON.stringify({ kind: "message" }),
                rx: JSON.stringify({ status: 200 }),
                at: "2026-12-29T12:00:01.000Z",
                model_call_id: null,
            },
            {
                id: 2,
                session_id: 1,
                loop_id: 10,
                turn_id: 101,
                sequence: 2,
                origin: "model",
                source: null,
                op: "work",
                scheme: "session",
                hostname: "cancelled-child",
                port: null,
                pathname: null,
                query: null,
                fragment: null,
                target: "session://cancelled-child",
                status_rx: 202,
                state: "resolved",
                outcome: null,
                mimetype_rx: "application/json",
                body: "Run glyph OCR",
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
                attrs: JSON.stringify({ session: "cancelled-child" }),
                rx: JSON.stringify({ status: 202 }),
                at: "2026-12-29T12:01:00.000Z",
                model_call_id: null,
            },
        ],
    });

    const settledCancelledTrace = Atif.project(cancelledTreeEvidence);
    assert.equal(settledCancelledTrace.extra?.partial, false);
    assert.equal(settledCancelledTrace.subagent_trajectories?.length, 2);
    for (const sub of settledCancelledTrace.subagent_trajectories ?? []) {
        assert.equal(sub.extra?.partial, false, `settled subagent ${String(sub.trajectory_id)} must not report partial`);
    }
    assert.equal(validateWithHarborAndHlb(Atif.stringify(settledCancelledTrace)), "ok");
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

    const digestPkg: unknown = createRequire(import.meta.url)("../package.json");
    assert.ok(typeof digestPkg === "object" && digestPkg !== null && "version" in digestPkg);
    const partialTrace = Atif.project(partialEvidence);
    assert.equal(partialTrace.agent.version, digestPkg.version);
    assert.equal(partialTrace.extra?.partial, true);
    assert.equal(partialTrace.steps.length, 1);
    assert.equal(partialTrace.steps[0]?.source, "user");
    assert.equal(partialTrace.steps[0]?.message, "Long running task interrupted mid-turn");
    assert.equal(validateWithHarborAndHlb(Atif.stringify(partialTrace)), "partial");
    assert.equal(
        validateWithHarborAndHlb(Atif.stringify({ ...partialTrace, extra: { ...partialTrace.extra, partial: false } })),
        "invalid",
    );
    assert.throws(() => validateWithHarborAndHlb('{"a":1,"a":2}'), /Duplicate JSON field/u);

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

test("{§atif-trajectory-export} {§digest-evidence-reader}: Atif.project and Share.atif populate OpenAI tool_definitions from materialized mcp:/// entries, align nested FinalMetrics, and attach bare reasoning_effort and proposal metadata", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-atif-tools-proposal-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const dbPath = join(root, "materialized.db");
    {
        using _db = new SqlRiteSync({ path: dbPath, dir: [] });
    }
    // Also populate real `entries` + `entry_channels` tables via SqlRiteCore for `Share.atif` snapshot testing.
    const SqlRiteCore = (await import("@possumtech/sqlrite/core")).default;
    {
        using sqliteDb = SqlRiteCore.openDb({ path: dbPath });
        sqliteDb.exec(`
            CREATE TABLE entries (
                id INTEGER PRIMARY KEY,
                workspace_id INTEGER NOT NULL,
                scheme TEXT NOT NULL,
                authority TEXT NOT NULL,
                pathname TEXT NOT NULL,
                output INTEGER NOT NULL
            );
            CREATE TABLE entry_channels (
                entry_id INTEGER NOT NULL,
                name TEXT NOT NULL,
                content TEXT
            );
        `);
        const insertEntry = sqliteDb.prepare(
            "INSERT INTO entries (id, workspace_id, scheme, authority, pathname, output) VALUES (:id, :ws, :scheme, '', :pathname, 0)",
        );
        const insertChannel = sqliteDb.prepare(
            "INSERT INTO entry_channels (entry_id, name, content) VALUES (:id, 'body', :content)",
        );
        insertEntry.run({ id: 1, ws: 1, scheme: "mcp", pathname: "/plurnk/edit.json" });
        insertChannel.run({
            id: 1,
            content: JSON.stringify({
                title: "plurnk: edit",
                description: "Create or edit a file or entry.",
                type: "object",
                properties: {
                    path: { type: "string" },
                    text: { type: "string" },
                },
                required: ["path"],
                additionalProperties: false,
                annotations: { destructiveHint: false },
            }),
        });
        insertEntry.run({ id: 2, ws: 1, scheme: "mcp", pathname: "/gitea/issue%2Fread.json" });
        insertChannel.run({
            id: 2,
            content: JSON.stringify({
                title: "gitea: issue/read",
                description: "Read a Forge issue.",
                type: "object",
                properties: {
                    issue_number: { type: "integer" },
                },
                required: ["issue_number"],
                outputSchema: { type: "object" },
            }),
        });
        insertEntry.run({ id: 3, ws: 1, scheme: "mcp", pathname: "/plurnk/unused.json" });
        insertChannel.run({
            id: 3,
            content: JSON.stringify({
                title: "plurnk: unused",
                description: "Never called in this trajectory.",
                type: "object",
                properties: {},
            }),
        });
        insertEntry.run({ id: 4, ws: 1, scheme: "mcp", pathname: "/catalogsrv.json" });
        insertChannel.run({
            id: 4,
            content: JSON.stringify({
                tools: [
                    {
                        name: "lookup",
                        description: "Catalog fallback tool.",
                        inputSchema: {
                            type: "object",
                            properties: { q: { type: "string" } },
                            required: ["q"],
                        },
                    },
                ],
            }),
        });
    }

    const baseRows: Partial<EvidenceRows> = {
        workspaces: [{ id: 1, name: "ws" }],
        sessions: [
            { id: 10, workspace_id: 1, name: "lead", provider_identity: "lead-run", owner: "acp://op", origin: "model", parent_session_id: null },
            { id: 11, workspace_id: 1, name: "worker", provider_identity: "worker-run", owner: "_plurnk", origin: "model", parent_session_id: 10 },
        ],
        loops: [
            {
                id: 100,
                session_id: 10,
                sequence: 1,
                status: 200,
                prompt: "Review and patch issue #42",
                effort: "xhigh",
                terminated_by: null,
                terminal_result: JSON.stringify({ status: 200 }),
                claimed_at: "2026-12-30T10:00:00.000Z",
                terminated_at: "2026-12-30T10:02:00.000Z",
            },
            {
                id: 110,
                session_id: 11,
                sequence: 1,
                status: 200,
                prompt: "Run bare check",
                effort: null,
                terminated_by: null,
                terminal_result: JSON.stringify({ status: 200 }),
                claimed_at: "2026-12-30T10:00:20.000Z",
                terminated_at: "2026-12-30T10:01:00.000Z",
            },
        ],
        turns: [
            {
                id: 1001,
                loop_id: 100,
                sequence: 1,
                producer: "model",
                kind: "inference",
                status: 200,
                timestamp: "2026-12-30T10:00:01.000Z",
                completed_at: "2026-12-30T10:01:55.000Z",
                has_packet: 0,
                has_reasoning: 0,
                finish_reason: "stop",
                model: "openai/gpt-5.4",
                meta: null,
                program: null,
                packetEchoes: 0,
            },
            {
                id: 1101,
                loop_id: 110,
                sequence: 1,
                producer: "model",
                kind: "inference",
                status: 200,
                timestamp: "2026-12-30T10:00:21.000Z",
                completed_at: "2026-12-30T10:00:55.000Z",
                has_packet: 0,
                has_reasoning: 0,
                finish_reason: "stop",
                model: "openai/gpt-5.4-mini",
                meta: null,
                program: null,
                packetEchoes: 0,
            },
        ],
        modelCalls: [
            {
                id: 901,
                workspace_id: 1,
                turn_id: 1001,
                sequence: 1,
                kind: "emission",
                state: "response",
                failure: null,
                capacity: null,
                attributions: "[]",
                finish_reason: "stop",
                model: "openai/gpt-5.4",
                request_model: "openai/gpt-5.4",
                response_model: "openai/gpt-5.4",
                timestamp: "2026-12-30T10:00:02.000Z",
                completed_at: "2026-12-30T10:00:10.000Z",
                turn_attempt_id: 1,
                accepted: 1,
                parse_errors: "[]",
                log_entry_id: null,
            },
            {
                id: 902,
                workspace_id: 1,
                turn_id: 1101,
                sequence: 1,
                kind: "emission",
                state: "response",
                failure: null,
                capacity: null,
                attributions: "[]",
                finish_reason: "stop",
                model: "openai/gpt-5.4-mini",
                request_model: "openai/gpt-5.4-mini",
                response_model: "openai/gpt-5.4-mini",
                timestamp: "2026-12-30T10:00:22.000Z",
                completed_at: "2026-12-30T10:00:28.000Z",
                turn_attempt_id: 2,
                accepted: 1,
                parse_errors: "[]",
                log_entry_id: null,
            },
            {
                id: 903,
                workspace_id: 1,
                turn_id: 1101,
                sequence: 2,
                kind: "bare",
                state: "response",
                failure: null,
                capacity: null,
                attributions: "[]",
                finish_reason: "stop",
                model: "openai/gpt-5.4-mini",
                request_model: "openai/gpt-5.4-mini",
                response_model: "openai/gpt-5.4-mini",
                timestamp: "2026-12-30T10:00:30.000Z",
                completed_at: "2026-12-30T10:00:35.000Z",
                turn_attempt_id: null,
                accepted: null,
                parse_errors: null,
                log_entry_id: 3006,
            },
        ],
        providerRequests: [
            {
                id: 1,
                inference_call_id: 901,
                turn_attempt_id: 1,
                kind: "emission",
                turn_id: 1001,
                loop_id: 100,
                session_id: 10,
                workspace_id: 1,
                sequence: 1,
                provider: "openai",
                model: "gpt-5.4",
                state: "settled",
                outcome: "response",
                status: 200,
                usage_input: 500,
                usage_output: 120,
                usage_total: 620,
                usage_input_no_cache: 100,
                usage_input_cache_read: 400,
                usage_input_cache_write: 0,
                usage_output_text: 120,
                usage_output_reasoning: 0,
                cost_kind: "charged",
                cost_amount: "0.01",
                cost_currency: "USD",
                cost_usd_equivalent: "0.01",
                cost_source: "provider",
                cost_reason: null,
                started_at: "2026-12-30T10:00:02.000Z",
                completed_at: "2026-12-30T10:00:10.000Z",
                accounting: {
                    provider: "openai",
                    model: "gpt-5.4",
                    outcome: "response",
                    status: 200,
                    usage: {
                        inputTokens: 500,
                        outputTokens: 120,
                        totalTokens: 620,
                        inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 400, cacheWriteTokens: 0 },
                    },
                    cost: { kind: "charged", amount: { amount: "0.01", currency: "USD" }, usdEquivalent: "0.01", source: "provider" },
                },
            },
            {
                id: 2,
                inference_call_id: 902,
                turn_attempt_id: 2,
                kind: "emission",
                turn_id: 1101,
                loop_id: 110,
                session_id: 11,
                workspace_id: 1,
                sequence: 1,
                provider: "openai",
                model: "gpt-5.4-mini",
                state: "settled",
                outcome: "response",
                status: 200,
                usage_input: 200,
                usage_output: 60,
                usage_total: 260,
                usage_input_no_cache: 50,
                usage_input_cache_read: 150,
                usage_input_cache_write: 0,
                usage_output_text: 60,
                usage_output_reasoning: 0,
                cost_kind: "charged",
                cost_amount: "0.003",
                cost_currency: "USD",
                cost_usd_equivalent: "0.003",
                cost_source: "provider",
                cost_reason: null,
                started_at: "2026-12-30T10:00:22.000Z",
                completed_at: "2026-12-30T10:00:28.000Z",
                accounting: {
                    provider: "openai",
                    model: "gpt-5.4-mini",
                    outcome: "response",
                    status: 200,
                    usage: {
                        inputTokens: 200,
                        outputTokens: 60,
                        totalTokens: 260,
                        inputTokenDetails: { noCacheTokens: 50, cacheReadTokens: 150, cacheWriteTokens: 0 },
                    },
                    cost: { kind: "charged", amount: { amount: "0.003", currency: "USD" }, usdEquivalent: "0.003", source: "provider" },
                },
            },
            {
                id: 3,
                inference_call_id: 903,
                turn_attempt_id: null,
                kind: "bare",
                turn_id: 1101,
                loop_id: 110,
                session_id: 11,
                workspace_id: 1,
                sequence: 2,
                provider: "openai",
                model: "gpt-5.4-mini",
                state: "settled",
                outcome: "response",
                status: 200,
                usage_input: 80,
                usage_output: 25,
                usage_total: 105,
                usage_input_no_cache: 30,
                usage_input_cache_read: 50,
                usage_input_cache_write: 0,
                usage_output_text: 25,
                usage_output_reasoning: 0,
                cost_kind: "charged",
                cost_amount: "0.001",
                cost_currency: "USD",
                cost_usd_equivalent: "0.001",
                cost_source: "provider",
                cost_reason: null,
                started_at: "2026-12-30T10:00:30.000Z",
                completed_at: "2026-12-30T10:00:35.000Z",
                accounting: {
                    provider: "openai",
                    model: "gpt-5.4-mini",
                    outcome: "response",
                    status: 200,
                    usage: {
                        inputTokens: 80,
                        outputTokens: 25,
                        totalTokens: 105,
                        inputTokenDetails: { noCacheTokens: 30, cacheReadTokens: 50, cacheWriteTokens: 0 },
                    },
                    cost: { kind: "charged", amount: { amount: "0.001", currency: "USD" }, usdEquivalent: "0.001", source: "provider" },
                },
            },
        ],
        logEntries: [
            {
                id: 3001,
                session_id: 10,
                loop_id: 100,
                turn_id: 1001,
                sequence: 1,
                at: "2026-12-30T10:00:11.000Z",
                origin: "model",
                source: null,
                model_call_id: null,
                attrs: "{}",
                op: "gitea",
                scheme: null,
                hostname: null,
                port: null,
                pathname: "/issue/read",
                query: null,
                fragment: null,
                target: "issue/read",
                rx: JSON.stringify({ status: 200, content: '{"number":42}' }),
                mimetype_rx: "application/json",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                body: '{"number":42}',
                toolCall: { server: "gitea", tool: "issue/read", aside: "read issue", arguments: { issue_number: 42 } },
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
            {
                id: 3002,
                session_id: 10,
                loop_id: 100,
                turn_id: 1001,
                sequence: 2,
                at: "2026-12-30T10:00:15.000Z",
                origin: "model",
                source: null,
                model_call_id: null,
                attrs: JSON.stringify({ session: "worker" }),
                op: "work",
                scheme: "session",
                hostname: "worker",
                port: null,
                pathname: null,
                query: null,
                fragment: null,
                target: "session://worker",
                rx: JSON.stringify({ status: 200 }),
                mimetype_rx: "application/json",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                body: "Run bare check",
                toolCall: { server: "plurnk", tool: "work", aside: "spawn worker", arguments: { target: "session://worker", text: "Run bare check" } },
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
            {
                id: 3003,
                session_id: 10,
                loop_id: 100,
                turn_id: 1001,
                sequence: 3,
                at: "2026-12-30T10:01:20.000Z",
                origin: "model",
                source: null,
                model_call_id: null,
                attrs: "{}",
                op: "edit",
                scheme: "file",
                hostname: null,
                port: null,
                pathname: "/repo/fix.ts",
                query: null,
                fragment: null,
                target: "fix.ts",
                rx: JSON.stringify({ status: 200 }),
                mimetype_rx: "application/json",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                body: "export const fixed = true;\n",
                toolCall: { server: "plurnk", tool: "edit", aside: "apply fix", arguments: { path: "fix.ts", text: "export const fixed = true;\n" } },
                proposalDecision: {
                    decision: "accept",
                    resolver: "acp://operator",
                    body: "export const fixed = 42;\n",
                    outcome: "allow_once",
                    decided_at: "2026-12-30 10:01:19",
                },
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
            {
                id: 3004,
                session_id: 10,
                loop_id: 100,
                turn_id: 1001,
                sequence: 4,
                at: "2026-12-30T10:01:30.000Z",
                origin: "model",
                source: null,
                model_call_id: null,
                attrs: "{}",
                op: "catalogsrv",
                scheme: null,
                hostname: null,
                port: null,
                pathname: "/lookup",
                query: null,
                fragment: null,
                target: "lookup",
                rx: JSON.stringify({
                    status: 403,
                    problem: {
                        type: "https://problems.plurnk.xyz/proposal/rejected",
                        title: "Proposal rejected",
                        status: 403,
                        detail: "Proposal rejected by operator.",
                    },
                }),
                mimetype_rx: "application/json",
                status_rx: 403,
                state: "resolved",
                outcome: null,
                toolCall: { server: "catalogsrv", tool: "lookup", aside: "query catalog", arguments: { q: "test" } },
                proposalDecision: {
                    decision: "reject",
                    resolver: "acp://operator",
                    body: null,
                    outcome: null,
                    decided_at: "2026-12-30T10:01:29.000Z",
                },
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
            // Materialized mcp:/// schema read via logEntries fallback in child session (`plurnk/done.json`)
            {
                id: 3005,
                session_id: 11,
                loop_id: 110,
                turn_id: 1101,
                sequence: 1,
                at: "2026-12-30T10:00:25.000Z",
                origin: "_plurnk",
                source: null,
                model_call_id: null,
                attrs: JSON.stringify({ kind: "entry_materialized" }),
                op: "edit",
                scheme: "mcp",
                hostname: "",
                port: null,
                pathname: "/plurnk/done.json",
                query: null,
                fragment: null,
                target: "mcp:///plurnk/done.json",
                rx: JSON.stringify({ status: 200 }),
                mimetype_rx: "application/json",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                body: JSON.stringify({
                    title: "plurnk: done",
                    description: "Conclude the current loop.",
                    type: "object",
                    properties: { text: { type: "string" } },
                }),
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
            {
                id: 3006,
                session_id: 11,
                loop_id: 110,
                turn_id: 1101,
                sequence: 2,
                at: "2026-12-30T10:00:30.000Z",
                origin: "model",
                source: null,
                model_call_id: 903,
                attrs: JSON.stringify({ effort: "low" }),
                op: "bare",
                scheme: null,
                hostname: null,
                port: null,
                pathname: null,
                query: null,
                fragment: null,
                target: null,
                rx: JSON.stringify({ status: 200, content: "bare ok" }),
                mimetype_rx: "application/json",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                body: "bare ok",
                toolCall: { server: "plurnk", tool: "bare", aside: "check", arguments: { text: "verify" } },
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
            {
                id: 3007,
                session_id: 11,
                loop_id: 110,
                turn_id: 1101,
                sequence: 3,
                at: "2026-12-30T10:00:40.000Z",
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
                rx: JSON.stringify({ status: 200, repliedTo: ["message://worker/m1"] }),
                mimetype_rx: "application/json",
                status_rx: 200,
                state: "resolved",
                outcome: null,
                body: "Worker verified.",
                toolCall: { server: "plurnk", tool: "done", aside: "finish", arguments: { text: "Worker verified." } },
                initial_folded: "[]",
                projection_active: 1,
                projection_folded: "[]",
            },
        ],
    };

    const outPath = join(root, "exported-trajectory.json");
    const { trajectory } = Share.atif({
        openEvidence: () => makeEvidence(baseRows),
        dbPath,
        dest: outPath,
        agentVersion: "14.10.0",
    });

    const serialized = await readFile(outPath, "utf8");
    assert.equal(validateWithHarborAndHlb(serialized), "ok");

    // 1. Root `agent.tool_definitions` includes only called tools with materialized `mcp:///` definitions, sorted by name.
    assert.deepEqual(
        trajectory.agent.tool_definitions?.map((d) => d.function.name),
        ["catalogsrv.lookup", "gitea.issue/read", "plurnk.edit"],
    );
    const editDef = trajectory.agent.tool_definitions?.find((d) => d.function.name === "plurnk.edit");
    assert.deepEqual(editDef, {
        type: "function",
        function: {
            name: "plurnk.edit",
            description: "Create or edit a file or entry.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string" },
                    text: { type: "string" },
                },
                required: ["path"],
                additionalProperties: false,
            },
        },
    });

    // Child `worker` trajectory gets `plurnk.done` from materialized `logEntries` fallback; grandchild `bare` omits `tool_definitions`.
    const workerSub = trajectory.subagent_trajectories?.find((s) => s.trajectory_id === "session-11-worker");
    assert.ok(workerSub);
    assert.deepEqual(
        workerSub.agent.tool_definitions?.map((d) => d.function.name),
        ["plurnk.done"],
    );
    const bareGrandchild = workerSub.subagent_trajectories?.find((s) => s.trajectory_id === "bare-3006");
    assert.ok(bareGrandchild);
    assert.equal(bareGrandchild.agent.tool_definitions, undefined);

    // 2. `bare` step propagates explicit `attrs.effort` (`"low"`) even when parent loop effort is `null`.
    assert.equal(bareGrandchild.steps[1]?.reasoning_effort, "low");
    assert.equal(bareGrandchild.final_metrics?.extra?.own_prompt_tokens, 80);
    assert.equal(bareGrandchild.final_metrics?.extra?.own_cached_tokens, 50);
    assert.equal(bareGrandchild.final_metrics?.extra?.own_completion_tokens, 25);
    assert.equal(bareGrandchild.final_metrics?.extra?.own_cost_usd, 0.001);

    // 3. Settled proposal review metadata is attached on `ObservationResult.extra.proposal`.
    const rootObs = trajectory.steps[0]?.observation?.results ?? [];
    const editObs = rootObs.find((r) => r.extra?.log_entry_id === 3003);
    assert.deepEqual(editObs?.extra?.proposal, {
        decision: "accept",
        resolver: "acp://operator",
        decided_at: "2026-12-30T10:01:19Z",
        body_overridden: true,
        body: "export const fixed = 42;\n",
        outcome: "allow_once",
    });
    const rejectedObs = rootObs.find((r) => r.extra?.log_entry_id === 3004);
    assert.deepEqual(rejectedObs?.extra?.proposal, {
        decision: "reject",
        resolver: "acp://operator",
        decided_at: "2026-12-30T10:01:29.000Z",
        body_overridden: false,
    });

    // 4. 3-level nested FinalMetrics rollup (`lead` 500 + `worker` 200 + `bare` 80 = 780) agrees with recursive step summing without double-counting.
    assert.equal(workerSub.final_metrics?.total_prompt_tokens, 280);
    assert.equal(workerSub.final_metrics?.total_cached_tokens, 200);
    assert.equal(workerSub.final_metrics?.total_completion_tokens, 85);
    assert.ok(Math.abs((workerSub.final_metrics?.total_cost_usd ?? 0) - 0.004) < 1e-9);
    assert.equal(workerSub.final_metrics?.extra?.own_prompt_tokens, 200);
    assert.equal(workerSub.final_metrics?.extra?.subagent_prompt_tokens, 80);

    assert.equal(trajectory.final_metrics?.total_prompt_tokens, 780);
    assert.equal(trajectory.final_metrics?.total_cached_tokens, 600);
    assert.equal(trajectory.final_metrics?.total_completion_tokens, 205);
    assert.ok(Math.abs((trajectory.final_metrics?.total_cost_usd ?? 0) - 0.014) < 1e-9);
    assert.equal(trajectory.final_metrics?.extra?.own_prompt_tokens, 500);
    assert.equal(trajectory.final_metrics?.extra?.own_cached_tokens, 400);
    assert.equal(trajectory.final_metrics?.extra?.own_completion_tokens, 120);
    assert.equal(trajectory.final_metrics?.extra?.subagent_prompt_tokens, 280);
    assert.equal(trajectory.final_metrics?.extra?.subagent_cached_tokens, 200);
    assert.equal(trajectory.final_metrics?.extra?.subagent_completion_tokens, 85);

    const sumStepsRecursively = (node: typeof trajectory): { prompt: number; cached: number; completion: number } => {
        let prompt = 0;
        let cached = 0;
        let completion = 0;
        for (const step of node.steps) {
            prompt += step.metrics?.prompt_tokens ?? 0;
            cached += step.metrics?.cached_tokens ?? 0;
            completion += step.metrics?.completion_tokens ?? 0;
        }
        for (const sub of node.subagent_trajectories ?? []) {
            const child = sumStepsRecursively(sub);
            prompt += child.prompt;
            cached += child.cached;
            completion += child.completion;
        }
        return { prompt, cached, completion };
    };
    assert.deepEqual(sumStepsRecursively(trajectory), {
        prompt: trajectory.final_metrics?.total_prompt_tokens,
        cached: trajectory.final_metrics?.total_cached_tokens,
        completion: trajectory.final_metrics?.total_completion_tokens,
    });
});
