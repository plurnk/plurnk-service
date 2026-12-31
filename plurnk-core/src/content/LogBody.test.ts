import test from "node:test";
import assert from "node:assert/strict";
import LogBody from "./LogBody.ts";

const content = (value: string, mimetype = "text/markdown") => ({
    content: value,
    mimetype,
});

const receipt = (context: string, requested = "<2>") => ({
    revision: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
    unit: "lines",
    before: 2,
    after: 2,
    effect: {
        requested,
        source: "<2>",
        result: "<2>",
        removed: 1,
        inserted: 1,
        context,
    },
});
const creationReceipt = (context: string) => {
    const base = receipt(context, "<1,-1>");
    return {
        ...base,
        before: 0,
        after: 1,
        effect: {
            ...base.effect,
            source: "<1,1,1,1>",
            result: "<1>",
            removed: 0,
            inserted: 1,
        },
    };
};

test("{§zero-width-column-one-insert} LogBody resolves built-in result-backed bodies", () => {
    for (const op of ["read", "find", "bare", "prompt"]) {
        assert.deepEqual(
            LogBody.resolve({ op, tx: "", rx: content(`${op} body`) }),
            { content: `${op} body`, mimetype: "text/markdown", startLine: 1, provenance: "returned" },
            op,
        );
    }

    assert.deepEqual(
        LogBody.resolve({ op: null, attrs: { kind: "emissionAttempt" }, tx: "", rx: content("model body") }),
        { content: "model body", mimetype: "text/markdown", startLine: 1, provenance: "authored" },
        "the rejected-attempt kind owns its result-backed body without inventing an op",
    );

    assert.throws(
        () => LogBody.resolve({ op: null, attrs: { kind: "initialization" }, tx: "", rx: content("initialization body") }),
        /attrs\.kind=emissionAttempt/,
        "initialization is an ordinary operation turn, never an actionless receipt",
    );

    assert.deepEqual(
        LogBody.resolve({
            op: "edit",
            tx: { body: "input" },
            rx: {
                receipt: receipt("10:before\n11:after"),
            },
        }),
        { content: "10:before\n11:after", mimetype: "text/plain", startLine: null, provenance: "returned" },
    );

    assert.deepEqual(
        LogBody.resolve({
            op: "edit",
            tx: { body: "model edit" },
            rx: {
                receipt: {
                    revision: receipt("").revision,
                    unit: "lines",
                    before: 4,
                    after: 2,
                    disposition: "superseded",
                    requested: "<2>",
                    replacement: {
                        requested: "<1,-1>",
                        source: "<1,4>",
                        result: "<1,2>",
                        removed: 4,
                        inserted: 2,
                        context: "1:reviewer\n2:replacement",
                    },
                },
            },
        }),
        { content: "1:reviewer\n2:replacement", mimetype: "text/plain", startLine: null, provenance: "returned" },
    );

    assert.equal(
        LogBody.resolve({
            op: "edit",
            tx: { body: "another model edit" },
            rx: {
                receipt: {
                    revision: receipt("").revision,
                    unit: "lines",
                    before: 4,
                    after: 2,
                    disposition: "superseded",
                    requested: "<4>",
                },
            },
        }).content,
        "",
        "only the proposal-owning row carries reviewer replacement context",
    );

    for (const [op, rx] of [
        ["edit", { span: "1:edited" }],
    ] as const) {
        assert.equal(LogBody.resolve({ op, tx: "", rx }).content, Object.values(rx)[0], op);
    }
});

test("{§tokenomics} LogBody weighs complete canonical content without persistence-envelope or presentation overhead", () => {
    const row = {
        op: "read",
        tx: JSON.stringify({ op: "read", target: "notes.md" }),
        rx: JSON.stringify({ status: 200, content: "alpha\nbeta", mimetype: "text/plain" }),
        mimetypeTx: "application/json",
        mimetypeRx: "application/json",
    };
    assert.equal(LogBody.weight(row, (text) => text.length), "alpha\nbeta".length);
    assert.equal(
        LogBody.weight({ op: "error", tx: "", rx: { status: 500, problem: { detail: "metadata only" } } }, (text) => text.length),
        0,
        "a bodyless Problem does not acquire envelope weight",
    );
});

test("{§zero-width-column-one-insert} LogBody resolves COPY/MOVE bodies only from ordered textual effects", () => {
    assert.deepEqual(
        LogBody.resolve({
            op: "copy",
            tx: "",
            rx: {
                effects: [{
                    target: "workspace:///destination",
                    action: "update",
                    receipt: receipt("1:before\n2:copied"),
                }],
            },
        }),
        { content: "1:before\n2:copied", mimetype: "text/plain", startLine: null, provenance: "returned" },
    );
    assert.deepEqual(
        LogBody.resolve({
            op: "copy",
            tx: "",
            rx: {
                effects: [{
                    target: "workspace:///created",
                    action: "create",
                    receipt: creationReceipt("1:copied"),
                }],
            },
        }),
        { content: "1:copied", mimetype: "text/plain", startLine: null, provenance: "returned" },
    );
    assert.deepEqual(
        LogBody.resolve({
            op: "move",
            tx: "",
            rx: {
                effects: [
                    {
                        target: "workspace:///destination",
                        action: "update",
                        receipt: receipt("1:destination", "<1>"),
                    },
                    {
                        target: "workspace:///source",
                        action: "update",
                        receipt: receipt("1:source", "<2>"),
                    },
                ],
            },
        }),
        {
            content: "1:destination\n1:source",
            provenance: "returned",
            mimetype: "text/plain",
            startLine: null,
        },
    );
    assert.equal(
        LogBody.resolve({
            op: "move",
            tx: "",
            rx: {
                effects: [
                    { target: "workspace:///destination", action: "create" },
                    { target: "workspace:///source", action: "delete" },
                ],
            },
        }).content,
        "",
        "whole-channel effects have no invented textual receipt",
    );
});

test("{§op-invariants}: LogBody projects scoped entry KILL through the ordinary EDIT receipt", () => {
    const base = receipt("8:before\n9:after", "<9,10>");
    const rx = { receipt: { ...base, before: 12, after: 10, effect: {
        ...base.effect, removed: 2, inserted: 0, removedText: "deleted\nlines",
    } } };
    assert.deepEqual(
        LogBody.resolve({ op: "kill", tx: "", rx }),
        { content: "8:before\n9:after", mimetype: "text/plain", startLine: null, provenance: "returned" },
    );
    assert.deepEqual(
        LogBody.resolve({ op: "kill", tx: "", rx }),
        LogBody.resolve({ op: "edit", tx: { body: "" }, rx }),
    );
    for (const bodyless of [{ status: 200 }, { status: 200, span: "not an entry edit receipt" }]) {
        assert.equal(LogBody.resolve({ op: "kill", tx: "", rx: bodyless }).content, "");
    }
});

test("{§edit-result-receipt-projection} LogBody rejects malformed EDIT, KILL and COPY/MOVE result receipts", () => {
    for (const op of ["edit", "kill"]) {
        assert.throws(
            () => LogBody.resolve({ op, tx: "", rx: { receipt: { effect: { context: "x" } } } }),
            /EDIT receipt/,
        );
    }
    assert.throws(
        () => LogBody.resolve({ op: "copy", tx: "", rx: { effects: [] } }),
        /non-empty array/,
    );
});

test("{§zero-width-column-one-insert} LogBody resolves built-in statement-backed and pushed bodies", () => {
    assert.equal(LogBody.resolve({ op: "sh", tx: { body: "jq ." }, rx: null }).content, "jq .");

    for (const op of ["send", "work", "fork"]) {
        assert.equal(LogBody.resolve({ op, tx: { body: `${op} body` }, rx: null }).content, `${op} body`, op);
    }

    for (const op of ["note", "wait"]) {
        assert.deepEqual(
            LogBody.resolve({ op, tx: { body: "Retain this.\nAnd this." }, rx: null }),
            { content: "Retain this.\nAnd this.", mimetype: "text/plain", startLine: 1, provenance: "authored" },
        );
        assert.deepEqual(
            LogBody.resolve({ op, tx: { body: null }, rx: null }),
            { content: "", mimetype: "text/plain", startLine: 1, provenance: "authored" },
        );
        assert.throws(() => LogBody.resolve({ op, tx: { body: [] }, rx: null }), { name: "TypeError", message: `A durable ${op} row carries a non-text body.` });
    }

    assert.equal(
        LogBody.resolve({ op: "send", tx: "", rx: "child deliverable", mimetypeRx: "text/markdown" }).content,
        "child deliverable",
    );
    assert.equal(
        LogBody.resolve({ op: "error", tx: "", rx: { message: "failure detail" } }).content,
        "failure detail",
    );
});

test("{§zero-width-column-one-insert} LogBody treats a completion observation as an ordinary READ", () => {
    for (const attrs of [undefined, { kind: "loop_termination", terminatedBy: "cancel" }]) {
        assert.deepEqual(LogBody.resolve({
            op: "read", attrs, tx: "",
            rx: { status: 499, content: "[ session cancelled ] Stopped.", mimetype: "text/markdown", startLine: 1 },
            mimetypeRx: "application/json",
        }), { content: "[ session cancelled ] Stopped.", mimetype: "text/markdown", startLine: 1, provenance: "returned" });
    }
});

test("{§zero-width-column-one-insert} LogBody gives extension rows the same structural body contract", () => {
    assert.deepEqual(
        LogBody.resolve({ op: "extension", tx: "", rx: content("extension result", "text/plain") }),
        { content: "extension result", mimetype: "text/plain", startLine: 1, provenance: "returned" },
    );
    assert.deepEqual(
        LogBody.resolve({ op: "extension", tx: { body: "extension statement" }, rx: null, mimetypeTx: "text/markdown" }),
        { content: "extension statement", mimetype: "text/markdown", startLine: 1, provenance: "authored" },
    );
    assert.equal(LogBody.resolve({ op: "extension", tx: "", rx: null }).content, "");
});

test("{§packet} LogBody decodes persisted JSON envelopes before resolving", () => {
    assert.deepEqual(
        LogBody.resolve({
            op: "read",
            tx: "",
            rx: JSON.stringify({ content: "persisted", mimetype: "text/markdown", startLine: null }),
            mimetypeRx: "application/json",
        }),
        { content: "persisted", mimetype: "text/markdown", startLine: null, provenance: "returned" },
    );
});

test("{§edit-result-receipt-projection} a pattern batch's first and last contexts are one body with a coordinate on every line", () => {
    const first = receipt("1<@aaaaa>alphA\n2<@bbbbb>betA");
    const last = { ...first.effect, requested: "<4,5,4,6>", source: "<4,5,4,6>", result: "<4,5,4,6>", context: "3<@ccccc>gammA\n4<@ddddd>deltA" };
    assert.deepEqual(
        LogBody.resolve({ op: "edit", tx: { body: "A" }, rx: { status: 200, matched: 4, receipt: first, last } }),
        { content: "1<@aaaaa>alphA\n2<@bbbbb>betA\n3<@ccccc>gammA\n4<@ddddd>deltA", mimetype: "text/plain", startLine: null, provenance: "returned" },
        "the boundaries follow each other; a blank line would be an unframed packet line",
    );
    assert.deepEqual(
        LogBody.resolve({ op: "edit", tx: { body: "A" }, rx: { status: 200, matched: 4, receipt: first, last: { ...last, context: first.effect.context } } }),
        { content: "1<@aaaaa>alphA\n2<@bbbbb>betA", mimetype: "text/plain", startLine: null, provenance: "returned" },
        "a last boundary whose context equals the first's is shown once",
    );
});

test("{§derivation-dedup-parallel} LogBody.readable marks sliced, previewed, pattern-matched, and folded read rows partial while keeping full reads and paged finds whole (#1875)", () => {
    const fullRead = LogBody.readable({
        op: "read",
        tx: { op: "read" },
        rx: {
            content: "{\"ok\":true}\n",
            mimetype: "application/json",
            startLine: 1,
            region: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 12 },
            range: { unit: "line", total: 1, requested: [1, 200], returned: [1, 1] },
        },
    }, []);
    assert.equal(fullRead.partial, false);

    const previewRead = LogBody.readable({
        op: "read",
        tx: { op: "read" },
        rx: { content: "{\n  \"a\": 1\n", mimetype: "application/json", startLine: 1, range: { unit: "line", total: 50, requested: [1, 2], returned: [1, 2] } },
    }, []);
    assert.equal(previewRead.partial, true);

    const offsetRead = LogBody.readable({
        op: "read",
        tx: { op: "read" },
        rx: { content: "  \"b\": 2\n}", mimetype: "application/json", startLine: 10 },
    }, []);
    assert.equal(offsetRead.partial, true);

    const foldedRead = LogBody.readable({
        op: "read",
        tx: { op: "read" },
        rx: { content: "{\n  \"a\": 1,\n  \"b\": 2\n}", mimetype: "application/json", startLine: 1 },
    }, [[2, 3]]);
    assert.equal(foldedRead.partial, true);

    const pagedFind = LogBody.readable({
        op: "find",
        tx: { op: "find" },
        rx: { content: "[{\"path\":\"a.ts\"}]", mimetype: "application/json", startLine: 1, range: { unit: "item", total: 10, requested: [1, 1], returned: [1, 1] } },
    }, []);
    assert.equal(pagedFind.partial, false, "paged find bodies remain complete JSON arrays unless folded");
});
