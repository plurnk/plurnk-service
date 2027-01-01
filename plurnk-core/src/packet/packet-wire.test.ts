import test, { describe } from "node:test";
import assert from "node:assert/strict";
import PacketWire, { type LogEntryView } from "./packet-wire.ts";
import { type RequestPacket } from "./StoredPacket.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveInjectPath } from "./packet-inject.ts";
import { parseLogRecords } from "../../test/LogRecords.ts";
import { contentWeight } from "../sql/content-weight.ts";
import ByteView from "../content/byte-view.ts";
import { NOTICE_RESERVE } from "./ContextFit.ts";

import ReadResolve from "../content/read-resolve.ts";
import LogVisibility from "../content/LogVisibility.ts";
import { Validator } from "@plurnk/plurnk-contracts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes";
import { editReceipt as buildEditReceipt, projectEditReceipt } from "../content/edit-receipt.ts";
describe("packet-wire", () => {
test("{§packet-assembly}: retained user-role evidence keeps its original envelope", () => {
    const content = "await plurnk.edit({\"path\":\"a.md\",\"content\":\"Full replacement.\"});\n\nawait plurnk.note({\"text\":\"A remembered observation.\"});";
    const packet: RequestPacket = { weight: 0, attributions: [], sections: [
        { name: "definition", slot: "system", header: null, content: "The language", weight: 0 },
        { name: "log", slot: "user", header: "Log", content: "### log:///1/2/1/emission · 24", weight: 0 },
        { name: "session", slot: "user", header: "Session", content: "Current context", weight: 0 },
        { name: "emission-history", slot: "user", header: "Previous Emission", content, weight: 0 },
    ] };
    assert.deepEqual(PacketWire.packetToWireMessages(packet), [
        { role: "system", content: "The language" },
        { role: "user", content: `## Log\n\n### log:///1/2/1/emission · 24\n\n## Session\n\nCurrent context\n\n## Previous Emission\n\n${content}` },
    ]);
});

test("{§packet-assembly}: historical whole-log and assistant-tail sections keep their recorded placement", () => {
    const content = "await plurnk.edit({\"path\":\"a.md\",\"content\":\"Full replacement.\\nNested example.\"});\n\nawait plurnk.note({\"text\":\"Memory.\"});";
    const log = "### log:///1/2/1/read · 24\n1: ## Session\n2: ## Previous Emission";
    const packet: RequestPacket = { weight: 0, attributions: [], sections: [
        { name: "definition", slot: "system", header: null, content: "The language", weight: 0 },
        { name: "log", slot: "user", header: "Log", content: log, weight: 0 },
        { name: "emission-history", slot: "assistant", header: null, content, weight: 0 },
        { name: "session", slot: "user", header: "Session", content: '{"turn":3}', weight: 0 },
        { name: "work", slot: "user", header: "Open Work", content: '{"sessions":[],"streams":[],"messages":[]}', weight: 0 },
    ] };
    assert.deepEqual(PacketWire.packetToWireMessages(packet), [
        { role: "system", content: "The language" },
        { role: "user", content: `## Log\n\n${log}` },
        { role: "assistant", content },
        { role: "user", content: '## Session\n{"turn":3}\n\n## Open Work\n{"sessions":[],"streams":[],"messages":[]}' },
    ], "roles and boundaries come from sections, never headings inside source text");
});

test("{§emission-history}: an empty stored section emits no heading, placeholder or assistant message", () => {
    const packet: RequestPacket = { weight: 0, attributions: [], sections: [
        { name: "definition", slot: "system", header: null, content: "The language", weight: 0 },
        { name: "log", slot: "user", header: "Log", content: "retained log", weight: 0 },
        { name: "emission-history", slot: "assistant", header: null, content: "", weight: 0 },
        { name: "work", slot: "user", header: "Open Work", content: '{"sessions":[],"streams":[],"messages":[]}', weight: 0 },
    ] };
    assert.deepEqual(PacketWire.packetToWireMessages(packet), [
        { role: "system", content: "The language" },
        { role: "user", content: '## Log\n\nretained log\n\n## Open Work\n{"sessions":[],"streams":[],"messages":[]}' },
    ]);
});

test("{§packet}: structured section content directly follows its heading, including Members", () => {
    for (const header of ["Notices", "Open Work"]) {
        assert.equal(PacketWire.renderSection({ header, content: "[]" }), `## ${header}\n[]`);
    }
    const members = PacketWire.renderMembers({
        members: 3,
        rules: 1,
        autoAdd: true,
        rootNonMembers: { files: 2, dirs: 1 },
        git: { branch: "main", ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 },
    });
    assert.equal(
        members,
        '{"members":3,"rules":1,"autoAdd":true,"rootNonMembers":{"files":2,"dirs":1},"git":{"branch":"main","ahead":0,"behind":0,"staged":0,"unstaged":0,"untracked":0}}',
    );
    assert.equal(PacketWire.renderSection({ header: "Members", content: members }), `## Members\n${members}`);
});

test("{§message-arrival}: the operator's message is named for the model; every other sender shows its address", () => {
    const countTokens = (s: string): number => Math.ceil(s.length / 4);
    const arrival = (coordinate: string, source: string | null, selfAddressed = false) => ({
        coordinate, origin: "_plurnk", op: "send", source, target: null, status: 200,
        tx: { body: "Replace the second line." }, rx: { status: 200, resource: `message://w/${coordinate.at(-1)}` },
        folded: [], attrs: { kind: "message", ...(selfAddressed ? { selfAddressed } : {}) },
    });
    const records = parseLogRecords(PacketWire.renderLog([
        arrival("1/2/1", null),
        arrival("1/2/2", "acp://operator/threads/t/messages/m", true),
        arrival("1/2/3", "session://peer"),
    ], countTokens));
    assert.deepEqual(records.map(({ origin, source }) => ({ origin, source })), [
        { origin: "user", source: undefined },
        { origin: "user", source: undefined },
        { origin: undefined, source: "session://peer" },
    ], "left bare, the operator's row reads as the model's own send");
});

test("{§packet}: a peer session's deliverable renders as its first page with the page of the whole named; the character bound cuts a single line exactly", () => {
    const countTokens = (s: string): number => Math.ceil(s.length / 4);
    const lines = Number(process.env.PLURNK_SERVICE_PREVIEW_LINES);
    const chars = Number(process.env.PLURNK_SERVICE_PREVIEW_CHARS);
    const bomb = Array.from({ length: 400 }, (_, i) => `deranged output line ${i + 1}`).join("\n");
    const row = {
        coordinate: "1/2/1", origin: "_plurnk", op: "send", source: "session://comparison-checker",
        target: { scheme: "workspace", username: null, password: null, hostname: null, port: null, pathname: "/comparison-checker", query: null, fragment: null },
        status: 200, rx: bomb, mimetype_rx: "text/markdown", tx: { body: "" }, folded: [], attrs: { kind: "message" },
    };
    const rendered = PacketWire.renderLog([row], countTokens);
    const [projected] = parseLogRecords(rendered);
    assert.match(String(projected?.body), /^ *1:deranged output line 1/m, "the first line is visible");
    assert.doesNotMatch(String(projected?.body), new RegExp(`deranged output line ${lines + 1}$`, "m"), "the page ends where the bound says");
    assert.equal(projected?.preview, `<1,${lines}> of 400 lines`, "{§log-wire-format}: the page of the whole, in the one notation");
    assert.equal(projected?.lines, undefined, "the preview fact replaces the redundant line count");
    const oneLine = PacketWire.renderLog([{ ...row, rx: "x".repeat(20_000) }], countTokens);
    const [single] = parseLogRecords(oneLine);
    assert.equal((String(single?.body).match(/x+/g) ?? []).reduce((n, m) => Math.max(n, m.length), 0), chars, "the character bound cuts a single line");
    assert.equal(single?.preview, `<1,1,1,${chars + 1}> of <1,1,1,20001>`, "the in-line cut is exact and addressable");
});

test("{§packet}: the operator's message and the model's own rows are never paged", () => {
    const countTokens = (s: string): number => Math.ceil(s.length / 4);
    const bomb = Array.from({ length: 400 }, (_, i) => `line ${i + 1}`).join("\n");
    const target = { scheme: "workspace", username: null, password: null, hostname: null, port: null, pathname: "/x", query: null, fragment: null };
    const prompt = { coordinate: "1/2/1", origin: "_plurnk", op: "send", source: "acp://operator/threads/t/messages/m", target, status: 200, rx: bomb, mimetype_rx: "text/markdown", tx: { body: "" }, folded: [], attrs: { kind: "message" } };
    const scheduledPrompt = { coordinate: "1/2/2", origin: "_plurnk", op: "send", source: "schedule://nightly-briefing", target, status: 200, rx: JSON.stringify({ status: 200, resource: "message://main/00" }), mimetype_rx: "application/json", tx: { op: "send", body: { raw: bomb } }, mimetype_tx: "application/json", folded: [], attrs: { kind: "message" } };
    const note = { coordinate: "1/3/1", origin: "model", op: "note", source: null, target: null, status: 200, rx: JSON.stringify({ status: 200 }), mimetype_rx: "application/json", tx: { op: "note", body: bomb }, mimetype_tx: "application/json", folded: [], attrs: {} };
    for (const [row, who] of [
        [prompt, "the operator's message keeps its own rule"],
        [scheduledPrompt, "a scheduled kind=message prompt keeps its whole authored body regardless of source scheme"],
        [note, "a note the model wrote stands whole"],
    ] as const) {
        const [projected] = parseLogRecords(PacketWire.renderLog([row], countTokens));
        assert.match(String(projected?.body), /line 400$/m, who);
        assert.equal(projected?.preview, undefined, who);
        assert.equal(projected?.event, undefined, who);
    }
});

test("{§packet} {§message-arrival}: machine/application kind=event arrivals project event: true and render their BodyPreview first page", () => {
    const countTokens = (s: string): number => Math.ceil(s.length / 4);
    const lines = Number(process.env.PLURNK_SERVICE_PREVIEW_LINES);
    const chars = Number(process.env.PLURNK_SERVICE_PREVIEW_CHARS);
    const bomb = Array.from({ length: 400 }, (_, i) => `event payload line ${i + 1}`).join("\n");
    const row = {
        coordinate: "1/1/1",
        origin: "_plurnk",
        op: "send",
        source: "funishments:///play/deck-1#completed",
        target: null,
        status: 200,
        rx: JSON.stringify({ status: 200, resource: "message://coach/alice_00" }),
        mimetype_rx: "application/json",
        tx: JSON.stringify({ op: "send", body: { raw: bomb } }),
        mimetype_tx: "application/json",
        folded: [],
        attrs: JSON.stringify({
            kind: "message",
            event: true,
            actor: { id: "alice", handle: "alice", name: "Alice" },
        }),
    };
    const [projected] = parseLogRecords(PacketWire.renderLog([row], countTokens));
    assert.equal(projected?.event, true);
    assert.equal(projected?.source, "funishments:///play/deck-1#completed");
    assert.deepEqual(projected?.actor, { id: "alice", handle: "alice", name: "Alice" });
    assert.equal(projected?.resource, "message://coach/alice_00");
    assert.match(String(projected?.body), /^ *1:event payload line 1$/m);
    assert.doesNotMatch(String(projected?.body), new RegExp(`event payload line ${lines + 1}$`, "m"));
    assert.equal(projected?.preview, `<1,${lines}> of 400 lines`);
    assert.equal(projected?.lines, undefined);

    const singleLineRow = {
        ...row,
        tx: JSON.stringify({ op: "send", body: { raw: "e".repeat(20_000) } }),
    };
    const [single] = parseLogRecords(PacketWire.renderLog([singleLineRow], countTokens));
    assert.equal(single?.event, true);
    assert.equal((String(single?.body).match(/e+/g) ?? []).reduce((n, m) => Math.max(n, m.length), 0), chars);
    assert.equal(single?.preview, `<1,1,1,${chars + 1}> of <1,1,1,20001>`);
});

test("{§tokenomics} a small deliverable rides whole — whole-when-small is the common case, untouched", () => {
    const countTokens = (s: string): number => Math.ceil(s.length / 4);
    const row = {
        coordinate: "1/2/1", origin: "_plurnk", op: "send", source: "session://tidy",
        target: { scheme: "workspace", username: null, password: null, hostname: null, port: null, pathname: "/tidy", query: null, fragment: null },
        status: 200, rx: "answer: 42\nnotes: none", mimetype_rx: "text/markdown", tx: { body: "" }, folded: [], attrs: null,
    };
    const rendered = PacketWire.renderLog([row], countTokens);
    assert.ok(rendered.includes("answer: 42") && rendered.includes("notes: none"), "the whole deliverable rides");
    assert.ok(!rendered.includes("\"preview\""), "an in-bounds body has no preview extent");
});

const METADATA_WEIGHT = 308;
const tok = (s: string): number => Math.ceil(s.length / 4);
// The exact names a parsed log record carries: its heading's identity and charge, then its facts.
const facts = (record: Record<string, unknown>): string[] => Object.keys(record).toSorted();

test("{§session-wait-timing}: WAIT receipts expose their effective maximum, not elapsed time or a re-read default", () => {
    for (const seconds of [300, 600, 0.25]) {
        const out = PacketWire.renderLog([{
            coordinate: "1/2/3", op: "wait", status: 202, tx: { body: "" }, attrs: { waiting: seconds },
        }], tok);
        assert.deepEqual(JSON.parse(out.split("\n")[1]), { status: 202, waitSeconds: seconds });
    }
    const idle = PacketWire.renderLog([{
        coordinate: "1/2/3", op: "wait", status: 102, tx: { body: "" }, rx: { detail: "Nothing is in flight. Continuing." },
    }], tok);
    assert.equal(parseLogRecords(idle)[0].waitSeconds, undefined, "an idle wait has no wait duration");
    const zero = PacketWire.renderLog([{
        coordinate: "1/2/3", op: "wait", status: 102, tx: { body: "" }, attrs: { waiting: 0 },
    }], tok);
    assert.equal(parseLogRecords(zero)[0].waitSeconds, 0, "zero explicitly declines parking");
    const receipt = { coordinate: "1/2/3", op: "wait", status: 202, tx: { body: "" } };
    for (const waiting of [-2, "600", null, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.throws(() => PacketWire.renderLog([{ ...receipt, attrs: { waiting } }], tok),
            /A WAIT receipt carries a malformed waiting bound\./u);
    }
});

test("{§read}: READ preserves precise match locations beside whole lines", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/3", op: "read", status: 200,
        target: { scheme: null, pathname: "/example.js" },
        tx: { matcher: { raw: "/foo/" } },
        rx: {
            content: "return foo(input);", startLine: 12, lineOrdinals: [12], matched: 1,
            range: { unit: "line", total: 20, requested: [12, 12], returned: [12, 12] },
            matches: [{ region: { startLine: 12, startColumn: 8, endLine: 12, endColumn: 11 }, matched: "foo" }],
        },
    }], tok);
    assert.deepEqual(JSON.parse(out.split("\n")[1]), {
        matched: 1, matches: [{ region: "<12,8,12,11>" }], range: "<12> of 20 lines",
    });
    assert.match(out, /12:return foo\(input\);/);
});

test("{§read}: match metadata rides whole with its source locations", () => {
    const matches = Array.from({ length: 30 }, (_, index) => ({
        region: { startLine: 1, startColumn: index * 4 + 1, endLine: 1, endColumn: index * 4 + 4 }, matched: "foo",
    }));
    const row = {
        coordinate: "1/2/3", op: "read", status: 200,
        target: { scheme: null, pathname: "/example.js" }, tx: { matcher: { raw: "/foo/" } },
        rx: { content: Array(30).fill("foo").join(" "), startLine: 1, matched: 1, matches },
    };
    const meta = parseLogRecords(PacketWire.renderLog([row], tok))[0];
    assert.deepEqual(meta.matches, matches.map(({ region }) => ({ region: `<1,${region.startColumn},1,${region.endColumn}>` })), "every match location is evidence ({§tokenomics})");
    assert.equal(meta.matchLocationCount, undefined, "every location is shown, so no count summarises what is not");
    assert.deepEqual(row.rx.matches, matches, "the durable evidence stays complete");
});

test("{§read}: curating sparse READ lines also curates their match metadata", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/3", op: "read", status: 200, folded: [[1, 1]],
        target: { scheme: null, pathname: "/example.js" }, tx: { matcher: { raw: "/foo/" } },
        rx: {
            content: "foo();\nfoo();", startLine: 3, lineOrdinals: [3, 7], matched: 2,
            matches: [3, 7].map((line) => ({
                region: { startLine: line, startColumn: 1, endLine: line, endColumn: 4 }, matched: "foo",
            })),
        },
    }], tok);
    assert.deepEqual(parseLogRecords(out)[0].matches, [{ region: "<7,1,7,4>" }]);
    assert.doesNotMatch(out, /3:foo/);
    assert.match(out, /7:foo/);
});

test("{§log-wire-format}: receipt headings carry only identity, resources, patterns and charge", () => {
    const matcher = String.raw`/\bexample\b/i`;
    const out = PacketWire.renderLog([{
        coordinate: "1/2/3", op: "read", status: 200,
        target: { scheme: null, pathname: "/example.md" },
        tx: { lineMarker: { marks: [1, 16] }, matcher: { raw: matcher }, aside: "inspect example" },
        rx: { content: "example", matched: 1, range: { unit: "line", total: 24, requested: [1, 16], returned: [1, 16] } },
    }], tok);
    const [heading, factsLine, body] = out.split("\n");
    assert.equal(heading, `### log:///1/2/3/read (example.md) ${matcher} · ${tok(out)}`);
    assert.deepEqual(JSON.parse(factsLine), { aside: "inspect example", matched: 1, range: "<1,16> of 24 lines" });
    assert.equal(body, "1:example");
    assert.doesNotMatch(out, /^read\b/m, "an observation does not repeat an operation as an instruction");
});

test("{§log-wire-format}: operands and patterns stay on the heading while scope and opaque modifiers stay in JSON", () => {
    const matcher = String.raw`/(alpha|beta) → gamma/`;
    const headers = { "X-Label": "(example.md) → result" };
    const out = PacketWire.renderLog([{
        coordinate: "1/2/4", op: "read", status: 200,
        target: { scheme: null, pathname: "/docs/space (x).md" },
        tx: { lineMarker: { marks: [2, 4] }, headers, matcher: { raw: matcher }, aside: "keep (this) → unchanged" },
    }], tok);
    const [heading, factsLine] = out.split("\n");
    assert.equal(heading, `### log:///1/2/4/read (docs/space (x).md) ${matcher} · ${tok(out)}`);
    assert.deepEqual(JSON.parse(factsLine), { aside: "keep (this) → unchanged", headers, scope: "<2,4>" });

    const pathless = PacketWire.renderLog([{
        coordinate: "1/2/5", op: "find", status: 200,
        tx: { matcher: { raw: matcher }, aside: "no addressed operand" },
    }], tok);
    assert.equal(pathless, `### log:///1/2/5/find ${matcher} · ${tok(pathless)}\n{"aside":"no addressed operand"}`);
});

test("{§log-wire-format}: COPY selections retain their separate patterns, scopes and headers", () => {
    const entry = {
        coordinate: "1/2/6", op: "copy", status: 200,
        tx: {
            source: { target: { scheme: "workspace", pathname: "/notes" }, lineMarker: { marks: [2, 4] }, matcher: { raw: "/keep/" }, headers: { Accept: "text/plain" } },
            destination: { target: { scheme: "workspace", pathname: "/summary" }, lineMarker: { marks: [0] }, headers: { "X-Mode": "append" } },
            aside: "publish\nfindings",
        },
    };
    const before = structuredClone(entry);
    const out = PacketWire.renderLog([entry], tok);
    const [heading, factsLine] = out.split("\n");
    assert.equal(heading, `### log:///1/2/6/copy (workspace:///notes) /keep/ (workspace:///summary) · ${tok(out)}`);
    assert.deepEqual(JSON.parse(factsLine), {
        aside: "publish\nfindings",
        headers: { from: { Accept: "text/plain" }, to: { "X-Mode": "append" } },
        scope: { from: "<2,4>", to: "<0>" },
    });
    assert.equal(out.split("\n").length, 2, "multiline asides cannot create a new record boundary");
    assert.deepEqual(entry, before, "packet rendering leaves the submitted operation intact");
});

test("{§log-wire-format}: rejected inputs stay in JSON and multiline patterns cannot split the heading", () => {
    const pattern = "alpha\nbeta";
    const out = PacketWire.renderLog([{
        coordinate: "1/2/7", op: "read", status: 400,
        target: { scheme: "workspace", pathname: "/notes" },
        tx: { lineMarker: { marks: [1, 2, 3, 4, 5] }, headers: { "X-Trace": "1" }, matcher: { raw: pattern } },
        rx: { problem: { type: "about:blank", status: 400, title: "Invalid scope", detail: "Unsupported scope arity." } },
    }], tok);
    const [heading, factsLine] = out.split("\n");
    assert.equal(heading, `### log:///1/2/7/read (workspace:///notes) ${JSON.stringify(pattern)} · ${tok(out)}`);
    const meta = JSON.parse(factsLine);
    assert.equal(meta.scope, "<1,2,3,4,5>");
    assert.deepEqual(meta.headers, { "X-Trace": "1" });
    assert.equal(meta.problem.detail, "Unsupported scope arity.");
    assert.equal(out.split("\n").length, 2);

    const redactedOut = PacketWire.renderLog([{
        coordinate: "1/2/8", op: "send", status: 200,
        target: { scheme: "message", hostname: "setup", pathname: "/c705cdf0" },
        tx: { headers: { Authorization: "__redacted__" }, body: "Delivered reply." },
        rx: { repliedTo: ["message://setup/c705cdf0"] },
    }], tok);
    const redactedMeta = JSON.parse(redactedOut.split("\n")[1]);
    assert.equal(Object.hasOwn(redactedMeta, "headers"), false, "redacted headers are not rendered in the packet");
});

test("{§log-wire-format}: addressed operands and record identities remain distinct across operation families", async (t) => {
    for (const op of ["read", "find", "edit", "kill", "send", "work", "fork", "bare", "wait", "gitea"]) {
        await t.test(op, () => {
            const address = op === "gitea" ? "list_issues" : "session://reviewer/notes.md";
            const out = PacketWire.renderLog([{
                coordinate: "1/2/3", op, status: 200,
                target: op === "gitea" ? { scheme: null, pathname: address }
                    : { scheme: "session", hostname: "reviewer", pathname: "/notes.md" },
                tx: { aside: "addressed operand", runtime: op, body: null },
            }], tok);
            const [heading] = out.split("\n");
            const row = parseLogRecords(out)[0];
            assert.equal(heading, `### log:///1/2/3/${op} (${address}) · ${tok(out)}`);
            assert.doesNotMatch(out, /→/u, "rendered records carry the operable parenthesized form and no arrow");
            assert.equal(row.aside, "addressed operand");
            assert.doesNotMatch(out, new RegExp(`^${op}\\b`, "m"), "the operation is named only by the record identity");
            assert.equal(row.path, address);
            assert.equal(row.target, undefined);
            assert.equal(row.log, undefined);
        });
    }
    const note = parseLogRecords(PacketWire.renderLog([{
        coordinate: "1/2/4", op: "note", status: 200, target: null, tx: { body: "Retain this." },
    }], tok))[0];
    assert.equal(note.modifiers, undefined, "a pathless operation has no invented heading modifiers");
    assert.equal(note.path, undefined, "a pathless operation does not acquire its own log address as an operand");
});

test("{§log-wire-format}: COPY and MOVE operands do not overwrite the observed actor", () => {
    for (const op of ["copy", "move"]) {
        const metadata = parseLogRecords(PacketWire.renderLog([{
            coordinate: "1/2/3", op, status: 200, origin: "_plurnk", source: "session://child",
            tx: {
                source: { target: { scheme: "session", hostname: "child", pathname: "/notes.md" }, lineMarker: { marks: [2, 3] } },
                destination: { target: { scheme: "workspace", pathname: "/summary.md" }, lineMarker: { marks: [0] } },
                aside: "publish findings",
            },
        }], tok))[0];
        assert.equal(metadata.modifiers, "(session://child/notes.md) (workspace:///summary.md)");
        assert.equal(metadata.from, "session://child/notes.md");
        assert.equal(metadata.to, "workspace:///summary.md");
        assert.deepEqual(metadata.scope, { from: "<2,3>", to: "<0>" });
        assert.equal(metadata.aside, "publish findings");
        assert.equal(metadata.source, "session://child");
        assert.equal(metadata.path, undefined, "two operands are not collapsed into one path");
        assert.equal(metadata.destination, undefined);
    }
});

test("{§log-wire-format}: returned resource addresses remain distinct from authored targets without duplicate stream links", () => {
    const target = { scheme: "session", hostname: "peer", pathname: "" };
    const resource = "message://peer/1";
    const row = {
        coordinate: "1/2/3", op: "send", status: 200,
        target, tx: { body: "Please inspect this." }, rx: { resource },
    };
    const projected = parseLogRecords(PacketWire.renderLog([row], tok))[0];
    assert.equal(projected.resource, resource);
    assert.equal(projected.path, "session://peer");
    assert.equal(typeof projected.body, "string");
    assert.match(String(projected.body), /Please inspect this\./u);
    for (const absent of [undefined, "", "session://peer"]) {
        assert.equal(parseLogRecords(PacketWire.renderLog([{ ...row, rx: { resource: absent } }], tok))[0].resource, undefined);
    }
    const stream = "sh:///abcdef12";
    const execution = { ...row, op: "sh", target: null, attrs: { stream }, rx: { resource: stream } };
    const command = parseLogRecords(PacketWire.renderLog([execution], tok))[0];
    assert.equal(command.stream, stream);
    assert.equal(command.resource, undefined);
});

test("{§log-wire-format}: explicit and automatic READs share one resource-address shape", () => {
    const read = {
        coordinate: "1/2/3", op: "read", status: 200,
        target: { scheme: "gitea", pathname: "/abcd1234" },
        rx: { content: "result", terminal: true, range: { unit: "line", total: 1, requested: [1, 16], returned: [1, 1] } },
    };
    const explicit = parseLogRecords(PacketWire.renderLog([read], tok))[0];
    const automatic = parseLogRecords(PacketWire.renderLog([{ ...read, origin: "_plurnk", attrs: { streamEnd: 6 } }], tok))[0];
    const { origin, tokens: automaticTokens, ...automaticFacts } = automatic;
    const { tokens: explicitTokens, ...explicitFacts } = explicit;
    assert.deepEqual(automaticFacts, explicitFacts);
    assert.equal(automatic.path, "gitea:///abcd1234");
    assert.equal(automatic.source, undefined);
    assert.equal(automatic.stream, undefined);
    assert.equal(origin, "_plurnk");
    assert.ok(automaticTokens > explicitTokens, "the extra producer fact is included in the row charge");
});

test("{§log-wire-format}: delivered attachments keep their resource paths without rewriting delivery evidence", () => {
    const attachments = [{ name: "report.pdf", mediaType: "application/pdf", target: "session://peer/artifacts/report.pdf" }];
    const before = structuredClone(attachments);
    const output = PacketWire.renderLog([{
        coordinate: "1/2/3", op: "send", status: 200,
        target: { scheme: "session", hostname: "peer", pathname: "" },
        tx: { body: "Here is the report." }, rx: { attachments },
    }], tok);
    const metadata = parseLogRecords(output)[0];
    assert.equal(metadata.path, "session://peer");
    assert.deepEqual(metadata.attachments, [{ name: "report.pdf", mediaType: "application/pdf", path: attachments[0].target }]);
    assert.deepEqual(attachments, before, "the durable/exterior attachment descriptor keeps its owning contract");
});

test("{§log-kill-scope}: sparse READ rendering keeps source numbers and matching anchors after further trimming", () => {
    const read = {
        coordinate: "1/1/1", op: "read", origin: "model", status: 200,
        rx: { content: "two\nfour", mimetype: "text/plain", startLine: 2, lineOrdinals: [2, 4] },
        lineAnchors: ["@abcde", "@fghij"], lineNumberWidth: 1,
    };
    const complete = PacketWire.renderLog([read], tok);
    assert.match(complete, /2<@abcde>two\n4<@fghij>four/);
    const trimmed = PacketWire.renderLog([{ ...read, folded: [[1, 1]] }], tok);
    assert.match(trimmed, /4<@fghij>four/);
    assert.doesNotMatch(trimmed, /2:two|3:four/);
    assert.doesNotMatch(complete, /"lineOrdinals"/, "internal coordinate maps do not become packet trivia");
});

test("{§log-kill-scope}: suppressed rows charge only their materialized metadata", () => {
    const entry = {
        coordinate: "1/1/1", op: "read", origin: "model", status: 200,
        initial_folded: [[1, -1]], rx: { content: "one\ntwo\nthree", mimetype: "text/plain", startLine: 1 },
    };
    const whole = parseLogRecords(PacketWire.renderLog([entry], tok))[0];
    const partial = parseLogRecords(PacketWire.renderLog([{ ...entry, folded: [[1, 2]] }], tok))[0];
    const gone = parseLogRecords(PacketWire.renderLog([{ ...entry, folded: [[1, -1]] }], tok))[0];
    for (const row of [whole, partial, gone]) {
        assert.deepEqual(facts(row), ["logPath", "tokens"], "hidden content carries its address and one charge");
        assert.ok(row.tokens > 0);
    }
    assert.equal(whole.tokens, tok(PacketWire.renderLog([entry], tok)), "metadata charge is exact");
    assert.equal(whole.body, undefined);
    assert.equal(partial.body, undefined);
    assert.equal(gone.body, undefined);
});
const revision = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const receipt = (context: string, requested = "<2>") => ({
    revision,
    unit: "lines",
    before: 4,
    after: 5,
    effect: {
        requested,
        source: "<2>",
        result: "<2,3>",
        removed: 1,
        inserted: 2,
        context,
    },
});
const creationReceipt = (context: string) => {
    const base = receipt(context, "<1,-1>");
    return {
        ...base,
        before: 0,
        after: 2,
        effect: {
            ...base.effect,
            source: "<1,1,1,1>",
            result: "<1,2>",
            removed: 0,
            inserted: 2,
        },
    };
};

test("{§packet-inject}: Members packet state renders counts-only JSON for Git, non-Git, and headless workspaces", () => {
    assert.equal(PacketWire.renderMembers(null), "");
    const out = PacketWire.renderMembers({
        members: 12,
        rules: 2,
        autoAdd: true,
        rootNonMembers: { files: 4, dirs: 3 },
        git: { branch: "main", ahead: 1, behind: 0, staged: 1, unstaged: 1, untracked: 3 },
    });
    assert.equal(
        out,
        '{"members":12,"rules":2,"autoAdd":true,"rootNonMembers":{"files":4,"dirs":3},"git":{"branch":"main","ahead":1,"behind":0,"staged":1,"unstaged":1,"untracked":3}}',
    );
    const unborn = PacketWire.renderMembers({
        members: 0,
        rules: 0,
        autoAdd: false,
        rootNonMembers: { files: 1, dirs: 0 },
        git: { branch: "main", unborn: true, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0 },
    });
    assert.equal(
        unborn,
        '{"members":0,"rules":0,"autoAdd":false,"rootNonMembers":{"files":1,"dirs":0},"git":{"branch":"main","unborn":true,"ahead":0,"behind":0,"staged":0,"unstaged":0,"untracked":0}}',
    );
    const nonGit = PacketWire.renderMembers({
        members: 5,
        rules: 1,
        autoAdd: true,
        rootNonMembers: { files: 10, dirs: 6 },
        git: null,
    });
    assert.equal(
        nonGit,
        '{"members":5,"rules":1,"autoAdd":true,"rootNonMembers":{"files":10,"dirs":6},"git":null}',
    );
});

// Default-channel convention: when a channel's name matches its scheme's
// defaultChannel, its rendered target is path-only (no `#channel` suffix).
// The absence of a suffix IS the addressing of the default channel.

test("{§tokenomics} log entry: a no-body row omits body, display, model origin, and routine status — heading is log URI, path is action operand (#338)", () => {
    const system = {
        system_definition: "SD",
        index: [],
        log: [{
            coordinate: "1/1/1",
            origin: "model",
            op: "edit",
            status: 200,
            target: { scheme: null, pathname: "/out.txt" },
            rx: "{\"status\":200}",
        }],
    };
    const out = PacketWire.renderLog(system.log, tok);
    const [row] = parseLogRecords(out);
    assert.equal(row?.logPath, "log:///1/1/1/edit");
    assert.equal(row?.path, "out.txt");
    assert.equal(typeof row?.tokens, "number");
    assert.equal(row?.body, undefined, "a none-state row has no coordinate lines");
    assert.equal(row?.origin, undefined, "model is the default origin");
    assert.equal(row?.status, undefined, "200 is the default status");
    assert.deepEqual(facts(row), ["logPath", "modifiers", "path", "tokens"], "the canonical path does not duplicate its operation in metadata");
});

test("{§log-wire-format}: all operations omit routine status 200 and preserve other outcomes", async (t) => {
    for (const op of ["note", "read", "find", "edit", "copy", "move", "kill", "send", "work", "fork", "wait", "bare", "sh", "gitea"]) {
        for (const status of [102, 200, 201, 202, 204, 206, 304, 400, 409, 499, 500]) {
            await t.test(`{§log-wire-format} ${op} ${status}`, () => {
                const target = { scheme: "workspace", pathname: "/subject.md" };
                const entry = {
                    coordinate: "1/2/3", origin: "model", op, status, target,
                    tx: op === "copy" || op === "move" ? {
                        source: { target }, destination: { target: { scheme: "workspace", pathname: "/destination.md" } },
                    } : { body: "" },
                    rx: { status, ...(status < 400 ? {} : {
                        problem: { type: "about:blank", status, title: "Operation failed", detail: "The operation was refused." },
                    }) },
                };
                const before = structuredClone(entry);
                const out = PacketWire.renderLog([entry], tok);
                const row = parseLogRecords(out)[0];
                assert.equal(row.logPath, `log:///1/2/3/${op}`);
                assert.equal(Object.hasOwn(row, "status"), status !== 200);
                assert.equal(row.status, status === 200 ? undefined : status);
                assert.equal(row.tokens, tok(out), "the charge reflects the projected facts");
                if (status >= 400) assert.equal((row.problem as { detail: string }).detail, entry.rx.problem!.detail);
                assert.deepEqual(entry, before, "the stored result remains unchanged");
            });
        }
    }
});

test("{§log-wire-format}: a present operation aside materializes and absence costs no metadata", () => {
    const withAside = PacketWire.renderLog([{
        coordinate: "1/1/1",
        origin: "model",
        op: "sh", status: 200,
        tx: { runtime: "gitea", aside: "Lists issues", body: null },
    }], tok);
    assert.match(withAside, /^### log:\/\/\/1\/1\/1\/sh · \d+\n\{"aside":"Lists issues"\}$/, "the aside is a JSON fact, not heading syntax");

    const absent = PacketWire.renderLog([{
        coordinate: "1/1/2",
        origin: "model",
        op: "sh", status: 200,
        tx: { runtime: "gitea", aside: null, body: null },
    }], tok);
    assert.doesNotMatch(absent, /"aside":/);

    const noteWithTag = PacketWire.renderLog([{
        coordinate: "1/1/1",
        origin: "_plurnk",
        op: "note", status: 200,
        tx: { aside: "plan", body: "1. Review the Open Work." },
    }], tok);
    assert.doesNotMatch(noteWithTag, /"aside":/, "note rows omit aside from receipt metadata (#1373)");
});

test("{§log-wire-format}: heading addresses precede the facts, and the facts keep one stable order", async (t) => {
    const read = {
        coordinate: "1/5/1", op: "read", origin: "model", status: 200,
        target: { scheme: null, pathname: "/notes.md" },
        rx: {
            content: "prior thought",
            range: { unit: "line", total: 1, requested: [1, -1], returned: [1, 1] },
        },
    };
    const cases = [
        { name: "ordinary READ", entry: read, target: "notes.md" },
        { name: "FIND", entry: { ...read, op: "find" }, target: "notes.md" },
        {
            name: "FIND with an aside",
            entry: { ...read, op: "find", tx: { aside: "project root member files" } },
            target: "notes.md",
        },
        {
            name: "EDIT with an aside",
            entry: { ...read, op: "edit", tx: { aside: "update notes" } },
            target: "notes.md",
        },
        {
            name: "harness reasoning READ with an aside",
            entry: {
                ...read, origin: "_plurnk", source: "session://child",
                target: { scheme: "reasoning", hostname: "alice", pathname: "/1/4" },
                tx: { aside: "Prior reasoning", body: null },
            },
            target: "reasoning://alice/1/4",
        },
        { name: "suppressed READ", entry: { ...read, initial_folded: [[1, -1]] }, target: "notes.md" },
        {
            name: "failed READ",
            entry: {
                ...read, status: 404,
                rx: { problem: { type: "about:blank", title: "Not Found", status: 404, detail: "No entry at notes.md." } },
            },
            target: "notes.md",
        },
    ];
    for (const { name, entry, target } of cases) {
        await t.test(name, () => {
            const out = PacketWire.renderLog([entry], tok);
            const [heading, factsLine] = out.split("\n");
            const row = parseLogRecords(out)[0];
            const aside = "tx" in entry ? entry.tx.aside : undefined;
            assert.equal(heading, `### log:///1/5/1/${entry.op} (${target}) · ${tok(out)}`);
            assert.equal(row.path, target);
            assert.equal(row.aside, aside);
            if (factsLine !== undefined && factsLine.startsWith("{")) {
                const keys = Object.keys(JSON.parse(factsLine) as object);
                assert.deepEqual(keys, [...keys].toSorted(), "result facts keep stable alphabetical order");
            }
            assert.equal(row.tokens, tok(out), "the heading's charge prices the complete row");
            assert.equal(PacketWire.renderLog([entry], tok), out, "unchanged facts keep stable packet bytes");
        });
    }

    for (const tx of [{ runtime: "sh" }, { runtime: "sh", aside: "no resource target" }]) {
        const entry = { ...read, op: "sh", target: null, tx };
        const out = PacketWire.renderLog([entry], tok);
        const [heading] = out.split("\n");
        assert.equal(heading, `### log:///1/5/1/sh · ${tok(out)}`);
        const row = parseLogRecords(out)[0];
        assert.equal(Object.hasOwn(row, "path"), false, "the row never invents a target");
    }
});

test("{§packet}: section headings are separated from content without separating receipt identity from metadata", () => {
    const log = PacketWire.renderLog([{
        coordinate: "1/2/1", op: "read", origin: "model", status: 200,
        target: { scheme: null, pathname: "/notes.md" }, rx: { content: "notes" },
    }], tok);
    const packet = PacketWire.renderSlot([
        { slot: "user", header: "Log", content: log },
        { slot: "user", header: "Log Curation", content: "tokens: 100\n" },
        { slot: "user", header: "Empty", content: "" },
        { slot: "user", header: null, content: "bare\n" },
    ], "user");
    assert.equal(packet, `## Log\n\n${log}\n\n## Log Curation\n\ntokens: 100\n\nbare`);
    assert.match(packet, /### log:\/\/\/1\/2\/1\/read \(notes\.md\) · \d+\n1:notes/u);
});

test("{§tokenomics} environment-delta provenance renders as source", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/2",
        origin: "_plurnk",
        source: "file",
        op: "edit",
        status: 200,
        target: { scheme: null, pathname: "/out.txt" },
        rx: "changed",
        attrs: { git: " M" },
    }], tok);
    assert.match(out, /"source":"file"/);
    assert.match(out, /"git":" M"/, "the causal row carries the exact staged/worktree coordinates");
    assert.deepEqual(facts(parseLogRecords(out)[0]), ["git", "logPath", "modifiers", "origin", "path", "source", "tokens"]);
});

test("{§fs-namespace} an execution receipt names its working directory project-relative, and never at the root", () => {
    const row = (cwd: string) => ({
        coordinate: "1/1/3", origin: "model", op: "sh", status: 200, target: null,
        tx: { runtime: "sh" },
        rx: { status: 200, outcome: "started" }, attrs: { runtime: "sh", cwd, stream: "sh:///1/1/3/sh" },
    });
    const atRoot = PacketWire.renderLog([row("/host/proj")], tok, { projectRoot: "/host/proj" });
    assert.doesNotMatch(atRoot, /"cwd":/, "the default project directory is not repeated");
    assert.doesNotMatch(atRoot, /\/host\/proj/, "the receipt does not expose a redundant absolute directory");
    const below = PacketWire.renderLog([row("/host/proj/pkg/inner")], tok, { projectRoot: "/host/proj" });
    assert.match(below, /"cwd":"pkg\/inner"/, "a subdirectory is spelled the way the model would write it");
    assert.doesNotMatch(below, /\/host\/proj/);
    const outside = PacketWire.renderLog([row("/host/other")], tok, { projectRoot: "/host/proj" });
    assert.match(outside, /"cwd":"\.\.\/other"/, "outside the root is parent traversal, as in the (path) slot");
    const rootless = PacketWire.renderLog([row("/daemon/cwd")], tok, { projectRoot: null });
    assert.doesNotMatch(rootless, /"cwd":|\/daemon/, "a workspace without a root has nothing to name");
});

test("{§exec-stream}: a terminal stream observation states completion truth without inventing narration", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/4",
        origin: "_plurnk",
        op: "read",
        status: 200,
        target: { scheme: "sh", pathname: "/1/1/3/sh", fragment: "stdout" },
        rx: {
            status: 200,
            terminal: true,
            exitCode: 0,
            content: "",
            mimetype: "text/stream",
            range: { unit: "line", total: 0, requested: [1, 16] },
        },
        attrs: { streamEnd: 0 },
    }], tok);
    assert.match(out, /"exitCode":0/, "the executor's exact terminal fact survives packet projection");
    assert.doesNotMatch(out, /"source":/, "invocation correlation is not another content source");
    assert.match(out, /"terminal":true/, "an empty successful stream remains visibly conclusive");
    assert.doesNotMatch(out, /"page"/, "no page fact is invented for a result that carries none");
    // {§executor-results} — a producer's full-page fact survives projection as written.
    const paged = PacketWire.renderLog([{
        coordinate: "1/2/5", origin: "_plurnk", op: "read", status: 200,
        target: { scheme: "gitea", pathname: "/1/1/4/gitea", fragment: "result" },
        rx: { status: 200, terminal: true, page: { size: 30, returned: 30 }, content: "", mimetype: "application/json" },
        attrs: { streamEnd: 0 },
    }], tok);
    assert.deepEqual(parseLogRecords(paged)[0].page, { size: 30, returned: 30 }, "a full page is visible as possibly partial");
    for (const page of [null, 30, { size: 30 }, { size: "30", returned: 30 }]) {
        assert.throws(() => PacketWire.renderLog([{ coordinate: "1/2/5", op: "read", status: 200, target: { scheme: "gitea", pathname: "/1/1/4/gitea" }, rx: { terminal: true, page } }], tok),
            /stream READ result carries a malformed page/);
    }
    assert.match(out, /^### log:\/\/\/\S+\/read \(sh:\/\/\/1\/1\/3\/sh#stdout\) · \d+$/m, "automatic and explicit READs identify the read resource identically");
    assert.deepEqual(parseLogRecords(out).map(facts), [["exitCode", "logPath", "modifiers", "origin", "path", "range", "terminal", "tokens"]], "a READ has one resource-address dialect");
    assert.doesNotMatch(out, /completed|success/i, "the receipt exposes facts without adding presumptuous narration");
});

test("{§exec-stream}: malformed liveness facts fail at packet projection", () => {
    const row = { coordinate: "1/2/1", op: "read", status: 200, target: { scheme: "sh", pathname: "/abcdef12" } };
    for (const terminal of [null, "false", 0, 1]) {
        assert.throws(() => PacketWire.renderLog([{ ...row, rx: { terminal } }], tok),
            /stream READ result carries a malformed terminal flag/);
    }
    for (const exitCode of [null, "0", 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => PacketWire.renderLog([{ ...row, rx: { terminal: true, exitCode } }], tok),
            /stream READ result carries a malformed exitCode/);
    }
});

test("{§exec-stream}: a harness-authored READ is not implicitly a subscription publication", () => {
    const [row] = parseLogRecords(PacketWire.renderLog([{
        coordinate: "1/1/1", origin: "_plurnk", op: "read", status: 200,
        target: { scheme: "sh", pathname: "/abcdef12" },
        rx: { status: 200, terminal: true, exitCode: 0, content: "" },
        attrs: {},
    }], tok));
    assert.equal(row?.path, "sh:///abcdef12");
    assert.equal(row?.stream, undefined);
    assert.equal(row?.terminal, true);
    assert.equal(row?.exitCode, 0);
});

test("{§scheme-address}: a body-suppressed web identity renders https://host, never https:///host", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/9", origin: "model", op: "edit", status: 200,
        target: { scheme: "https", hostname: "en.wikipedia.org", pathname: "/wiki/Paris" },
        rx: { status: 200 },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/9\/edit \(https:\/\/en\.wikipedia\.org\/wiki\/Paris\) · \d+$/m, "the authority form, one spelling");
});

test("{§tokenomics} model-facing targets escape literal URI delimiters without rewriting percent-encoded identity", () => {
    const target = {
        kind: "url",
        scheme: "https",
        hostname: "example.test",
        pathname: "/x",
        query: "literal=)&encoded=%29",
        fragment: "preview(",
    };
    const out = PacketWire.renderLog([{
        coordinate: "1/1/10",
        origin: "model",
        op: "copy",
        status: 304,
        target,
        tx: {
            source: { target, headers: null, lineMarker: null },
            destination: { target, headers: null, lineMarker: null },
        },
        rx: { status: 304 },
    }], tok);
    const spelling = "https://example.test/x?literal=)&encoded=%29#preview(";
    assert.equal(out.split(`(${spelling})`).length, 3, "both operands are written with the same escaped spelling");
});

test("{§tokenomics} COPY/MOVE render operand selections and scoped textual materialization receipts", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/5",
        origin: "model",
        op: "copy",
        status: 200,
        target: { scheme: "workspace", pathname: "/source" },
        tx: {
            source: {
                target: { scheme: "workspace", pathname: "/source" },
                headers: null,
                lineMarker: { marks: [2, 3] },
            },
            destination: {
                target: { scheme: "workspace", pathname: "/draft" },
                headers: null,
                lineMarker: { marks: [0] },
            },
        },
        rx: {
            status: 200,
            effects: [{
                target: "workspace:///draft",
                action: "update",
                receipt: {
                    ...receipt("1:before\n2:copied content"),
                    parseIssues: { before: 0, after: 3 },
                },
            }],
        },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/2\/5\/copy \(workspace:\/\/\/source\) \(workspace:\/\/\/draft\) · \d+$/m);
    assert.deepEqual(parseLogRecords(out)[0].scope, { from: "<2,3>", to: "<0>" });
    assert.doesNotMatch(out, /"path":"workspace:\/\/\/source"/);
    assert.match(
        out,
        /"effects":\[\{"path":"workspace:\/\/\/draft","action":"update","extent":"lines 4->5","parseIssues":"0->3","change":"lines -1 \+2","effect":"<2> -> <2,3>"\}\]/,
    );
    assert.match(
        out,
        /\n1:before\n2:copied content$/,
        "the regional effect exposes its bounded resulting context",
    );

    const whole = PacketWire.renderLog([{
        coordinate: "1/2/6",
        origin: "model",
        op: "move",
        status: 200,
        target: { scheme: "workspace", pathname: "/source" },
        tx: {
            source: {
                target: { scheme: "workspace", pathname: "/source" },
                headers: null,
                lineMarker: { marks: [1, -1] },
            },
            destination: {
                target: { scheme: "workspace", pathname: "/destination" },
                headers: null,
                lineMarker: null,
            },
        },
        rx: {
            status: 200,
            effects: [
                { target: "workspace:///destination", action: "create" },
                { target: "workspace:///source", action: "delete" },
            ],
        },
    }], tok);
    assert.match(
        whole,
        /"effects":\[\{"path":"workspace:\/\/\/destination","action":"create"\},\{"path":"workspace:\/\/\/source","action":"delete"\}\]/,
    );
    assert.match(whole, /^### log:\/\/\/\S+\/move \(workspace:\/\/\/source\) \(workspace:\/\/\/destination\) · \d+$/m, "both operands are written without scope syntax");
    assert.deepEqual(parseLogRecords(whole)[0].scope, { from: "<1,-1>" });
    assert.doesNotMatch(whole, /"body":/, "whole-channel effects invent no text receipt — none-state is body absence (#338)");

    const created = PacketWire.renderLog([{
        coordinate: "1/2/7",
        origin: "model",
        op: "copy",
        status: 201,
        target: { scheme: "workspace", pathname: "/source" },
        tx: {
            source: {
                target: { scheme: "workspace", pathname: "/source" },
                headers: null,
                lineMarker: { marks: [2, 3] },
            },
            destination: {
                target: { scheme: "workspace", pathname: "/created" },
                headers: null,
                lineMarker: null,
            },
        },
        rx: {
            status: 201,
            effects: [{
                target: "workspace:///created",
                action: "create",
                receipt: creationReceipt("1:two\n2:three"),
            }],
        },
    }], tok);
    assert.match(created, /\(workspace:\/\/\/source\) \(workspace:\/\/\/created\) ·/);
    assert.deepEqual(parseLogRecords(created)[0].scope, { from: "<2,3>" });
    assert.match(created, /"action":"create"[^}]*"effect":"<1,1,1,1> -> <1,2>"/);
    assert.match(created, /1:two\n2:three/);

    const unchanged = PacketWire.renderLog([{
        coordinate: "1/2/8",
        origin: "model",
        op: "copy",
        status: 304,
        target: { scheme: "workspace", pathname: "/source" },
        tx: {
            source: {
                target: { scheme: "workspace", pathname: "/source" },
                headers: null,
                lineMarker: { marks: [2, 3] },
            },
            destination: {
                target: { scheme: "workspace", pathname: "/created" },
                headers: null,
                lineMarker: null,
            },
        },
        rx: { status: 304 },
    }], tok);
    assert.match(unchanged, /\(workspace:\/\/\/source\) \(workspace:\/\/\/created\) ·/);
    assert.deepEqual(parseLogRecords(unchanged)[0].scope, { from: "<2,3>" });
    assert.doesNotMatch(unchanged, /"effects"/);
    assert.doesNotMatch(unchanged, /"body":/, "none-state is body absence (#338)");
});

test("{§tokenomics} COPY/MOVE retain authored line anchors in durable operand selections", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/10",
        origin: "model",
        op: "copy",
        status: 200,
        target: { scheme: "workspace", pathname: "/source" },
        tx: {
            source: {
                target: { scheme: "workspace", pathname: "/source" },
                headers: null,
                lineMarker: { marks: ["@aZ09b", "@0Aa9Z"] },
            },
            destination: {
                target: { scheme: "workspace", pathname: "/destination" },
                headers: null,
                lineMarker: { marks: ["@10Zyx", 4, "@zY01A", 4] },
            },
        },
        rx: {
            status: 200,
            effects: [{
                target: "workspace:///destination",
                action: "update",
                receipt: receipt("1:copied content"),
            }],
        },
    }], tok);

    assert.match(out, /\(workspace:\/\/\/source\) \(workspace:\/\/\/destination\) ·/);
    assert.deepEqual(parseLogRecords(out)[0].scope, { from: "<@aZ09b,@0Aa9Z>", to: "<@10Zyx,4,@zY01A,4>" });
});

test("{§tokenomics} a reviewer-rewritten same-resource MOVE renders one replacement effect and both operands (#172)", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/9",
        origin: "model",
        op: "move",
        status: 200,
        target: { scheme: "workspace", pathname: "/document" },
        tx: {
            source: {
                target: { scheme: "workspace", pathname: "/document" },
                headers: null,
                lineMarker: { marks: [1, 2, 1, 4] },
            },
            destination: {
                target: { scheme: "workspace", pathname: "/document" },
                headers: null,
                lineMarker: { marks: [1, 7, 1, 7] },
            },
        },
        rx: {
            status: 200,
            effects: [{
                target: "workspace:///document",
                action: "update",
                receipt: {
                    revision,
                    unit: "lines",
                    before: 1,
                    after: 2,
                    disposition: "superseded",
                    requested: "<1,7,1,7>",
                    replacement: {
                        requested: "<1,-1>",
                        source: "<1>",
                        result: "<1,2>",
                        removed: 1,
                        inserted: 2,
                        context: "1:reviewer\n2:replacement",
                    },
                },
            }],
        },
    }], tok);

    assert.match(out, /\(workspace:\/\/\/document\) \(workspace:\/\/\/document\) ·/);
    assert.deepEqual(parseLogRecords(out)[0].scope, { from: "<1,2,1,4>", to: "<1,7,1,7>" });
    assert.match(
        out,
        /"effects":\[\{"path":"workspace:\/\/\/document","action":"update","extent":"lines 1->2","disposition":"superseded","requested":"<1,7,1,7>","change":"lines -1 \+2","replacement":"<1> -> <1,2>"\}\]/,
    );
    assert.equal(out.match(/1:reviewer/g)?.length, 1);
    assert.equal(out.match(/2:replacement/g)?.length, 1);
});

test("{§tokenomics} log entry: a session:// spawn renders the session NAME in the addressed operand", () => {
    // The spawn-blindness root cause: the session name lives in the URI authority (session://<name>),
    // not the path. Rendering scheme+path alone collapsed every spawn to a bare `session://`, so the
    // model could not tell session_db from session_pool in its own log and re-spawned. The authority
    // must reach the rendered target.
    const out = PacketWire.renderLog([
        { coordinate: "1/1/9", origin: "model", op: "edit", status: 200, target: { scheme: "session", hostname: "session_db", pathname: "" } },
        { coordinate: "1/1/10", origin: "model", op: "edit", status: 200, target: { scheme: "session", hostname: "session_pool", pathname: "" } },
    ], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/9\/edit \(session:\/\/session_db\) · \d+$/m, "the spawned session name reaches the model's log");
    assert.match(out, /^### log:\/\/\/1\/1\/10\/edit \(session:\/\/session_pool\) · \d+$/m, "distinct sessions render distinctly — no bare session://");
    assert.doesNotMatch(out, /\(session:\/\/\)/, "no nameless session:// rows (the blindness)");
});

test("{§tokenomics} log entry: a web host survives into the target — http://host/path, not http:///path", () => {
    // Same render path, same bug class: an authority-bearing scheme keeps its host in `hostname`.
    const out = PacketWire.renderLog([
        { coordinate: "1/1/1", origin: "model", op: "read", status: 200, target: { scheme: "https", hostname: "en.wikipedia.org", pathname: "/wiki/Paris" } },
    ], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/1\/read \(https:\/\/en\.wikipedia\.org\/wiki\/Paris\) · \d+$/m, "the web host reaches the rendered target");
});

test("{§tokenomics} log entry: network target preserves port, ordered query, and channel fragment", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/2",
        origin: "model",
        op: "read",
        status: 200,
        target: {
            scheme: "https",
            hostname: "example.org",
            port: 8443,
            pathname: "/a(b)",
            query: "b=2&a=1&a=3",
            fragment: "preview",
        },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/2\/read \(https:\/\/example\.org:8443\/a\(b\)\?b=2&a=1&a=3#preview\) · \d+$/m);
});

test("{§tokenomics} log render: READ@200 with text/markdown rx body → line-numbered Markdown content", () => {
    const system = {
        system_definition: "SD",
        index: [],
        log: [{
            coordinate: "1/1/2",
            origin: "model",
            op: "read",
            status: 200,
            target: { scheme: null, pathname: "/notes.md" },
            rx: { content: "hello\nworld", mimetype: "text/markdown", startLine: 1 },
        }],
    };
    const out = PacketWire.renderLog(system.log, tok);
    // Line-navigable mimetype → `N:` prefix per line.
    assert.equal(parseLogRecords(out)[0]?.body, "1:hello\n2:world\n");
});

test("{§log-wire-format}: a READ beginning with a blank source line numbers every physical line", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/3",
        origin: "model",
        op: "read",
        status: 200,
        target: { scheme: "https", hostname: "example.test", pathname: "/article" },
        rx: {
            status: 200,
            content: "\nLead paragraph.\n\nFollowing paragraph.",
            mimetype: "text/markdown",
            startLine: 300,
        },
    }], tok);

    assert.equal(
        parseLogRecords(out)[0]?.body,
        "300:\n301:Lead paragraph.\n302:\n303:Following paragraph.\n",
    );
});

test("{§tokenomics} log render: a scoped READ preserves its complete source TextRegion", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/3",
        origin: "model",
        op: "read",
        status: 200,
        target: { scheme: "workspace", pathname: "/unicode" },
        rx: {
            status: 200,
            content: "😀",
            mimetype: "text/markdown",
            startLine: 1,
            region: {
                startLine: 1,
                startColumn: 2,
                endLine: 1,
                endColumn: 3,
            },
        },
    }], tok);
    assert.match(
        out,
        /"range":"<1,2,1,3>"/,
    );
    assert.equal(parseLogRecords(out)[0]?.body, "1:😀\n");
});

test("{§diagnostic-observation} a failed content-bearing READ renders a compact Problem and diagnostic body", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/1",
        origin: "_plurnk",
        op: "read",
        status: 500,
        target: { scheme: "sh", pathname: "/1/1/2/sh", fragment: "stderr" },
        rx: {
            status: 500,
            problem: {
                type: "https://problems.plurnk.xyz/executor/subprocess/terminated-by-signal",
                title: "Terminated by signal",
                status: 500,
                detail: "'sh' was terminated by SIGKILL.",
                instance: "ops://session/2",
                stage: "execution",
                recovery: "Inspect the stdout and stderr channels.",
                retryable: false,
                exitCode: -1,
                target: "sh:///1/1/2/sh#stderr",
            },
            content: "main.go:17: undefined: os",
            mimetype: "text/stream",
            startLine: 1,
        },
        folded: [],
    }], tok);

    const [meta] = parseLogRecords(out);
    assert.notEqual(meta, undefined);
    assert.deepEqual(meta.problem, {
        type: "https://problems.plurnk.xyz/executor/subprocess/terminated-by-signal",
        detail: "'sh' was terminated by SIGKILL.",
        stage: "execution",
        recovery: "Inspect the stdout and stderr channels.",
        retryable: false,
        exitCode: -1,
    });
    assert.equal(meta.status, 500, "the enclosing row owns status");
    assert.equal(meta.logPath, "log:///1/2/1/read", "the enclosing row owns occurrence identity");
    assert.equal(meta.path, "sh:///1/1/2/sh#stderr", "the enclosing row owns an identical target fact");
    assert.deepEqual(facts(meta), ["body", "logPath", "modifiers", "origin", "path", "problem", "status", "tokens"], "the Problem Details ride whole beside the row's own facts");
    assert.equal(typeof meta.body, "string", "an open row carries coordinate lines — presence IS the state (#338)");
    assert.match(out, /1:main\.go:17: undefined: os/, "failure status never erases diagnostic content");
});

// {§channel-selection} — a READ row names the resource's other channels with tokens.
test("{§log-wire-format} log render: a READ row carries its sibling channels", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/2",
        origin: "model",
        op: "read",
        status: 200,
        target: { scheme: "workspace", pathname: "/page.html" },
        tx: { target: { scheme: "workspace", pathname: "/page.html" }, lineMarker: null, matcher: null, body: null },
        rx: { content: "<html></html>", mimetype: "text/html", startLine: 1, channels: { "#readable": 812 }, range: { unit: "line", total: 1, requested: [1, 16], returned: [1, 1] } },
    }], tok);
    assert.match(out, /"channels":\{"#readable":812\}/);
});

// {§log-wire-format} {§edit-pattern} — a pattern mutation names its matcher and count.
test("{§tokenomics} log render: a pattern EDIT carries its matcher and matched count beside the receipt", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/3",
        origin: "model",
        op: "edit",
        status: 200,
        target: { scheme: "workspace", pathname: "/notes.md" },
        tx: { target: { scheme: "workspace", pathname: "/notes.md" }, matcher: { dialect: "glob", raw: "foo" }, lineMarker: null, body: "baz" },
        rx: { status: 200, matched: 3, receipt: receipt("1:alpha baz\n2:baz bar", "<1,7,1,10>") },
    }], tok);
    assert.match(out, /^### log:\/\/\/\S+\/edit \(workspace:\/\/\/notes\.md\) foo · \d+$/m, "a literal pattern is descriptive text, not an OP modifier");
    assert.match(out, /"matched":3/);
    assert.deepEqual(parseLogRecords(out).map(facts), [["body", "change", "effect", "extent", "lines", "logPath", "matched", "matcher", "modifiers", "path", "tokens"]]);
});

test("{§tokenomics} log render: a matcher FIND exposes surgical coordinates", () => {
    const matches = [
        { region: { startLine: 143, startColumn: 1, endLine: 143, endColumn: 8 } },
        { region: { startLine: 617, startColumn: 4, endLine: 617, endColumn: 11 } },
    ];
    const out = PacketWire.renderLog([{
        coordinate: "1/1/3",
        origin: "model",
        op: "find",
        status: 200,
        target: { scheme: null, pathname: "/spec.md" },
        tx: { matcher: { raw: "/overflow/" } },
        rx: {
            content: JSON.stringify(matches),
            mimetype: "application/json",
            startLine: 1,
            matchingPathCount: 1,
            matchLocationCount: 2,
            range: {
                unit: "matchLocation",
                total: 2,
                requested: [1, 16],
                returned: [1, 2],
            },
        },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/3\/find \(spec\.md\) \/overflow\/ · \d+$/m);
    assert.doesNotMatch(out, /"matchingPathCount":/);
    assert.doesNotMatch(out, /"matchLocationCount":/);
    assert.doesNotMatch(out, /"items":|"lines":/);
    assert.match(out, /"range":"2 match locations"/);
    assert.match(String(parseLogRecords(out)[0]?.body), /^1:\[\{"region":\{"startLine":143/);
});

test("{§zero-width-column-one-insert}: FIND ordinals retain page coordinates and complete-result alignment", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/3",
        origin: "model",
        op: "find",
        status: 200,
        target: { scheme: "workspace", pathname: "/**" },
        tx: { body: null },
        rx: {
            content: '[{"path":"workspace:///q.md"},\n{"path":"workspace:///r.md"}]',
            mimetype: "application/json",
            range: {
                unit: "resource",
                total: 100,
                requested: [17, 18],
                returned: [17, 18],
            },
        },
    }], tok);

    assert.equal(
        parseLogRecords(out)[0]?.body,
        ' 17:[{"path":"workspace:///q.md"},\n 18:{"path":"workspace:///r.md"}]\n',
    );
    assert.doesNotMatch(out, /\n1:\[\{/,
        "a later page never invents page-local result ordinals");
});

test("{§log-wire-format}: every READ/FIND mode has one concise metadata owner", async () => {
    const region = { startLine: 2, startColumn: 1, endLine: 2, endColumn: 6 };
    const lineRegion = { startLine: 17, startColumn: 1, endLine: 18, endColumn: 1 };
    const rows = [
        {
            coordinate: "1/1/1", origin: "model", op: "read", status: 200, initial_folded: [[1, -1]],
            target: { scheme: null, pathname: "/lines.md" },
            rx: {
                content: "alpha\n\n", mimetype: "text/markdown", startLine: 17, region: lineRegion,
                range: { unit: "line", total: 600, requested: [17, 18], returned: [17, 18] },
            },
        },
        {
            coordinate: "1/1/2", origin: "model", op: "read", status: 200, initial_folded: [[1, -1]],
            target: { scheme: null, pathname: "/exact.md" },
            rx: { content: "alpha", mimetype: "text/markdown", startLine: 2, region },
        },
        {
            coordinate: "1/1/3", origin: "model", op: "find", status: 200, initial_folded: [[1, -1]],
            target: { scheme: "workspace", pathname: "/**" }, tx: { body: null },
            rx: {
                content: '[{"path":"workspace:///a"}]', mimetype: "application/json",
                itemsWeightTotal: 80, returnedItemsWeightTotal: 80,
                matchingPathCount: 1, matchLocationCount: 0,
                range: { unit: "resource", total: 1, requested: [1, 16], returned: [1, 1] },
            },
        },
        {
            coordinate: "1/1/4", origin: "model", op: "find", status: 200, initial_folded: [[1, -1]],
            target: { scheme: "workspace", pathname: "/**" }, tx: { matcher: { raw: "/target/" } },
            rx: {
                content: '[{"path":"workspace:///a","matchLocationCount":2}]', mimetype: "application/json",
                itemsWeightTotal: 1_000, returnedItemsWeightTotal: 400,
                matchingPathCount: 20, matchLocationCount: 42,
                range: { unit: "resource", total: 20, requested: [1, 16], returned: [1, 16] },
            },
        },
        {
            coordinate: "1/1/5", origin: "model", op: "find", status: 200, initial_folded: [[1, -1]],
            target: { scheme: null, pathname: "/exact.md" }, tx: { matcher: { raw: "/target/" } },
            rx: {
                content: `[${JSON.stringify({ region })}]`, mimetype: "application/json",
                itemsWeightTotal: 80, returnedItemsWeightTotal: 80,
                matchingPathCount: 1, matchLocationCount: 1,
                range: { unit: "matchLocation", total: 1, requested: [1, 16], returned: [1, 1] },
            },
        },
        {
            coordinate: "1/1/6", origin: "_plurnk", op: "find", status: 200, initial_folded: [[1, -1]],
            target: { scheme: "workspace", pathname: "/missing/**" }, tx: { body: null },
            rx: {
                content: "[]", mimetype: "application/json",
                itemsWeightTotal: 0, returnedItemsWeightTotal: 0,
                matchingPathCount: 0, matchLocationCount: 0,
                range: { unit: "resource", total: 0, requested: [1, 16] },
            },
        },
        {
            coordinate: "1/1/7", origin: "model", op: "read", status: 416, initial_folded: [[1, -1]],
            target: { scheme: null, pathname: "/lines.md" },
            rx: {
                content: null,
                mimetype: "text/markdown",
                range: { unit: "line", total: 8, requested: [99, 99] },
                problem: {
                    type: "https://problems.plurnk.xyz/schemes/slicer/range-not-satisfiable",
                    title: "Range Not Satisfiable",
                    status: 416,
                    detail: "Line 99 is outside the available line range 1..8.",
                    range: { unit: "line", total: 8, requested: [99, 99] },
                    stage: "projection",
                    recovery: "Choose a range within the available extent.",
                    retryable: false,
                },
            },
        },
    ];
    const metadata = rows.map((row) => {
        const rendered = PacketWire.renderLog([row], tok);
        const metaLine = rendered.split("\n").find((line) => line.startsWith("{"));
        if (metaLine === undefined) throw new Error("A body-suppressed retrieval row did not render JSON metadata.");
        return JSON.parse(metaLine) as Record<string, unknown>;
    });
    const [lineRead, exactRead, catalogFind, broadFind, exactFind, emptyFind, failedRead] = metadata;

    assert.equal(lineRead?.range, "<17,18> of 600 lines");
    assert.equal(Object.hasOwn(lineRead ?? {}, "region"), false, "a whole-line region does not compete with its range");
    assert.equal(Object.hasOwn(lineRead ?? {}, "lines"), false, "a terminal blank line cannot create a second visible count");
    assert.equal(exactRead?.range, "<2,1,2,6>");
    assert.equal(Object.hasOwn(exactRead ?? {}, "region"), false);
    assert.equal(Object.hasOwn(exactRead ?? {}, "lines"), false);

    assert.equal(catalogFind?.range, "1 resource");
    assert.equal(catalogFind?.itemsTokenTotal, 80);
    assert.equal(Object.hasOwn(catalogFind ?? {}, "returnedItemsTokenTotal"), false);
    assert.equal(broadFind?.range, "<1,16> of 20 resources");
    assert.equal(broadFind?.matchLocationCount, 42);
    assert.equal(broadFind?.returnedItemsTokenTotal, 400);
    assert.equal(exactFind?.range, "1 match location");
    assert.equal(Object.hasOwn(exactFind ?? {}, "matchLocationCount"), false);
    assert.equal(Object.hasOwn(exactFind ?? {}, "returnedItemsTokenTotal"), false);
    assert.equal(emptyFind?.range, "0 resources");
    for (const find of [catalogFind, broadFind, exactFind, emptyFind]) {
        assert.equal(Object.hasOwn(find ?? {}, "items"), false);
        assert.equal(Object.hasOwn(find ?? {}, "lines"), false);
        assert.equal(Object.hasOwn(find ?? {}, "matchingPathCount"), false);
    }
    for (const field of ["itemsTokenTotal", "returnedItemsTokenTotal", "matchLocationCount"]) {
        assert.equal(Object.hasOwn(emptyFind ?? {}, field), false);
    }
    assert.deepEqual((failedRead?.problem as { range?: unknown } | undefined)?.range, {
        unit: "line", total: 8, requested: [99, 99],
    });
    assert.equal(Object.hasOwn(failedRead ?? {}, "range"), false, "the Problem owns a failed retrieval's extent");
    for (const row of metadata) {
        for (const redundant of ["available", "complete", "next", "all"]) {
            assert.equal(Object.hasOwn(row, redundant), false);
        }
    }

    const metadataWeight = contentWeight(metadata.map((row) => JSON.stringify(row)).join("\n"));
    assert.equal(metadataWeight, METADATA_WEIGHT, "canonical retrieval metadata uses the reviewed scope projection");

    assert.throws(
        () => PacketWire.renderLog([{
            ...rows[0],
            rx: {
                content: "alpha",
                range: { unit: "line", total: 1, requested: [1, 16], returned: [1, 2] },
            },
        }], tok),
        /RangeExtent returned positions must be ordered within total/,
        "a malformed producer extent cannot enter the model packet",
    );
});

test("{§tokenomics} log render: READ@200 with application/json is line-addressable", () => {
    const system = {
        system_definition: "SD",
        index: [],
        log: [{
            coordinate: "1/1/2",
            origin: "model",
            op: "read",
            status: 200,
            target: { scheme: null, pathname: "/notes.md" },
            rx: { content: '[\n  {"line":1,"matched":"hello"}\n]', mimetype: "application/json" },
        }],
    };
    const out = PacketWire.renderLog(system.log, tok);
    assert.equal(
        parseLogRecords(out)[0]?.body,
        '1:[\n2:  {"line":1,"matched":"hello"}\n3:]\n',
    );
});

// EDIT log renders expose bounded resulting context in coordinate lines.
// No udiff in the model's
// packet (that format belongs in client communication, where humans want
// colored before/after rendering).

test("{§tokenomics} log render: EDIT@200 with rx.span → wraps the pre-numbered span verbatim (editedSpan owns the offsets)", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/2",
        origin: "model",
        op: "edit",
        status: 200,
        target: { scheme: "workspace", pathname: "/plan.md" },
        rx: { status: 200, span: "3:- [x] ship the fix" },  // editedSpan emits N: with the changed region's REAL offset
    }], tok);
    // The model sees the edited area as it looks NOW at its TRUE line numbers — editedSpan already
    // line-numbered it, so the renderer wraps verbatim. Re-numbering here would double it (1:3:…)
    // and lose the real position. A span-less EDIT — a scheme that returns no span — stands on its
    // metadata line alone; its classifications remain metadata, not body content.
    assert.equal(parseLogRecords(out)[0]?.body, "3:- [x] ship the fix\n", "EDIT preserves the pre-numbered span verbatim");
    assert.doesNotMatch(out, /1:3:/, "must NOT re-number an already-numbered span");
});

test("{§tokenomics} log render: model EDIT receipt renders its extent, change, effect and bounded join context verbatim", () => {
    const exactReceipt = receipt("1:one\n2:TWO\n3:2.5\n4:three");
    const out = PacketWire.renderLog([{
        coordinate: "1/1/3",
        origin: "model",
        op: "edit", status: 200,
        target: { scheme: "workspace", pathname: "/draft" },
        rx: { status: 200, receipt: exactReceipt },
    }], tok);
    assert.deepEqual(parseLogRecords(out).map(facts), [["body", "change", "effect", "extent", "lines", "logPath", "modifiers", "path", "tokens"]]);
    assert.match(out, /"extent":"lines 4->5"/);
    assert.match(out, /"change":"lines -1 \+2"/);
    assert.match(out, /"effect":"<2> -> <2,3>"/);
    assert.match(out, /3:2\.5/);
    assert.doesNotMatch(out, new RegExp(revision));
});

test("{§tokenomics} reviewer-replaced EDIT rows render authored dispositions and one landed replacement", () => {
    const replacement = {
        requested: "<1,-1>",
        source: "<1,4>",
        result: "<1,2>",
        removed: 4,
        inserted: 2,
        context: "1:reviewer\n2:replacement",
    };
    const head = {
        revision,
        unit: "lines",
        before: 4,
        after: 2,
        disposition: "superseded",
    } as const;
    const out = PacketWire.renderLog([
        {
            coordinate: "1/1/3",
            origin: "model",
            op: "edit",
            status: 200,
            target: { scheme: "workspace", pathname: "/draft" },
            rx: {
                status: 200,
                receipt: { ...head, requested: "<2>", replacement },
            },
        },
        {
            coordinate: "1/1/4",
            origin: "model",
            op: "edit",
            status: 200,
            target: { scheme: "workspace", pathname: "/draft" },
            rx: {
                status: 200,
                receipt: { ...head, requested: "<4>" },
            },
        },
    ], tok);
    assert.equal(out.match(/"disposition":"superseded"/g)?.length, 2);
    assert.match(out, /"requested":"<2>"/);
    assert.match(out, /"requested":"<4>"/);
    assert.match(out, /"replacement":"<1,4> -> <1,2>"/);
    assert.match(out, /"change":"lines -4 \+2"/);
    assert.equal(out.match(/1:reviewer/g)?.length, 1);
    assert.equal(out.match(/2:replacement/g)?.length, 1);
    assert.doesNotMatch(out, new RegExp(revision));
});

test("{§tokenomics} render guard: every content-emitting op applies the N: convention uniformly", () => {
    // The model orients on line numbers, so EVERY op that emits a content body
    // must number textual content regardless of mimetype. Pins the invariant
    // across READ, FIND, EDIT-span,
    // execution-body, the foisted exec-stream delta (incl. its cross-turn startLine), and NOTE/SEND bodies.
    // Log rows mirror the model's work as numbered content; they do not reserialize operation headings.
    // No future content branch can silently diverge.
    const base = { coordinate: "1/1/1", origin: "model", status: 200, target: { scheme: "workspace", pathname: "/a" } };
    const execTx = (body: string) => ({ runtime: "sh", target: { kind: "url", raw: "sh:///1/1/1/sh", scheme: "sh", pathname: "/1/1/1/sh", fragment: null }, body, lineMarker: null });
    const cases: Array<{ label: string; entry: LogEntryView; want: RegExp; anti?: RegExp }> = [
        { label: "READ text → numbered", entry: { ...base, op: "read", rx: { status: 200, mimetype: "text/markdown", content: "alpha\nbeta" } }, want: /1:alpha\n2:beta/ },
        { label: "READ json -> numbered", entry: { ...base, op: "read", rx: { status: 200, mimetype: "application/json", content: '{"k":1}' } }, want: /\n1:\{"k":1\}$/ },
        { label: "READ mixed newlines -> every physical line numbered", entry: { ...base, op: "read", rx: { status: 200, mimetype: "text/plain", content: "a\r\nb\rc" } }, want: /1:a\r\n2:b\r3:c/ },
        { label: "FIND text → numbered", entry: { ...base, op: "find", rx: { status: 200, mimetype: "text/markdown", content: "m1\nm2" } }, want: /1:m1\n2:m2/ },
        { label: "EDIT span → pre-numbered span preserved verbatim (editedSpan owns the real offsets)", entry: { ...base, op: "edit", rx: { status: 200, span: "5:x\n6:y" } }, want: /5:x\n6:y/, anti: /1:5:/ },
        { label: "execution body → numbered", entry: { ...base, op: "sh", target: { scheme: "sh", pathname: "/1/1/1/sh" }, tx: execTx("ls\npwd") }, want: /1:ls\n2:pwd/ },
        { label: "exec-stream delta → cross-turn startLine continues", entry: { ...base, op: "read", origin: "_plurnk", target: { scheme: "sh", pathname: "/1/1/1/sh", fragment: "stdout" }, rx: { status: 200, mimetype: "text/stream", content: "out5\nout6", startLine: 5 } }, want: /5:out5\n6:out6/ },
        { label: "NOTE body → numbered literal text, never an operation heading", entry: { ...base, op: "note", tx: { body: "read line 2\nthen answer" } }, want: /1:read line 2\n2:then answer/, anti: /^## NOTE/m },
        { label: "SEND body → numbered content, never a SEND heading", entry: { ...base, op: "send", tx: { body: "here is the answer" } }, want: /1:here is the answer/, anti: /^## SEND/m },
    ];
    for (const c of cases) {
        const out = PacketWire.renderLog([c.entry], tok);
        assert.match(out, c.want, c.label);
        if (c.anti !== undefined) assert.doesNotMatch(out, c.anti, `${c.label} — anti-pattern must be absent`);
    }
});

test("{§tokenomics} an oversized automatically visible terminal stream READ renders its complete observation", () => {
    const output = Array.from({ length: 40 }, (_, i) => `stream line ${i + 1}`).join("\n");
    const rendered = PacketWire.renderLog([{
        coordinate: "1/2/1",
        origin: "_plurnk",
        op: "read",
        status: 200,
        target: { scheme: "sh", pathname: "/1/1/1/sh", fragment: "stdout" },
        rx: { status: 200, mimetype: "text/stream", content: output, startLine: 1 },
        folded: [],
    }], tok);
    assert.match(rendered, /1:stream line 1/, "the terminal output arrives visible");
    assert.match(rendered, /40:stream line 40/, "READ observations are never silently projected again");
    assert.doesNotMatch(rendered, /"preview"/, "READ owns its selected result bound");
});

test("{§tokenomics} READ bodies render copyable Base62 line anchors while other numbered bodies remain numeric", () => {
    const read = PacketWire.renderLog([{
        coordinate: "1/2/1",
        origin: "model",
        op: "read",
        status: 200,
        target: { scheme: "workspace", pathname: "/notes.md" },
        rx: { status: 200, mimetype: "text/markdown", content: "alpha\nbeta", startLine: 7 },
        folded: [],
        lineAnchors: ["@aZ09b", "@Q1w2E"],
        lineNumberWidth: 1,
    }], tok);
    assert.match(read, /7<@aZ09b>alpha/);
    assert.match(read, /8<@Q1w2E>beta/);

    const find = PacketWire.renderLog([{
        coordinate: "1/2/2",
        origin: "model",
        op: "find",
        status: 200,
        target: { scheme: "workspace", pathname: "/notes.md" },
        rx: { status: 200, mimetype: "application/json", content: '["one"]', startLine: 1 },
        folded: [],
    }], tok);
    assert.match(find, /\n1:\["one"\]$/);
    assert.doesNotMatch(find, /1<@[0-9A-Za-z]{5}>/);
});

test("{§tokenomics} partially suppressed log bodies preserve source coordinates and expose only hidden intervals", () => {
    const rendered = PacketWire.renderLog([{
        coordinate: "1/2/1",
        origin: "model",
        op: "read",
        status: 200,
        target: { scheme: "workspace", pathname: "/notes.md" },
        rx: { status: 200, mimetype: "text/markdown", content: "one\ntwo\nthree\nfour", startLine: 17 },
        folded: [[2, 3]],
        lineAnchors: ["@00001", "@00002", "@00003", "@00004"],
        lineNumberWidth: 2,
    }], tok);
    assert.equal(typeof parseLogRecords(rendered)[0]?.body, "string", "a visible row carries coordinate lines — presence IS the state (#338)");
    assert.match(rendered, /"trimmed":\["<2,3>"\]/);
    assert.match(rendered, /17<@00001>one/);
    assert.match(rendered, /20<@00004>four/);
    assert.doesNotMatch(rendered, /18:two|19:three/);
});

test("{§tokenomics} READ rendering fails hard when persisted anchors do not align with the projected snapshot", () => {
    assert.throws(
        () => PacketWire.renderLog([{
            coordinate: "1/2/1",
            origin: "model",
            op: "read",
            status: 200,
            target: { scheme: "workspace", pathname: "/notes.md" },
            rx: { status: 200, mimetype: "text/markdown", content: "alpha\nbeta", startLine: 7 },
            folded: [],
            lineAnchors: ["@aZ09b"],
            lineNumberWidth: 1,
        }], tok),
        /line anchors must align one-for-one/,
    );
});

test("{§tokenomics} log render: EDIT@200 with no tx → meta line only (defensive — tx is always written in practice)", () => {
    const system = {
        system_definition: "SD",
        index: [],
        log: [{
            coordinate: "1/1/3",
            origin: "model",
            op: "edit",
            status: 200,
            target: { scheme: "workspace", pathname: "/x" },
            rx: { status: 200, entryId: 5, channel: "body" },
        }],
    };
    const out = PacketWire.renderLog(system.log, tok);
    assert.doesNotMatch(out, /plurnk\.edit/);
});

test("{§operation-results} renderNotices emits a compact Notice[] JSON array and omits empty lists", () => {
    assert.equal(PacketWire.renderNotices([]), "");
    const out = PacketWire.renderNotices([
        { source: "engine:slicer", kind: "edit_merged", level: "warn",
            directive: "Inspect the row's merged coordinates before editing adjacent lines.", message: "edit resolution applied: adjacent; the row's merged fact has the coordinates.", extraInternal: 42 },
        { source: "engine:grammar", kind: "invalid_emission", level: "error",
            directive: "Emit operations as `mcp` tool calls.",
            message: "Response rejected before dispatch;\n no operations were performed.", position: { type: "content-offset", line: 2, column: 4 } },
        { source: "provider:test", kind: "output_unaccounted", level: "warn",
            message: "5000 output tokens billed; 1 visible across content and reasoning.", position: { type: "content-offset", line: 1, column: 0 } },
    ]);
    assert.equal(out, `[${[
        JSON.stringify({
            level: "warn",
            kind: "edit_merged",
            source: "engine:slicer",
            directive: "Inspect the row's merged coordinates before editing adjacent lines.",
            message: "edit resolution applied: adjacent; the row's merged fact has the coordinates.",
        }),
        JSON.stringify({
            level: "error",
            kind: "invalid_emission",
            source: "engine:grammar",
            directive: "Emit operations as `mcp` tool calls.",
            message: "Response rejected before dispatch; no operations were performed.",
            position: { type: "content-offset", line: 2, column: 4 },
        }),
        JSON.stringify({
            level: "warn",
            kind: "output_unaccounted",
            source: "provider:test",
            message: "5000 output tokens billed; 1 visible across content and reasoning.",
            position: { type: "content-offset", line: 1, column: 0 },
        }),
    ].join(",\n")}]`, "schema-projected Notice[] JSON array, one object per line, whitespace normalized, extra internal properties stripped");
    const parsed = JSON.parse(out) as unknown[];
    for (const item of parsed) Validator.assertNotice(item);
    assert.equal(
        PacketWire.renderNotices([{ source: "engine:turn", kind: "loop_status", level: "info" }]),
        `[${JSON.stringify({ level: "info", kind: "loop_status", source: "engine:turn" })}]`,
    );
});

test("{§operation-results} {§tokenomics} a stateful failure notice carries a LogCoordinate pointer without restating row body", () => {
    const out = PacketWire.renderNotices([{
        source: "engine:log",
        kind: "result_exceeds_budget",
        level: "error",
        message: "read file:///ledger.md -> 413",
        position: { type: "log-coordinate", coordinate: "log:///1/1/2/read", op: "read" },
    }]);
    assert.equal(
        out,
        `[${JSON.stringify({
            level: "error",
            kind: "result_exceeds_budget",
            source: "engine:log",
            message: "read file:///ledger.md -> 413",
            position: { type: "log-coordinate", coordinate: "log:///1/1/2/read", op: "read" },
        })}]`,
        "stateful failure notice points to the surviving log coordinate",
    );
    const bodiless413 = PacketWire.renderNotices([{
        source: "engine:context",
        kind: "operation_failed",
        level: "error",
        message: "413 read (telemetry-15.txt): 1 line, 1254 tokens; 287 tokens remain: read a range, or kill log:///... first.",
    }]);
    const itemWeight = contentWeight(`${bodiless413.slice(1, -1)},\n`);
    assert.ok(itemWeight >= 80 && itemWeight <= NOTICE_RESERVE, `bodiless 413 JSON notice weight (${itemWeight}) is tightly bounded by NOTICE_RESERVE (${NOTICE_RESERVE})`);
});

test("{§operation-results} {§tokenomics} over-budget curation mandate and inline refusal notices render in Notice[] JSON", () => {
    const out = PacketWire.renderNotices([
        {
            source: "engine:capacity",
            kind: "budget_exceeded",
            level: "warn",
            message: 'Context exceeds budget; new `read` and `find` bodies fail `413` until `log:///` items are retired with `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///..." } })` or moved.',
        },
        {
            source: "engine:log",
            kind: "log_entry_not_found",
            level: "error",
            message: "kill log:///1/1/99/read -> 404: No log entry at 1/1/99.",
        },
    ]);
    assert.equal(out, `[${[
        JSON.stringify({
            level: "warn",
            kind: "budget_exceeded",
            source: "engine:capacity",
            message: 'Context exceeds budget; new `read` and `find` bodies fail `413` until `log:///` items are retired with `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: "log:///..." } })` or moved.',
        }),
        JSON.stringify({
            level: "error",
            kind: "log_entry_not_found",
            source: "engine:log",
            message: "kill log:///1/1/99/read -> 404: No log entry at 1/1/99.",
        }),
    ].join(",\n")}]`);
});

test("{§tokenomics} log render: FIND@200 renders its result catalog, not just the echoed query", () => {
    // The turn-0 foisted FIND catalog map is how a session's opening catalog reaches
    // the packet. If the renderer only re-emits the query statement (the regression),
    // the model is shown its own question and zero entries.
    const catalog = '[\n  {\n    "path": "workspace:///1/1",\n    "channels": {\n      "workspace:///1/1": { "mimetype": "text/markdown", "tokens": 20, "lines": 1 }\n    }\n  }\n]';
    const out = PacketWire.renderLog([{
        coordinate: "1/1/2",
        origin: "_plurnk",
        op: "find",
        status: 200,
        target: { scheme: "workspace", pathname: "/**" },
        tx: { op: "find", target: { kind: "url", raw: "workspace:///**", scheme: "workspace", pathname: "/**", fragment: null }, body: null, lineMarker: null },
        rx: { content: catalog, mimetype: "application/json" },
    }], tok);
    assert.match(out, /"path": "workspace:\/\/\/1\/1"/, "FIND@200 renders its result body - the model sees what the FIND returned");
    assert.match(out, /\n1:\[/);
});

test("{§tokenomics} log render: READ@200 with text/html is line-addressable", () => {
    const system = {
        system_definition: "SD",
        index: [],
        log: [{
            coordinate: "1/1/2",
            origin: "model",
            op: "read",
            status: 200,
            target: { scheme: null, pathname: "/page.html" },
            rx: { content: "<h1>Hi</h1>", mimetype: "text/html" },
        }],
    };
    const out = PacketWire.renderLog(system.log, tok);
    assert.equal(parseLogRecords(out)[0]?.body, "1:<h1>Hi</h1>\n");
});

test("{§tokenomics} a suppressed program READ receipt keeps its address and readable extent", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/1", origin: "model", op: "read", status: 200, initial_folded: [[1, -1]],
        target: { scheme: "ops", hostname: "alice", pathname: "/1/1" },
        rx: { content: "\nawait plurnk.note({\n\"text\": \"Initialized\"\n});", mimetype: "text/vnd.plurnk" },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/1\/read \(ops:\/\/alice\/1\/1\) · \d+$/, "the READ receipt identifies the immutable source");
    assert.deepEqual(parseLogRecords(out).map(facts), [["logPath", "modifiers", "path", "tokens"]], "the canonical path carries the source identity");
    assert.equal(parseLogRecords(out)[0]?.tokens, tok(out), "the suppressed receipt charges only its metadata");
    assert.equal(parseLogRecords(out)[0]?.body, undefined, "the suppressed body is withheld");
    assert.doesNotMatch(out, /Initialize/, "the verbatim body stays hidden while suppressed — budget-neutral");
});

test("{§tokenomics} a rejected emission renders as an addressable /attempt leaf without duplicate kind metadata", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/2/1", origin: "model", op: null, status: 200, initial_folded: [[1, -1]],
        attrs: { kind: "emissionAttempt" },
        rx: { content: "malformed response", mimetype: "text/plain" },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/2\/1\/attempt · \d+$/m);
    assert.deepEqual(parseLogRecords(out).map(facts), [["lines", "logPath", "tokens"]]);
});

test("{§tokenomics} a program READ presents exact source, line-numbered", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/1", origin: "_plurnk", op: "read", status: 200, folded: [],
        target: { scheme: "ops", hostname: "alice", pathname: "/1/1" },
        rx: { content: "\nawait plurnk.note({\n\"text\": \"Initialized\"\n});", mimetype: "text/vnd.plurnk" },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/1\/read \(ops:\/\/alice\/1\/1\) · \d+$/m, "the heading owns the canonical address and its charge");
    assert.deepEqual(parseLogRecords(out).map(facts), [["body", "logPath", "modifiers", "origin", "path", "tokens"]], "the open source uses the same canonical leaf");
    assert.match(out, /"origin":"_plurnk"/, "the item identifies its actual producer");
    assert.match(out, /1:\n2:await plurnk\.note\(\{\n3:"text": "Initialized"\n4:\}\);/, "the entire source, including the initial blank line, remains line-addressable");
});

test("{§packet}: a program READ renders whole; deliberate curation and suppression still apply", () => {
    const source = [
        ...Array.from({ length: 20 }, (_, index) => `await plurnk.read({"path":"file-${index}.md","note":"${"orientation ".repeat(20)}"});`),
        "await plurnk.note({\"text\":\"Address the message.\"});",
    ].join("\n\n");
    const lines = source.split("\n");
    const numbered = lines.map((line, index) => `${String(index + 1).padStart(String(lines.length).length)}:${line}`);
    for (const origin of ["_plurnk", "model", "client"]) {
        const entry = {
            coordinate: "1/1/1", origin, op: "read", status: 200,
            target: { scheme: "ops", hostname: "alice", pathname: "/1/1" }, rx: { content: source, mimetype: "text/vnd.plurnk" },
        };
        const complete = parseLogRecords(PacketWire.renderLog([entry], tok))[0];
        assert.equal(complete.body, `${numbered.join("\n")}\n`, `${origin} source renders whole`);
        assert.equal(complete.preview, undefined, "nothing is previewed");
        assert.equal(complete.tokens, tok(PacketWire.renderLog([entry], tok)), "accounting includes the complete rendered program and metadata");

        const trimmed = parseLogRecords(PacketWire.renderLog([{ ...entry, folded: [[3, 4]] }], tok))[0];
        assert.equal(trimmed.body, `${numbered.filter((_, index) => index !== 2 && index !== 3).join("\n")}\n`,
            "deliberate curation still removes source lines without renumbering the survivors");
        const suppressed = parseLogRecords(PacketWire.renderLog([{ ...entry, initial_folded: [[1, -1]] }], tok))[0];
        assert.equal(suppressed.body, undefined);
        assert.equal(suppressed.preview, undefined);
        assert.ok(suppressed.tokens < complete.tokens, "suppression does not charge the absent program body");
    }
});

test("{§tokenomics} initialization renders a program READ alongside its other real operation outcomes", () => {
    const out = PacketWire.renderLog([
        {
            coordinate: "1/1/1", origin: "_plurnk", op: "find", status: 200, folded: [],
            rx: { results: [] },
        },
        {
            coordinate: "1/1/2", origin: "_plurnk", op: "note", status: 200, folded: [],
            tx: { body: "Address the message." },
        },
        {
            coordinate: "1/1/3", origin: "_plurnk", op: "read", status: 200, folded: [],
            target: { scheme: "ops", hostname: "alice", pathname: "/1/1" },
            rx: { content: "await plurnk.find({\"path\":\"*\"});\n\nawait plurnk.note({\"text\":\"Address the message.\"});", mimetype: "text/vnd.plurnk" },
        },
    ], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/1\/find · \d+$/m, "the survey has an operation coordinate");
    assert.match(out, /^### log:\/\/\/1\/1\/2\/note · \d+$/m, "the note has an operation coordinate");
    assert.match(out, /"origin":"_plurnk"/, "the operations preserve their kernel authorship");
    assert.match(out, /^### log:\/\/\/1\/1\/3\/read \(ops:\/\/alice\/1\/1\) · \d+$/m, "Turn 0's exact program arrives as an ordinary READ");
    assert.deepEqual(parseLogRecords(out).map(facts), [
        ["logPath", "origin", "tokens"],
        ["body", "lines", "logPath", "origin", "tokens"],
        ["body", "logPath", "modifiers", "origin", "path", "tokens"],
    ], "Turn 0 uses the same address-owned identity");
});

test("{§log-wire-format}: the Log is standard Markdown framing plus strict one-line JSON metadata", () => {
    const out = PacketWire.renderLog([
        { coordinate: "1/1/1", origin: "model", op: "find", status: 200, target: { scheme: "workspace", pathname: "" }, rx: { content: "[]", mimetype: "application/json" } }, // none: empty FIND, no body
        { coordinate: "1/1/2", origin: "model", op: "read", status: 200, initial_folded: [[1, -1]], target: { scheme: null, pathname: "/a.md" }, rx: { content: "alpha\nbeta", mimetype: "text/markdown", startLine: 1 } }, // suppressed: body hidden
        { coordinate: "1/1/3", origin: "model", op: "read", status: 200, folded: [], target: { scheme: null, pathname: "/b.md" }, rx: { content: "gamma", mimetype: "text/markdown", startLine: 1 } }, // visible: coordinate lines
    ], tok);
    assert.doesNotMatch(out, /````|"logPath"|"body"/, "the projection needs no code fence or duplicate identity/body fields");
    const arr = parseLogRecords(out) as Array<{ body?: string; tokens: number }>;
    assert.deepEqual(arr.map((row) => "body" in row), [false, false, true], "coordinate-line presence determines what is in context");
    assert.deepEqual(arr.map(facts), [
        ["logPath", "modifiers", "path", "tokens"],
        ["logPath", "modifiers", "path", "tokens"],
        ["body", "logPath", "modifiers", "path", "tokens"],
    ]);
    assert.ok(!("body" in arr[0]), "a none row has no body lines");
    assert.ok(!("body" in arr[1]) && arr[1].tokens > 0, "a suppressed row charges its retained metadata");
    assert.equal(arr[2].body, "1:gamma\n", "an open row carries its ordinary addressable projection after metadata");
});

test("{§log-wire-format}: each row exposes one exact current-context charge", () => {
    const entries = [
        { coordinate: "1/1/1", origin: "model", op: "find", status: 200, target: { scheme: "workspace", pathname: "" }, rx: { content: "[]", mimetype: "application/json" } },
        { coordinate: "1/1/2", origin: "model", op: "read", status: 200, initial_folded: [[1, -1]], target: { scheme: null, pathname: "/folded.md" }, rx: { content: "alpha\nbeta", mimetype: "text/markdown", startLine: 1 } },
        { coordinate: "1/1/3", origin: "model", op: "read", status: 200, folded: [], target: { scheme: null, pathname: "/open.md" }, rx: { content: "gamma", mimetype: "text/markdown", startLine: 1 } },
        { coordinate: "1/1/4", origin: "model", op: "read", status: 200, folded: [[2, 2]], target: { scheme: null, pathname: "/partial.md" }, rx: { content: "one\ntwo\nthree", mimetype: "text/markdown", startLine: 1 } },
    ];
    const rendered = PacketWire.renderLog(entries, tok);
    const rows = parseLogRecords(rendered) as Array<{ body?: string; tokens: number }>;

    assert.deepEqual(rows.map(facts), [
        ["logPath", "modifiers", "path", "tokens"],
        ["logPath", "modifiers", "path", "tokens"],
        ["body", "logPath", "modifiers", "path", "tokens"],
        ["body", "logPath", "modifiers", "path", "tokens", "trimmed"],
    ], "one charge per row; the metadata share is derivable, never serialized (#338)");
    for (const [index, row] of rows.entries()) {
        assert.ok(row.tokens > 0, "every materialized row reports its active cost");
        assert.equal(row.tokens, tok(PacketWire.renderLog([entries[index]], tok)));
    }
    assert.ok(!("body" in rows[1]) && rows[1].tokens > 0, "suppressed rows charge their metadata");
    for (const row of rows.slice(2)) {
        assert.ok("body" in row, "an open row carries its body");
        assert.ok(
            row.tokens > tok(row.body ?? ""),
            "an open row's active cost covers its rendered body plus its metadata",
        );
    }
});

test("{§tokenomics}: every retained log item is a reclaimable context target", () => {
    const entries = [
        { coordinate: "1/1/1", origin: "model", op: "read", status: 200, folded: [], target: { scheme: null, pathname: "/largest.md" }, rx: { content: "x".repeat(120), mimetype: "text/plain", startLine: 1 } },
        { coordinate: "1/1/2", origin: "model", op: "read", status: 200, initial_folded: [[1, -1]], target: { scheme: null, pathname: "/folded.md" }, rx: { content: "y".repeat(200), mimetype: "text/plain", startLine: 1 } },
        { coordinate: "1/1/3", origin: "model", op: "send", status: 102, folded: [], target: null, tx: { body: null } },
        { coordinate: "1/1/4", origin: "model", op: "read", status: 200, folded: [[2, 2]], target: { scheme: null, pathname: "/partial.md" }, rx: { content: "one\ntwo\nthree", mimetype: "text/plain", startLine: 1 } },
    ];
    const projected = PacketWire.renderLogWithAccounting(entries, tok);

    assert.equal(projected.content, PacketWire.renderLog(entries, tok), "accounting does not create a second wire projection");
    assert.deepEqual(
        projected.curationTargets.map(({ path }) => path),
        ["log:///1/1/1/read", "log:///1/1/2/read", "log:///1/1/3/send", "log:///1/1/4/read"],
        "bodyless and suppressed rows still have reclaimable metadata",
    );
    const rows = parseLogRecords(projected.content);
    for (const item of projected.curationTargets) {
        const row = rows.find(({ logPath }) => logPath === item.path);
        assert.ok(row !== undefined);
        assert.equal(row.tokens, item.tokens, "inventory active weight is the rendered row's own accounting");
    }
});

test("{§log-wire-format}: every rendered row is addressable", () => {
    assert.throws(
        () => PacketWire.renderLog([{
            coordinate: null, origin: "model", op: "read", status: 200,
            target: { scheme: null, pathname: "/unaddressed.md" },
            rx: { content: "orphan", mimetype: "text/plain", startLine: 1 },
        }], tok),
        /requires an addressable coordinate/,
    );
});

test("{§log-wire-format}: body coordinates prevent source Markdown from creating record boundaries", () => {
    const out = PacketWire.renderLog([{
        coordinate: "1/1/1", origin: "model", op: "read", status: 200,
        target: { scheme: null, pathname: "/doc.md" },
        rx: { content: "``````js\nx();\n``````\n\n### log:///9/9/9/read", mimetype: "text/markdown", startLine: 1 },
    }], tok);
    assert.match(out, /^### log:\/\/\/1\/1\/1\/read \(doc\.md\) · \d+\n/);
    assert.match(out, /1:``````js/);
    assert.match(out, /5:### log:\/\/\/9\/9\/9\/read$/);
    assert.equal(parseLogRecords(out).length, 1, "numbered source headings remain body content");
});

test("{§packet}: every body renders whole — NOTE, EDIT span, READ, FIND, observed READ", () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1} of a runaway emission`).join("\n");

    const shortOut = PacketWire.renderLog([
        { coordinate: "1/1/1", origin: "model", op: "note", status: 200, target: { scheme: null, pathname: "" }, tx: { body: "Tidy context, then read the loader." } },
    ], tok);
    assert.match(shortOut, /Tidy context, then read the loader\./, "a short NOTE renders in full");
    assert.doesNotMatch(shortOut, /"preview"/, "a complete body needs no preview extent");

    const planOut = PacketWire.renderLog([
        { coordinate: "1/1/1", origin: "model", op: "note", status: 200, target: { scheme: null, pathname: "" }, tx: { body: long } },
    ], tok);
    assert.match(planOut, /line 30 of a runaway/, "the model receives its complete NOTE text");
    assert.doesNotMatch(planOut, /"preview"/);

    const numberedSpan = Array.from({ length: 30 }, (_, i) => `${i + 1}:span line ${i + 1}`).join("\n");
    const editOut = PacketWire.renderLog([
        { coordinate: "1/1/2", origin: "model", op: "edit", status: 200, target: { scheme: "workspace", pathname: "/x" }, rx: { span: numberedSpan } },
    ], tok);
    assert.match(editOut, /span line 30/, "an environment-delta EDIT span renders whole");
    assert.equal(parseLogRecords(editOut)[0]?.preview, undefined);

    const readOut = PacketWire.renderLog([
        { coordinate: "1/1/3", origin: "model", op: "read", status: 200, target: { scheme: null, pathname: "/big.txt" }, rx: { content: long, mimetype: "text/plain", startLine: 1 } },
    ], tok);
    assert.match(readOut, /line 30 of a runaway/, "a long READ delivers full content");
    assert.doesNotMatch(readOut, /"preview"/);

    const findOut = PacketWire.renderLog([
        { coordinate: "1/1/4", origin: "model", op: "find", status: 200, target: { scheme: null, pathname: "" }, rx: { content: long, mimetype: "text/plain", startLine: 1 } },
    ], tok);
    assert.match(findOut, /line 30 of a runaway/, "a long FIND renders its full result");
    assert.doesNotMatch(findOut, /"preview"/);

    const pushedRead = PacketWire.renderLog([
        { coordinate: "1/1/5", origin: "_plurnk", op: "read", status: 200, target: { scheme: "sh", pathname: "/1/1/1/sh" }, rx: { content: long, mimetype: "text/plain", startLine: 1 } },
    ], tok);
    assert.match(pushedRead, /line 30 of a runaway/, "an engine-observed READ receives the same complete projection");
    assert.doesNotMatch(pushedRead, /"preview"/, "provenance does not introduce a hidden READ bound");
});

test("{§packet}: NOTE reaches the next model packet as literal authored text", () => {
    const note = "Verify the baseline schema.";
    const out = PacketWire.renderLog([
        { coordinate: "1/1/1", origin: "model", op: "note", status: 200, target: { scheme: null, pathname: "" }, tx: { body: note } },
    ], tok);

    assert.match(out, /1:Verify the baseline schema\./, "the model sees its authored working memory in the durable log");
    assert.deepEqual(parseLogRecords(out).map(facts), [["body", "lines", "logPath", "tokens"]], "the NOTE carries only its own record facts");
});

test("{§packet}: every body producer renders whole", () => {
    const long = Array.from({ length: 30 }, (_, i) => `producer line ${i + 1}`).join("\n");
    const numbered = Array.from({ length: 30 }, (_, i) => `${i + 1}:producer line ${i + 1}`).join("\n");
    const entries = [
        { op: null, origin: "model", target: null, attrs: { kind: "emissionAttempt" }, rx: { content: long, mimetype: "text/vnd.plurnk" } },
        { op: "send", origin: "model", target: null, tx: { body: { raw: long } } },
        { op: "work", origin: "model", target: { scheme: "session", pathname: "/reviewer" }, tx: { body: long } },
        { op: "fork", origin: "model", target: null, tx: { body: long } },
        { op: "sh", origin: "model", target: { scheme: "sh", pathname: "/1/1/1/sh" }, tx: { op: "sh", body: long } },
        { op: "edit", origin: "model", target: { scheme: "workspace", pathname: "/a" }, rx: { span: numbered } },
        { op: "extension", origin: "_plurnk", target: { scheme: "custom", pathname: "/result" }, rx: { content: long, mimetype: "text/plain" } },
    ];

    entries.forEach((entry, index) => {
        const coordinate = `1/2/${index + 1}`;
        const rendered = PacketWire.renderLog([{ coordinate, status: 200, ...entry }], tok);
        assert.match(rendered, /producer line 30/, `${entry.op} renders its whole body`);
        assert.doesNotMatch(rendered, /"preview"/, `${entry.op} is not previewed`);
    });
});

test("{§packet}: partial curation keeps canonical coordinates on a whole body", () => {
    const content = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n");
    const rendered = PacketWire.renderLog([{
        coordinate: "1/2/1",
        origin: "model",
        op: "send",
        status: 200,
        target: null,
        tx: { body: { raw: content } },
        folded: [[11, 14]],
    }], tok);
    assert.match(rendered, /10:line 10/);
    assert.doesNotMatch(rendered, /12:line 12/, "the curated lines are gone");
    assert.match(rendered, /15:line 15/, "the survivors keep their source coordinates");
    assert.match(rendered, /30:line 30/, "the whole remainder is shown");
    assert.match(rendered, /"trimmed":\["<11,14>"\]/);
    assert.doesNotMatch(rendered, /"preview"/);
});

test("{§tokenomics} structured mutation receipts bypass a second generic preview", () => {
    const numbered = [
        ...Array.from({ length: 10 }, (_, i) => i + 1),
        ...Array.from({ length: 10 }, (_, i) => i + 21),
    ].map((line) => `${line}:receipt line ${line}`).join("\n");
    const baseReceipt = receipt(numbered, "<6>");
    const editReceipt = {
        ...baseReceipt,
        before: 11,
        after: 30,
        effect: {
            ...baseReceipt.effect,
            source: "<6>",
            result: "<6,25>",
            removed: 1,
            inserted: 20,
        },
    };
    const entries = [
        {
            op: "edit",
            origin: "model",
            target: { scheme: "workspace", pathname: "/a" },
            rx: { receipt: editReceipt },
        },
        {
            op: "copy",
            origin: "model",
            target: { scheme: "workspace", pathname: "/b-source" },
            tx: {
                source: {
                    target: { scheme: "workspace", pathname: "/b-source" },
                    headers: null,
                    lineMarker: { marks: [2] },
                },
                destination: {
                    target: { scheme: "workspace", pathname: "/b" },
                    headers: null,
                    lineMarker: { marks: [2] },
                },
            },
            rx: { effects: [{ target: "workspace:///b", action: "update", receipt: editReceipt }] },
        },
        {
            op: "move",
            origin: "model",
            target: { scheme: "workspace", pathname: "/c-source" },
            tx: {
                source: {
                    target: { scheme: "workspace", pathname: "/c-source" },
                    headers: null,
                    lineMarker: { marks: [2] },
                },
                destination: {
                    target: { scheme: "workspace", pathname: "/c" },
                    headers: null,
                    lineMarker: { marks: [2] },
                },
            },
            rx: { effects: [{ target: "workspace:///c", action: "update", receipt: editReceipt }] },
        },
    ];

    entries.forEach((entry, index) => {
        const rendered = PacketWire.renderLog([{
            coordinate: `1/3/${index + 1}`,
            status: 200,
            ...entry,
        }], tok);
        assert.match(rendered, /30:receipt line 30/, `${entry.op} preserves its complete pre-bounded receipt context`);
        assert.doesNotMatch(rendered, /11:receipt/, "the source-coordinate jump remains the omission signal");
        assert.doesNotMatch(rendered, /"preview"/, `${entry.op} does not describe receipt coordinates as a partial READ`);
    });
});

test("{§message-arrival} {§tokenomics}: an arrival that landed renders whole; one that did not fit renders as its size", () => {
    const content = Array.from({ length: 80 }, (_, i) => `prompt ${i + 1} ${"x".repeat(32)}`).join("\n");
    const landed = { coordinate: "1/1/1", op: "send", origin: "_plurnk", source: "acp://operator/threads/t/messages/m1", attrs: { kind: "message" }, status: 200, tx: { body: { raw: content } }, rx: { status: 200 } };
    const unfit = { ...landed, coordinate: "1/1/2", source: "acp://operator/threads/t/messages/m2", attrs: { kind: "message", unfit: { lines: 80, tokens: 1000 } }, initial_folded: [[1, -1]] };
    const [whole, folded] = parseLogRecords(PacketWire.renderLog([landed, unfit], tok));
    assert.match(String(whole.body), /80:prompt 80/, "the arrival that fit is shown whole");
    assert.equal(whole.preview, undefined);
    assert.equal(whole.size, undefined);
    assert.equal(folded.body, undefined, "the arrival that did not fit shows no part of its body");
    assert.deepEqual(folded.size, { lines: 80, tokens: 1000 }, "its row is its size and its address");
    assert.equal(folded.preview, undefined);
});

test("{§log-wire-format}: Unicode and CRLF bodies render whole with canonical line numbering", () => {
    const emoji = parseLogRecords(PacketWire.renderLog([{ coordinate: "1/1/1", origin: "model", op: "send", status: 200, tx: { body: "😀abcdef" } }], tok))[0];
    assert.equal(emoji.body, "1:😀abcdef\n", "no character bound cuts a line, so no surrogate pair can be split");
    assert.equal(emoji.preview, undefined);
    const crlf = PacketWire.renderLog([{ coordinate: "1/1/1", origin: "model", op: "send", status: 200, tx: { body: "ab\r\ncdef" } }], tok);
    assert.match(crlf, /1:ab/);
    assert.match(crlf, /2:cdef/);
    assert.doesNotMatch(crlf, /\r2:/, "line numbering cannot split the CRLF pair");
    const sixteenTerminatedLines = `${Array.from({ length: 16 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
    const exact = PacketWire.renderLog([{ coordinate: "1/1/1", origin: "model", op: "send", status: 200, tx: { body: sixteenTerminatedLines } }], tok);
    assert.doesNotMatch(exact, /"preview"/);
    assert.doesNotMatch(exact, /17:/, "a trailing newline does not invent a seventeenth line");
});

test("{§log-wire-format}: a suppressed bounded body does not claim to display a chunk", () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
    const rendered = PacketWire.renderLog([{
        coordinate: "1/1/1",
        origin: "model",
        op: "send",
        status: 200,
        initial_folded: [[1, -1]],
        tx: { body: long },
    }], tok);

    assert.deepEqual(parseLogRecords(rendered).map(facts), [["lines", "logPath", "tokens"]]);
    const [row] = parseLogRecords(rendered);
    assert.equal(row?.tokens, tok(rendered), "the retained metadata is the only charge");
    assert.equal(row?.body, undefined, "the suppressed body is absent");
    assert.equal(row?.preview, undefined, "preview describes displayed content, not hidden canonical content");
});
});


describe("packet-inject", () => {
test("{§packet-inject} resolveInjectPath expands ~/, leaves absolute paths alone", () => {
    assert.equal(resolveInjectPath("~/notes.md"), join(homedir(), "notes.md"), "~/ → home dir");
    assert.equal(resolveInjectPath("/etc/notes.md"), "/etc/notes.md", "absolute path untouched");
});
});


describe("packet-extents", () => {
const weigh = (text: string): number => Math.ceil(text.length / 4);
const content = Array.from({ length: 30 }, (_, index) => `source line ${index + 1}`).join("\n");

test("{§log-wire-format}: successful retrievals format typed extents without changing their evidence", async (t) => {
    for (const { unit, total, returned, expected } of [
        { unit: "line", total: 602, returned: [1, 16], expected: "<1,16> of 602 lines" },
        { unit: "line", total: 35, returned: [1, 35], expected: "35 lines" },
        { unit: "line", total: 1, returned: [1, 1], expected: "1 line" },
        { unit: "line", total: 35, expected: "none of 35 lines" },
        { unit: "resource", total: 40, returned: [17, 32], expected: "<17,32> of 40 resources" },
        { unit: "resource", total: 0, expected: "0 resources" },
        { unit: "matchLocation", total: 40, returned: [17, 17], expected: "<17> of 40 match locations" },
        { unit: "byte", total: 4096, returned: [1, 16], expected: "<1,16> of 4096 bytes" },
    ]) {
        await t.test(expected, () => {
            const range = { unit, total, requested: [1, -1], ...(returned === undefined ? {} : { returned }) };
            const row = { coordinate: "1/2/3", op: "read", status: 200, target: { scheme: null, pathname: "sample" }, rx: { range, content: "" } };
            const original = structuredClone(row);
            const explicit = parseLogRecords(PacketWire.renderLog([row], weigh))[0];
            const automatic = parseLogRecords(PacketWire.renderLog([{ ...row, origin: "_plurnk" }], weigh))[0];
            assert.equal(explicit.range, expected);
            assert.equal(automatic.range, expected);
            assert.equal(explicit.region, undefined);
            assert.equal(explicit.lines, undefined);
            assert.deepEqual(row, original, "packet formatting does not mutate durable result facts");
        });
    }
});

test("{§log-wire-format}: a channel READ carrying its execution's failure formats its extent like any retrieval", () => {
    const problem = { type: "https://problems.plurnk.xyz/executor/subprocess/timeout", title: "Timeout", status: 504, detail: "'sh' timed out." };
    const range = { unit: "line", total: 3, requested: [1, 100], returned: [1, 3] };
    const row = { coordinate: "1/10/1", op: "read", status: 504, origin: "_plurnk", target: { scheme: "sh", pathname: "/8d5808a1" }, rx: { range, content: "a\nb\nc", problem, terminal: true } };
    const rendered = parseLogRecords(PacketWire.renderLog([row], weigh))[0];
    assert.equal(rendered.range, "3 lines", "the retrieval succeeded; only the execution failed");
});

test("{§log-wire-format}: READ acquisition, receipt trimming, and READ of the log keep distinct coordinates", async () => {
    const rx = await ReadResolve.resolve({ content, mimetype: "text/plain", lineMarker: { marks: [17, 18] } });
    const entry = { coordinate: "1/2/3", op: "read", status: rx.status, target: { scheme: null, pathname: "sample" }, rx };
    const original = structuredClone(rx);
    const whole = parseLogRecords(PacketWire.renderLog([entry], weigh))[0];
    assert.equal(whole.range, "<17,18> of 30 lines");
    assert.equal(whole.body, "17:source line 17\n18:source line 18\n");
    const scope = LogVisibility.resolveScope({ marks: [1] }, "log:///1/2/3/read", rx.content ?? "");
    assert.equal(scope.ok, true);
    const folded = LogVisibility.apply([], scope.range, TextCoordinates.lineCount(rx.content ?? ""));
    const rendered = PacketWire.renderLog([{ ...entry, folded }], weigh);
    const trimmed = parseLogRecords(rendered)[0];
    assert.equal(trimmed.range, whole.range, "curation does not rewrite acquisition evidence");
    assert.deepEqual(trimmed.trimmed, ["<1>"]);
    assert.equal(trimmed.folded, undefined);
    assert.equal(trimmed.body, "18:source line 18\n");
    assert.equal(trimmed.tokens, weigh(rendered), "the new metadata participates in exact row accounting");
    const reread = await ReadResolve.resolve({
        content: rx.content ?? "", mimetype: "text/plain", lineMarker: { marks: [1, -1] },
        visibleLines: LogVisibility.visibleLineOrdinals(folded, TextCoordinates.lineCount(rx.content ?? "")),
    });
    const observed = parseLogRecords(PacketWire.renderLog([{
        coordinate: "1/3/1", op: "read", status: reread.status,
        target: { scheme: "log", pathname: "/1/2/3/read" }, rx: reread,
    }], weigh))[0];
    assert.equal(observed.range, "<2> of 2 lines");
    assert.equal(observed.body, "2:source line 18\n");
    assert.deepEqual(rx, original, "the immutable acquisition retains both original source lines");
});

test("{§log-wire-format}: sparse acquisitions do not become complete merely by spanning both endpoints", async () => {
    const rx = await ReadResolve.resolve({ content, mimetype: "text/plain", lineMarker: { marks: [1, -1] }, visibleLines: [1, 15, 30] });
    const rendered = parseLogRecords(PacketWire.renderLog([{
        coordinate: "1/2/3", op: "read", status: rx.status, target: { scheme: null, pathname: "sample" }, rx,
    }], weigh))[0];
    assert.equal(rendered.range, "<1,30> of 30 lines");
    assert.match(String(rendered.body), /1:source line 1\n15:source line 15\n30:source line 30/);
});

test("{§log-wire-format}: mutation scopes are resolved by the producer, not reverse-parsed by the packet", () => {
    const original = "first\nsecond\nthird";
    const updated = "first\nreplacement\nextra\nthird";
    const receipt = projectEditReceipt(buildEditReceipt(original, updated, [{ marker: { marks: [2] }, body: "replacement\nextra" }]), 0);
    const retained = structuredClone(receipt);
    const row = parseLogRecords(PacketWire.renderLog([{
        coordinate: "1/2/3", op: "edit", status: 200, target: { scheme: null, pathname: "sample" }, rx: { receipt },
    }], weigh))[0];
    assert.equal(row.effect, "<2> -> <2,3>");
    assert.equal(row.range, undefined);
    assert.equal(row.change, "lines -1 +2");
    assert.equal(row.extent, "lines 3->4");
    assert.match(String(row.body), /2:replacement\n3:extra/);
    assert.deepEqual(receipt, retained);
});

test("{§packet-assembly}: userCachePrefixes isolates historical pre-emission log blocks and the final leading log prefix across text and native parts", async () => {
    const turn1Packet: RequestPacket = {
        weight: 0,
        attributions: [],
        sections: [
            { name: "definition", slot: "system", header: null, content: "The language", weight: 0 },
            { name: "log", slot: "user", header: "Log", content: "### log:///1/1/1/send · 8\n1: ## Session\n2: ## Members", weight: 0 },
            { name: "members", slot: "user", header: "Members", content: '{"members":1}', weight: 0 },
            { name: "session", slot: "user", header: "Session", content: '{"turn":1}', weight: 0 },
        ],
    };
    const turn1Wire = PacketWire.packetToWireMessages(turn1Packet);
    const turn1Prefixes = PacketWire.userCachePrefixes(turn1Packet);
    assert.ok(turn1Prefixes?.[1]?.kind === "chars");
    const turn1Durable = turn1Wire[1].content.slice(0, turn1Prefixes[1].length);
    const turn1Volatile = turn1Wire[1].content.slice(turn1Prefixes[1].length);

    // On Turn 2, PacketBuilder flushes the born-folded emission row (`log/1/1/2`) into its own
    // trailing user section before `emission-history/1/1/2`; `userCachePrefixes[1]` isolates `log`
    // so the historical user block[0] matches Turn 1's cached `turn1Durable` byte for byte!
    const turn2Packet: RequestPacket = {
        weight: 0,
        attributions: [],
        sections: [
            { name: "definition", slot: "system", header: null, content: "The language", weight: 0 },
            { name: "log", slot: "user", header: "Log", content: "### log:///1/1/1/send · 8\n1: ## Session\n2: ## Members", weight: 0 },
            { name: "log/1/1/2", slot: "user", header: null, content: "### log:///1/1/2/emission (ops://s1/1/1)", weight: 0 },
            { name: "emission-history/1/1/2", slot: "assistant", header: null, content: "await plurnk.kill({\"path\":\"log:///1/1/0\"});", weight: 0 },
            { name: "members", slot: "user", header: "Members", content: '{"members":1}', weight: 0 },
            { name: "session", slot: "user", header: "Session", content: '{"turn":2}', weight: 0 },
        ],
    };
    const turn2Wire = PacketWire.packetToWireMessages(turn2Packet);
    const turn2Prefixes = PacketWire.userCachePrefixes(turn2Packet);
    assert.deepEqual(turn2Prefixes, [
        undefined,
        { kind: "chars", length: turn1Durable.length },
        undefined,
        { kind: "chars", length: 0 },
    ]);
    const turn2Hist1Len = turn2Prefixes?.[1]?.kind === "chars" ? turn2Prefixes[1].length : 0;
    assert.equal(turn2Wire[1].content.slice(0, turn2Hist1Len), turn1Durable, "replayed user log block matches prior turn's cached prefix byte for byte");
    assert.equal(turn2Wire[1].content.slice(turn1Durable.length), "\n\n### log:///1/1/2/emission (ops://s1/1/1)");
    assert.equal(turn1Volatile, '\n\n## Members\n{"members":1}\n\n## Session\n{"turn":1}');

    // Bound native image attachment in the final user message reports exact durable part count before status parts,
    // and when replayed as a historical turn before a later emission, preserves those exact leading parts.
    const withImage: RequestPacket = {
        weight: 0,
        attributions: [],
        attachments: [{
            contentHash: "deadbeef",
            coordinate: "1/2/1",
            path: "shot.png",
            scheme: "file",
            pathname: "shot.png",
            mimetype: "image/png",
            kind: "image",
            section: "log/1/2/1",
            weight: 100,
        }],
        sections: [
            { name: "definition", slot: "system", header: null, content: "The language", weight: 0 },
            { name: "log", slot: "user", header: "Log", content: "### log:///1/1/1/send · 8", weight: 0 },
            { name: "log/1/1/2", slot: "user", header: null, content: "### log:///1/1/2/emission (ops://s1/1/1)", weight: 0 },
            { name: "emission-history/1/1/2", slot: "assistant", header: null, content: "await plurnk.read({\"path\":\"shot.png\"});", weight: 0 },
            { name: "log/1/2/1", slot: "user", header: null, content: "### log:///1/2/1/read · 100", weight: 0 },
            { name: "members", slot: "user", header: "Members", content: '{"members":1}', weight: 0 },
            { name: "session", slot: "user", header: "Session", content: '{"turn":2}', weight: 0 },
        ],
    };
    const imageMessages = await PacketWire.wireMessages(withImage, async () => new Uint8Array([1, 2, 3]), (kind) => kind === "image");
    const imagePrefixes = PacketWire.userCachePrefixes(withImage, (kind) => kind === "image");
    assert.deepEqual(imagePrefixes, [
        undefined,
        { kind: "chars", length: "## Log\n\n### log:///1/1/1/send · 8".length },
        undefined,
        { kind: "parts", count: 3 },
    ]);
    const finalParts = imageMessages.at(-1)!.content;
    assert.ok(Array.isArray(finalParts));
    assert.equal(finalParts.length, 5);
    assert.equal(finalParts[2].type, "file");
    assert.equal(finalParts[3].type, "text");
    assert.match(finalParts[3].text, /^\n\n## Members\n/u);
});

test("{§exec-stream} {§env-functionality}: settled stream READ receipts project admitted $PLURNK_ENV variable names and omit env when none mutated", () => {
    const withEnv = PacketWire.renderLog([{
        coordinate: "1/3/1",
        origin: "_plurnk",
        op: "read",
        status: 200,
        target: { scheme: "exec", pathname: "/sh/a1b2c3d4" },
        tx: "",
        rx: { status: 200, terminal: true, exitCode: 0, env: ["BUILD_ID", "MULTI"], content: "" },
    }], contentWeight);
    const withEnvMeta = JSON.parse(withEnv.split("\n")[1]);
    assert.deepEqual(withEnvMeta.env, ["BUILD_ID", "MULTI"]);
    assert.equal(withEnvMeta.terminal, true);
    assert.equal(withEnvMeta.exitCode, 0);

    const withoutEnv = PacketWire.renderLog([{
        coordinate: "1/3/2",
        origin: "_plurnk",
        op: "read",
        status: 200,
        target: { scheme: "exec", pathname: "/sh/b2c3d4e5" },
        tx: "",
        rx: { status: 200, terminal: true, exitCode: 0, content: "" },
    }], contentWeight);
    const withoutEnvMeta = JSON.parse(withoutEnv.split("\n")[1]);
    assert.equal(Object.hasOwn(withoutEnvMeta, "env"), false);

    assert.throws(() => PacketWire.renderLog([{
        coordinate: "1/3/3",
        origin: "_plurnk",
        op: "read",
        status: 200,
        target: { scheme: "exec", pathname: "/sh/c3d4e5f6" },
        tx: "",
        rx: { status: 200, terminal: true, exitCode: 0, env: [], content: "" },
    }], contentWeight), /malformed env list/u);
});

test("{§tokenomics} {§binary-parity} byteWindowRowTokens equals materialized rowTokens across decimal widths (#1891)", () => {
    for (const [start, end, total] of [[1, 1, 10], [1, 8, 40], [90, 120, 500], [980, 1024, 2048]] as const) {
        const count = end - start + 1;
        const sample = Uint8Array.from({ length: count }, (_, i) => (start + i) & 0xff);
        const range = { unit: "byte" as const, total, requested: [start, end] as [number, number], returned: [start, end] as [number, number] };
        const baseView = {
            coordinate: "1/2/3",
            origin: "model",
            op: "read",
            status: 200,
            target: { scheme: null, pathname: "vendor/archive.tar.gz" },
            tx: { op: "read", aside: "inspect bytes", target: { kind: "local", raw: "vendor/archive.tar.gz", fragment: null }, lineMarker: { marks: [start, end] }, matcher: null, headers: null, body: null },
        };
        const materialized = PacketWire.rowTokens({
            ...baseView,
            rx: { status: 200, content: ByteView.hexLines(sample), mimetype: "application/gzip", channel: "body", startLine: start, range, projection: "hex" },
        }, contentWeight);
        const unmaterialized = PacketWire.byteWindowRowTokens({
            ...baseView,
            rx: { status: 200, content: "00", mimetype: "application/gzip", channel: "body", startLine: start, range, projection: "hex" },
        }, start, end, contentWeight);
        assert.equal(unmaterialized, materialized, `range [${start},${end}]`);
    }
});
});
