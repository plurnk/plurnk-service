import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { PlurnkParser, parsePath, targetMembers } from "./index.ts";
import { PathSyntax, PlurnkParseError, SESSION_NAME } from "@plurnk/plurnk-contracts";

describe("parsepath", () => {
test("{§parser-boundary} {§path-syntax} parsePath: empty string returns null", () => {
    assert.equal(parsePath(""), null);
});

test("{§path-syntax} parsePath: bare path returns kind=local", () => {
    const p = parsePath("config/foo.xml");
    assert.ok(p);
    assert.equal(p?.kind, "local");
    if (p?.kind !== "local") return;
    assert.equal(p.raw, "config/foo.xml");
});

test("{§path-syntax} parsePath: glob bare path stays local", () => {
    const p = parsePath("**/*.json");
    assert.equal(p?.kind, "local");
});

test("{§path-syntax} parsePath: HTTPS retains full authority decomposition", () => {
    const p = parsePath("https://user:pw@example.com:8080/api?q=1#frag");
    assert.ok(p);
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.scheme, "https");
    assert.equal(p.username, "user");
    assert.equal(p.password, "pw");
    assert.equal(p.hostname, "example.com");
    assert.equal(p.port, 8080);
    assert.equal(p.pathname, "/api");
    assert.equal(p.query, "q=1");
    assert.equal(p.fragment, "frag");
});

test("{§path-syntax} parsePath: authority-less scheme uses three slashes — empty authority, leading-slash path", () => {
    const p = parsePath("workspace:///philosophy/existentialism/meaning");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.scheme, "workspace");
    assert.equal(p.hostname, null);
    assert.equal(p.pathname, "/philosophy/existentialism/meaning");
    assert.equal(p.port, null);
    assert.equal(p.username, null);
    assert.equal(p.password, null);
});

test("{§path-syntax} parsePath: two-slash URL parses the first segment as its host", () => {
    const p = parsePath("session://philosophy/meaning");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.hostname, "philosophy");
    assert.equal(p.pathname, "/meaning");
});

test("{§path-syntax} parsePath: empty-authority scheme preserves query and fragment", () => {
    const p = parsePath("wiki:///Paris?lang=fr#History");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.scheme, "wiki");
    assert.equal(p.hostname, null);
    assert.equal(p.pathname, "/Paris");
    assert.equal(p.query, "lang=fr");
    assert.equal(p.fragment, "History");
});

test("{§path-syntax} parsePath: nested addressing stays whole in pathname", () => {
    const p = parsePath("log:///1/turn/2/action/3/get");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.scheme, "log");
    assert.equal(p.hostname, null);
    assert.equal(p.pathname, "/1/turn/2/action/3/get");
});

test("{§path-syntax} parsePath: file:// stays authority-bearing", () => {
    const p = parsePath("file:///tmp/foo.txt");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.scheme, "file");
    assert.equal(p.hostname, null);
    assert.equal(p.pathname, "/tmp/foo.txt");
});

test("{§path-syntax} parsePath: throws PlurnkParseError on malformed URI", () => {
    assert.throws(
        () => parsePath("http://[bad"),
        (err) => err instanceof PlurnkParseError && err.source === "visitor",
    );
});

test("{§path-syntax} parsePath: default position has line/column = 0", () => {
    try {
        parsePath("http://[bad");
        assert.fail("expected throw");
    } catch (err) {
        if (!(err instanceof PlurnkParseError)) throw err;
        assert.equal(err.line, 0);
        assert.equal(err.column, 0);
    }
});

test("{§path-syntax} parsePath: explicit position propagates to error", () => {
    try {
        parsePath("http://[bad", { line: 7, column: 11 });
        assert.fail("expected throw");
    } catch (err) {
        if (!(err instanceof PlurnkParseError)) throw err;
        assert.equal(err.line, 7);
        assert.equal(err.column, 11);
    }
});

test("{§path-syntax} parsePath: query preserves ordering and duplicate names", () => {
    const p = parsePath("https://example.com/?q=1&lang=en&q=2");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.query, "q=1&lang=en&q=2");
});

test("{§path-syntax} parsePath: absent and explicitly empty queries remain distinct", () => {
    const absent = parsePath("https://example.com/");
    const empty = parsePath("https://example.com/?");
    if (absent?.kind !== "url" || empty?.kind !== "url") { assert.fail("expected urls"); return; }
    assert.equal(absent.query, null);
    assert.equal(empty.query, "");
});

test("{§path-syntax} parsePath: a question mark in a fragment does not create a query", () => {
    for (const raw of ["https://host/path#fragment?text", "workspace:///path#fragment?text"]) {
        const parsed = parsePath(raw);
        assert.equal(parsed?.kind, "url");
        if (parsed?.kind !== "url") return;
        assert.equal(parsed.query, null);
        assert.equal(parsed.fragment, "fragment?text");
    }
});

test("{§path-syntax} parsePath: brace glob protection never rewrites query or fragment slashes", () => {
    for (const raw of ["https://host?x=/{a,b}", "https://host#/{a,b}", "session://host?x=/{a,b}#/{c,d}", "https://host/{path}?x=/{a,b}#/{c,d}"]) {
        const expected = new URL(raw);
        const parsed = parsePath(raw);
        assert.equal(parsed?.kind, "url");
        if (parsed?.kind !== "url") return;
        assert.equal(parsed.query, expected.search ? expected.search.slice(1) : null);
        assert.equal(parsed.fragment, expected.hash ? expected.hash.slice(1) : null);
        assert.equal(parsed.pathname, expected.pathname.replaceAll("%7B", "{").replaceAll("%7D", "}"));
    }
});

test("{§path-syntax} parsePath: hash-leading spellings are ordinary local paths", () => {
    for (const raw of ["#stdout", "#draft.*#i", "#issue\\#42#"]) {
        const p = parsePath(raw);
        assert.equal(p?.kind, "local");
        assert.equal(p?.raw, raw);
    }
});

test("{§path-syntax} parsePath: a bare local path with literal braces is left untouched (no split)", () => {
    const p = parsePath("config/a{b}.txt");
    assert.equal(p?.kind, "local");
    if (p?.kind !== "local") return;
    assert.equal(p.raw, "config/a{b}.txt");
});

test("{§path-syntax} parsePath: schemed brace globs remain path syntax and encoded braces remain literal", () => {
    const glob = parsePath("log:///1/[1-7]/*/{NOTE,READ}");
    assert.equal(glob?.kind, "url");
    if (glob?.kind !== "url") return;
    assert.equal(glob.pathname, "/1/[1-7]/*/{NOTE,READ}");
    assert.equal(PathSyntax.hasGlob(glob.pathname), true);

    const literal = parsePath("log:///1/%7BNOTE,READ%7D");
    assert.equal(literal?.kind, "url");
    if (literal?.kind !== "url") return;
    assert.equal(literal.pathname, "/1/%7BNOTE,READ%7D");
    assert.equal(PathSyntax.hasGlob(literal.pathname), false);
});

test("{§path-syntax} malformed URL diagnostics do not relay native parser text or credentials", () => {
    assert.throws(
        () => parsePath("https://uri-user:uri-password@[bad"),
        (error) => error instanceof PlurnkParseError
            && error.source === "visitor"
            && error.message === 'Invalid URI "https://[bad" in `path`.'
            && error.recovery === 'path: "path/to/file"',
    );
});

// {§path-syntax} Scheme-generic decomposition keeps the WebSocket surface reachable.
test("{§path-syntax} parsePath: ws:// and wss:// decompose as UrlPath (scheme, host, port, query)", () => {
    const ws = parsePath("ws://api.example.com/feed");
    assert.equal(ws?.kind, "url");
    if (ws?.kind !== "url") return;
    assert.equal(ws.scheme, "ws");
    assert.equal(ws.hostname, "api.example.com");
    assert.equal(ws.pathname, "/feed");

    const wss = parsePath("wss://api.example.com:8443/feed?room=x");
    assert.equal(wss?.kind, "url");
    if (wss?.kind !== "url") return;
    assert.equal(wss.scheme, "wss");
    assert.equal(wss.port, 8443);
    assert.equal(wss.query, "room=x");
});

test("{§path-syntax} parsePath: the ws op trio (READ open+stream, SEND push, KILL close) parses to url targets", () => {
    const src = [
        'await plurnk.read({ path: "ws://api.example.com/feed" });',
        'await plurnk.send({ target: "wss://api.example.com/feed", text: "hello" });',
        'await plurnk.kill({ path: "ws://api.example.com/feed" });',
    ].join("\n");
    const result = PlurnkParser.parseStatements(src);
    assert.equal(result.items.filter((i) => i.kind === "error").length, 0);
    const schemes = result.items
        .filter((i): i is Extract<typeof i, { kind: "statement" }> => i.kind === "statement")
        .map((i) => ("target" in i.statement && i.statement.target?.kind === "url" ? i.statement.target.scheme : null));
    assert.deepEqual(schemes, ["ws", "wss", "ws"]);
});

test("{§path-syntax}: parser preserves session authority case and underscores", () => {
    const upper = parsePath("session://Approach_A/x");
    const lower = parsePath("session://approach_a/x");
    if (upper?.kind !== "url" || lower?.kind !== "url") { assert.fail("both must decompose"); return; }
    assert.equal(upper.hostname, "Approach_A");
    assert.equal(lower.hostname, "approach_a");
    assert.notEqual(upper.hostname, lower.hostname);
});

for (const authority of ["!", "a.b", "a+b"]) test(`{§path-syntax}: URL authority ${authority} decomposes independently of the mintable alphabet`, () => {
    const p = parsePath(`session://${authority}/draft`);
    if (p?.kind !== "url") { assert.fail("authority must decompose"); return; }
    assert.equal(p.hostname, authority);
    assert.ok(!SESSION_NAME.test(authority));
});

test("{§path-syntax}: underscore-bearing runtime schemes decompose as UrlPath and preserve lowercase scheme", () => {
    const p = parsePath("CUSTOM_RUNTIME:///12345678#results");
    if (p?.kind !== "url") { assert.fail("expected url"); return; }
    assert.equal(p.scheme, "custom_runtime");
    assert.equal(p.hostname, null);
    assert.equal(p.pathname, "/12345678");
    assert.equal(p.fragment, "results");
});

test("{§parse-recovery} {§path-syntax}: triple-slash skill:/// URIs recover to authority-form skill://<name>/... (#668)", () => {
    const doc = parsePath("skill:///energy-unit-commitment/SKILL.md");
    assert.equal(doc?.kind, "url");
    if (doc?.kind !== "url") return;
    assert.equal(doc.scheme, "skill");
    assert.equal(doc.hostname, "energy-unit-commitment");
    assert.equal(doc.pathname, "/SKILL.md");
    assert.equal(doc.raw, "skill://energy-unit-commitment/SKILL.md");

    const wild = parsePath("skill:///*/SKILL.md");
    assert.equal(wild?.kind, "url");
    if (wild?.kind !== "url") return;
    assert.equal(wild.hostname, "*");
    assert.equal(wild.pathname, "/SKILL.md");

    const bare = parsePath("skill:///my-skill");
    assert.equal(bare?.kind, "url");
    if (bare?.kind !== "url") return;
    assert.equal(bare.hostname, "my-skill");
    assert.equal(bare.pathname, "");

    const empty = parsePath("skill:///");
    assert.equal(empty?.kind, "url");
    if (empty?.kind !== "url") return;
    assert.equal(empty.hostname, null);
    assert.equal(empty.pathname, "/");

    const multi = targetMembers(parsePath("skill:///a/SKILL.md,skill:///b/SKILL.md")!);
    assert.equal(multi.length, 2);
    assert.deepEqual(
        multi.map((m) => (m.kind === "url" ? [m.hostname, m.pathname] : null)),
        [["a", "/SKILL.md"], ["b", "/SKILL.md"]],
    );
});

test("{§reno} {§path-syntax}: echoed <scheme://...> autolinks and <scheme://...> — label resource_link receipts unwrap to canonical UrlPath (#1884)", () => {
    const bareAutolink = parsePath("<auditor_peer:///resources/plurnk%3A%2F%2F%2Fmessages%2F401f917c%2F1%2F21%2F0%2Fcertificate.md>");
    assert.equal(bareAutolink?.kind, "url");
    if (bareAutolink?.kind !== "url") return;
    assert.equal(bareAutolink.scheme, "auditor_peer");
    assert.equal(bareAutolink.hostname, null);
    assert.equal(
        bareAutolink.pathname,
        "/resources/plurnk%3A%2F%2F%2Fmessages%2F401f917c%2F1%2F21%2F0%2Fcertificate.md",
    );
    assert.equal(
        bareAutolink.raw,
        "auditor_peer:///resources/plurnk%3A%2F%2F%2Fmessages%2F401f917c%2F1%2F21%2F0%2Fcertificate.md",
    );

    const labeledReceipt = parsePath(
        "<auditor_peer:///resources/plurnk%3A%2F%2F%2Fmessages%2F401f917c%2F1%2F21%2F0%2Fcertificate.md> — certificate.md",
    );
    assert.equal(labeledReceipt?.kind, "url");
    if (labeledReceipt?.kind !== "url") return;
    assert.equal(labeledReceipt.scheme, "auditor_peer");
    assert.equal(labeledReceipt.raw, bareAutolink.raw);

    const lowered = PlurnkParser.lowerMcpCall({
        name: "mcp",
        arguments: {
            server: "plurnk",
            tool: "read",
            aside: "read attached certificate",
            arguments: {
                path: "<auditor_peer:///resources/plurnk%3A%2F%2F%2Fmessages%2F401f917c%2F1%2F21%2F0%2Fcertificate.md> — certificate.md",
                range: "1,-1",
            },
        },
    });
    assert.equal(lowered.items.length, 1);
    assert.equal(lowered.items[0]?.kind, "statement");
    if (lowered.items[0]?.kind !== "statement") return;
    const reflected = PlurnkParser.toMcpCall(lowered.items[0].statement);
    assert.deepEqual(reflected, {
        server: "plurnk",
        tool: "read",
        aside: "read attached certificate",
        arguments: {
            path: "auditor_peer:///resources/plurnk%3A%2F%2F%2Fmessages%2F401f917c%2F1%2F21%2F0%2Fcertificate.md",
            range: "1,-1",
        },
    });
});
});
