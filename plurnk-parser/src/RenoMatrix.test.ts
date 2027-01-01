import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { PlurnkStatement } from "@plurnk/plurnk-contracts";
import { PlurnkParser, parsePath } from "./index.ts";
import type { McpToolCallPayload } from "./ExpressionSerializer.ts";

const singleStatement = (result: ReturnType<typeof PlurnkParser.lowerMcpCall>): PlurnkStatement => {
    assert.equal(result.items.length, 1, `expected 1 item, got ${JSON.stringify(result.items)}`);
    const [first] = result.items;
    assert.equal(first.kind, "statement", `expected statement, got ${JSON.stringify(first)}`);
    return first.statement;
};

interface MatrixCase {
    readonly label: string;
    readonly call: { readonly name: string; readonly arguments: unknown };
    readonly executors?: readonly string[];
    readonly expectedCall: McpToolCallPayload;
    readonly expectedOps: string;
}

describe("Reflective Emission Normalization (RENO) matrix ({§reno})", () => {
    test("{§reno} {§parser-lowering}: verb-aware coordinate normalization, cold introspection, file/search reflexes, server aliases, and reflection closure (#683)", () => {
        const cases: readonly MatrixCase[] = [
            // 1. Coordinate & range normalization (verb-aware non-destructive bias)
            {
                label: "edit '@hash,1' normalizes to column-1 whole-line insert",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "insert before anchor",
                        arguments: { path: "src/app.ts", range: "@ZMMe2,1", text: "import x from 'y';\n" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "insert before anchor",
                    arguments: { path: "src/app.ts", range: "@ZMMe2,1,@ZMMe2,1", text: "import x from 'y';\n" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"@ZMMe2,1,@ZMMe2,1","text":"import x from \'y\';\\n"}) // insert before anchor',
            },
            {
                label: "edit '3,1' normalizes to column-1 whole-line insert instead of single-line overwrite",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "insert at line 3",
                        arguments: { path: "src/app.ts", range: "3,1", text: "// header\n" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "insert at line 3",
                    arguments: { path: "src/app.ts", range: "3,1,3,1", text: "// header\n" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"3,1,3,1","text":"// header\\n"}) // insert at line 3',
            },
            {
                label: "edit '1,1' remains line-1 span [1,1]",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "replace line 1",
                        arguments: { path: "src/app.ts", range: "1,1", text: "// first" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "replace line 1",
                    arguments: { path: "src/app.ts", range: "1,1", text: "// first" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"1,1","text":"// first"}) // replace line 1',
            },
            {
                label: "edit '20,5' retains count recovery [20,24] and '3,+1' retains relative offset [3,4]",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "replace 5 lines",
                        arguments: { path: "src/app.ts", range: "20,5", text: "block" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "replace 5 lines",
                    arguments: { path: "src/app.ts", range: "20,24", text: "block" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"20,24","text":"block"}) // replace 5 lines',
            },
            {
                label: "read '3,1' retains non-mutating count recovery [3,3]",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "read",
                        aside: "read line 3",
                        arguments: { path: "src/app.ts", range: "3,1" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "read line 3",
                    arguments: { path: "src/app.ts", range: "3,3" },
                },
                expectedOps: 'plurnk.read({"path":"src/app.ts","range":"3,3"}) // read line 3',
            },
            {
                label: "copy destination '3,1' normalizes to '3,1,3,1' while source '3,1' retains '3,3'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "copy",
                        aside: "splice line 3",
                        arguments: {
                            from: { path: "a.ts", range: "3,1" },
                            to: { path: "b.ts", range: "3,1" },
                        },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "copy",
                    aside: "splice line 3",
                    arguments: {
                        from: { path: "a.ts", range: "3,3" },
                        to: { path: "b.ts", range: "3,1,3,1" },
                    },
                },
                expectedOps: 'plurnk.copy({"from":{"path":"a.ts","range":"3,3"},"to":{"path":"b.ts","range":"3,1,3,1"}}) // splice line 3',
            },
            {
                label: "read '0,-1' normalizes to whole-entry '1,-1'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "read",
                        aside: "whole file",
                        arguments: { path: "README.md", range: "0,-1" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "whole file",
                    arguments: { path: "README.md", range: "1,-1" },
                },
                expectedOps: 'plurnk.read({"path":"README.md","range":"1,-1"}) // whole file',
            },
            // 2. Cold introspection probes & file/search verb reflexes
            {
                label: "plurnk.describe({}) normalizes to plurnk.read mcp:///plurnk.md",
                call: {
                    name: "mcp",
                    arguments: { server: "plurnk", tool: "describe", aside: "discover tools", arguments: {} },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "discover tools",
                    arguments: { path: "mcp:///plurnk.md" },
                },
                expectedOps: 'plurnk.read({"path":"mcp:///plurnk.md"}) // discover tools',
            },
            {
                label: "plurnk.help({ tool: 'edit' }) normalizes to plurnk.read mcp:///plurnk/edit.json",
                call: {
                    name: "mcp",
                    arguments: { server: "plurnk", tool: "help", aside: "edit manual", arguments: { tool: "edit" } },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "edit manual",
                    arguments: { path: "mcp:///plurnk/edit.json" },
                },
                expectedOps: 'plurnk.read({"path":"mcp:///plurnk/edit.json"}) // edit manual',
            },
            {
                label: "empty-arg plurnk.list({}) normalizes to plurnk.read mcp:///plurnk.md",
                call: {
                    name: "mcp",
                    arguments: { server: "plurnk", tool: "list", aside: "list targets", arguments: {} },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "list targets",
                    arguments: { path: "mcp:///plurnk.md" },
                },
                expectedOps: 'plurnk.read({"path":"mcp:///plurnk.md"}) // list targets',
            },
            {
                label: "bare wire tool 'glob' with pattern normalizes to plurnk.find path glob",
                call: {
                    name: "glob",
                    arguments: { aside: "find markdown", pattern: "*.md" },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "find markdown",
                    arguments: { path: "*.md" },
                },
                expectedOps: 'plurnk.find({"path":"*.md"}) // find markdown',
            },
            {
                label: "plurnk.glob({ path: 'src', pattern: '*.ts' }) joins directory and glob",
                call: {
                    name: "mcp",
                    arguments: { server: "plurnk", tool: "glob", aside: "ts files", arguments: { path: "src", pattern: "*.ts" } },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "ts files",
                    arguments: { path: "src/*.ts" },
                },
                expectedOps: 'plurnk.find({"path":"src/*.ts"}) // ts files',
            },
            {
                label: "plurnk.ls({ path: 'src' }) normalizes to shallow directory wildcard 'src/*'",
                call: {
                    name: "mcp",
                    arguments: { server: "plurnk", tool: "ls", aside: "list src", arguments: { path: "src" } },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "list src",
                    arguments: { path: "src/*" },
                },
                expectedOps: 'plurnk.find({"path":"src/*"}) // list src',
            },
            {
                label: "plurnk.list_dir({ dir: 'src', recursive: true }) normalizes to 'src/**'",
                call: {
                    name: "mcp",
                    arguments: { server: "plurnk", tool: "list_dir", aside: "walk src", arguments: { dir: "src", recursive: true } },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "walk src",
                    arguments: { path: "src/**" },
                },
                expectedOps: 'plurnk.find({"path":"src/**"}) // walk src',
            },
            {
                label: "plurnk.grep({ query: 'TODO', dir: 'src', include: '*.ts', ignoreCase: true }) normalizes to plurnk.find",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "grep",
                        aside: "find todos",
                        arguments: { query: "TODO", dir: "src", include: "*.ts", ignoreCase: true },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "find todos",
                    arguments: { path: "src/**/*.ts", pattern: "/TODO/i" },
                },
                expectedOps: 'plurnk.find({"path":"src/**/*.ts","pattern":"/TODO/i"}) // find todos',
            },

            // 3. Server-slot & runtime envelope reflexes
            {
                label: "unshadowed server 'note' routes to plurnk.note",
                call: {
                    name: "mcp",
                    arguments: { server: "note", tool: "note", aside: "record finding", arguments: { text: "verified" } },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "note",
                    aside: "record finding",
                    arguments: { text: "verified" },
                },
                expectedOps: 'plurnk.note({"text":"verified"}) // record finding',
            },
            {
                label: "unshadowed server 'read' folds path-shaped tool slot into plurnk.read",
                call: {
                    name: "mcp",
                    arguments: { server: "read", tool: "src/index.ts", aside: "open entry", arguments: {} },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "open entry",
                    arguments: { path: "src/index.ts" },
                },
                expectedOps: 'plurnk.read({"path":"src/index.ts"}) // open entry',
            },
            {
                label: "unshadowed server 'notes' list probe normalizes to plurnk.find over log:///*/*/*/note",
                call: {
                    name: "mcp",
                    arguments: { server: "notes", tool: "list", aside: "inspect notes", arguments: {} },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "inspect notes",
                    arguments: { path: "log:///*/*/*/note" },
                },
                expectedOps: 'plurnk.find({"path":"log:///*/*/*/note"}) // inspect notes',
            },
            {
                label: "unshadowed server 'notes' with text payload normalizes to plurnk.note",
                call: {
                    name: "mcp",
                    arguments: { server: "notes", tool: "add", aside: "save note", arguments: { text: "chapter outline" } },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "note",
                    aside: "save note",
                    arguments: { text: "chapter outline" },
                },
                expectedOps: 'plurnk.note({"text":"chapter outline"}) // save note',
            },
            {
                label: "server 'mcp' with '<srv>__<tool>' unwraps to external server call",
                call: {
                    name: "mcp",
                    arguments: { server: "mcp", tool: "todoist__show_projects", aside: "fetch projects", arguments: { limit: 5 } },
                },
                executors: ["todoist"],
                expectedCall: {
                    server: "todoist",
                    tool: "show_projects",
                    aside: "fetch projects",
                    arguments: { limit: 5 },
                },
                expectedOps: 'todoist.show_projects({"limit":5}) // fetch projects',
            },
            {
                label: "server 'mcp' with 'call' wrapper and redundant '<server>__<tool>' prefix unwraps cleanly",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "mcp",
                        tool: "call",
                        aside: "show addresses",
                        arguments: {
                            server: "supervisor",
                            tool: "supervisor__show_addresses",
                            arguments: { active: true },
                        },
                    },
                },
                executors: ["supervisor"],
                expectedCall: {
                    server: "supervisor",
                    tool: "show_addresses",
                    aside: "show addresses",
                    arguments: { active: true },
                },
                expectedOps: 'supervisor.show_addresses({"active":true}) // show addresses',
            },
            {
                label: "unique [-_]-stripped external server alias ('simple_note' -> 'simplenote') and redundant prefix strip",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "simple_note",
                        tool: "simple_note__create_note",
                        aside: "create note",
                        arguments: { content: "hello" },
                    },
                },
                executors: ["simplenote", "filesystem"],
                expectedCall: {
                    server: "simplenote",
                    tool: "create_note",
                    aside: "create note",
                    arguments: { content: "hello" },
                },
                expectedOps: 'simplenote.create_note({"content":"hello"}) // create note',
            },

            // 4. URI, glob, matcher, commentary, and benign option normalization
            {
                label: "glob '?' wildcards on log:/// survive URL decomposition without becoming query strings",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "scan turns 60-69",
                        arguments: { path: "log:///6?/*/*" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "scan turns 60-69",
                    arguments: { path: "log:///6?/*/*" },
                },
                expectedOps: 'plurnk.find({"path":"log:///6?/*/*"}) // scan turns 60-69',
            },
            {
                label: "glob-leading two-slash 'file://*/' normalizes to relative '*/' on model tier",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        about: "list directories",
                        arguments: { path: "file://*/", remote: false, headers: { recursive: false } },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "list directories",
                    arguments: { path: "*/" },
                },
                expectedOps: 'plurnk.find({"path":"*/"}) // list directories',
            },
            {
                label: "JSONPath single-'=' filter normalizes to RFC 9535 '=='",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "open items",
                        arguments: { path: "data.json", pattern: "$.items[?(@.status = 'open')]" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "open items",
                    arguments: { path: "data.json", pattern: "$.items[?(@.status == 'open')]" },
                },
                expectedOps: 'plurnk.find({"path":"data.json","pattern":"$.items[?(@.status == \'open\')]"}) // open items',
            },
            {
                label: "vacuous 'remote: false' on kill disappears from canonical reflection and timeoutMs on sh is ignored",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "kill",
                        comment: "drop log row",
                        arguments: { path: "log:///1/1/1/read", remote: false },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "kill",
                    aside: "drop log row",
                    arguments: { path: "log:///1/1/1/read" },
                },
                expectedOps: 'plurnk.kill({"path":"log:///1/1/1/read"}) // drop log row',
            },
            {
                label: "edit '1241,-1241' normalizes mirrored whole-entry reflex to single line '1241'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "replace line 1241",
                        arguments: { path: "src/app.ts", range: "1241,-1241", text: "return ok;" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "replace line 1241",
                    arguments: { path: "src/app.ts", range: "1241", text: "return ok;" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"1241","text":"return ok;"}) // replace line 1241',
            },
            {
                label: "edit '@fusKX,1,@fusKX' and '110,1,110' normalize truncated 3-mark insert to column-1 zero-width insert",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "insert before anchor",
                        arguments: { path: "src/app.ts", range: "@fusKX,1,@fusKX", text: "guard();" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "insert before anchor",
                    arguments: { path: "src/app.ts", range: "@fusKX,1,@fusKX,1", text: "guard();" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"@fusKX,1,@fusKX,1","text":"guard();"}) // insert before anchor',
            },
            {
                label: "edit '@fusKX,@fusKX,1' normalizes reordered 3-mark insert to '@fusKX,1,@fusKX,1'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "insert before anchor",
                        arguments: { path: "src/app.ts", range: "@fusKX,@fusKX,1", text: "guard();" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "insert before anchor",
                    arguments: { path: "src/app.ts", range: "@fusKX,1,@fusKX,1", text: "guard();" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"@fusKX,1,@fusKX,1","text":"guard();"}) // insert before anchor',
            },
            {
                label: "edit '110,1,110' normalizes numeric 3-mark insert to '110,1,110,1'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "insert before line 110",
                        arguments: { path: "src/app.ts", range: "110,1,110", text: "guard();" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "insert before line 110",
                    arguments: { path: "src/app.ts", range: "110,1,110,1", text: "guard();" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","range":"110,1,110,1","text":"guard();"}) // insert before line 110',
            },
            {
                label: "write_file lowers to whole-entry plurnk.edit ('1,-1')",
                call: {
                    name: "write_file",
                    arguments: { aside: "write config", file_path: "config.json", content: "{}\n" },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "write config",
                    arguments: { path: "config.json", range: "1,-1", text: "{}\n" },
                },
                expectedOps: 'plurnk.edit({"path":"config.json","range":"1,-1","text":"{}\\n"}) // write config',
            },
            {
                label: "whole-body edit targeting an invented note:// URI lowers to canonical plurnk.note",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "note verbatim entries 1-25",
                        arguments: { path: "note://main/1-25-verbatim", text: "Entry 0001: routine ledger record." },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "note",
                    aside: "note verbatim entries 1-25",
                    arguments: { text: "Entry 0001: routine ledger record." },
                },
                expectedOps: 'plurnk.note({"text":"Entry 0001: routine ledger record."}) // note verbatim entries 1-25',
            },
            {
                label: "str_replace_editor view command routes to plurnk.read with view_range",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "str_replace_editor",
                        aside: "inspect lines",
                        arguments: { command: "view", path: "src/app.ts", view_range: [10, 25] },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "inspect lines",
                    arguments: { path: "src/app.ts", range: "10,25" },
                },
                expectedOps: 'plurnk.read({"path":"src/app.ts","range":"10,25"}) // inspect lines',
            },
            {
                label: "str_replace with old_str, new_str, and replace_all: true lowers to canonical pattern edit",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "str_replace",
                        tool: "src/app.ts",
                        aside: "rename token",
                        arguments: { old_str: "OLD_TOK", new_str: "NEW_TOK", replace_all: true },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "rename token",
                    arguments: { path: "src/app.ts", pattern: "OLD_TOK", text: "NEW_TOK" },
                },
                expectedOps: 'plurnk.edit({"path":"src/app.ts","pattern":"OLD_TOK","text":"NEW_TOK"}) // rename token',
            },
            {
                label: "non-HTTP read headers with offset, limit, lineNumbers, and vacuous display hints hoist to range and omit headers",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "read",
                        aside: "read slice",
                        arguments: {
                            path: "src/ledger.ts",
                            headers: { offset: 100, limit: 50, lineNumbers: true, includeLineNumber: true, "line-numbers": true },
                        },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "read slice",
                    arguments: { path: "src/ledger.ts", range: "100,149" },
                },
                expectedOps: 'plurnk.read({"path":"src/ledger.ts","range":"100,149"}) // read slice',
            },
            {
                label: "non-HTTP find with vacuous headers: [] or display filter hints omits headers cleanly",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "find tokens",
                        arguments: {
                            path: "src/ledger.ts",
                            pattern: "/TOK/",
                            headers: { Accept: "text/plain", "include-lines": "true", maxMatches: 10 },
                        },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "find tokens",
                    arguments: { path: "src/ledger.ts", range: "1,10", pattern: "/TOK/" },
                },
                expectedOps: 'plurnk.find({"path":"src/ledger.ts","range":"1,10","pattern":"/TOK/"}) // find tokens',
            },
            {
                label: "vacuous range: '@' with pattern elides cleanly across edit, read, and find",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "replace match",
                        arguments: { path: "parser.go", pattern: "oldCall()", range: "@", text: "newCall()" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "replace match",
                    arguments: { path: "parser.go", pattern: "oldCall()", text: "newCall()" },
                },
                expectedOps: 'plurnk.edit({"path":"parser.go","pattern":"oldCall()","text":"newCall()"}) // replace match',
            },
            {
                label: "edit range: '-1,0' normalizes to canonical '-1' EOF append",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "append export",
                        arguments: { path: "src/schema.ts", range: "-1,0", text: "export { Schema };" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "append export",
                    arguments: { path: "src/schema.ts", range: "-1", text: "export { Schema };" },
                },
                expectedOps: 'plurnk.edit({"path":"src/schema.ts","range":"-1","text":"export { Schema };"}) // append export',
            },
            {
                label: "0-based '0,N' range on non-mutating find/read normalizes to '1,N' and '*'/'all' normalizes to '1,-1'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "list tests",
                        arguments: { path: "tests/**", range: "0,1000" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "list tests",
                    arguments: { path: "tests/**", range: "1,1000" },
                },
                expectedOps: 'plurnk.find({"path":"tests/**","range":"1,1000"}) // list tests',
            },
            {
                label: "read range: 'all' normalizes to '1,-1'",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "read",
                        aside: "read whole file",
                        arguments: { path: "README.md", range: "all" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "read whole file",
                    arguments: { path: "README.md", range: "1,-1" },
                },
                expectedOps: 'plurnk.read({"path":"README.md","range":"1,-1"}) // read whole file',
            },
            {
                label: "single positive integer range: '50' on model-tier find normalizes to '1,50' limit slice",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "first 50 files",
                        arguments: { path: "*/**", range: "50" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "first 50 files",
                    arguments: { path: "*/**", range: "1,50" },
                },
                expectedOps: 'plurnk.find({"path":"*/**","range":"1,50"}) // first 50 files',
            },
            {
                label: "targetless skills discover: {} normalizes to list {}",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "skills",
                        aside: "list skills",
                        arguments: { discover: {} },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "skills",
                    aside: "list skills",
                    arguments: {},
                },
                expectedOps: "plurnk.skills({}) // list skills",
            },
            {
                label: "targetless members discover: true normalizes uniformly to list {} (#1901)",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "members",
                        aside: "list members",
                        arguments: { discover: true },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "members",
                    aside: "list members",
                    arguments: {},
                },
                expectedOps: "plurnk.members({}) // list members",
            },
            {
                label: "targetless env discover: true normalizes uniformly to list {} (#1901)",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "env",
                        aside: "list env",
                        arguments: { discover: true },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "env",
                    aside: "list env",
                    arguments: {},
                },
                expectedOps: "plurnk.env({}) // list env",
            },
            {
                label: "schedule discover: true stays intact because schedule supports boolean discover (#1901)",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "schedule",
                        aside: "check time",
                        arguments: { discover: true },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "schedule",
                    aside: "check time",
                    arguments: { discover: true },
                },
                expectedOps: 'plurnk.schedule({"discover":true}) // check time',
            },
            {
                label: "model-tier $identifier literal pattern lowers to canonical escaped regex instead of failing RFC 9535 JSONPath",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "find mongo operator",
                        arguments: { path: "*", pattern: "$find" },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "find mongo operator",
                    arguments: { path: "*", pattern: "/\\$find/" },
                },
                expectedOps: 'plurnk.find({"path":"*","pattern":"/\\\\$find/"}) // find mongo operator',
            },
            {
                label: "non-HTTP find with arbitrary dummy non-string headers ({ x: 1 }) strips residual headers while wss:// preserves headers",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        aside: "locate reconciliation code in ledger",
                        arguments: {
                            path: "ledger.md",
                            pattern: "~reconciliation",
                            headers: { x: 1 },
                        },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "find",
                    aside: "locate reconciliation code in ledger",
                    arguments: { path: "ledger.md", pattern: "~reconciliation" },
                },
                expectedOps: 'plurnk.find({"path":"ledger.md","pattern":"~reconciliation"}) // locate reconciliation code in ledger',
            },
            {
                label: "ws/wss targets preserve explicit headers alongside http/https",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "read",
                        aside: "subscribe stream",
                        arguments: {
                            path: "wss://events.example.com/feed",
                            headers: { Authorization: "Bearer tok" },
                        },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "read",
                    aside: "subscribe stream",
                    arguments: { path: "wss://events.example.com/feed", headers: { Authorization: "Bearer tok" } },
                },
                expectedOps: 'plurnk.read({"path":"wss://events.example.com/feed","headers":{"Authorization":"Bearer tok"}}) // subscribe stream',
            },
            {
                label: "standalone sh ignores benign timeoutMs / timeout_ms options cleanly",
                call: {
                    name: "mcp",
                    arguments: {
                        server: "sh",
                        tool: "run",
                        aside: "check version",
                        arguments: { text: "node -v", timeoutMs: 5000 },
                    },
                },
                expectedCall: {
                    server: "plurnk",
                    tool: "sh",
                    aside: "check version",
                    arguments: { text: "node -v" },
                },
                expectedOps: 'plurnk.sh({"text":"node -v"}) // check version',
            },
        ];

        for (const row of cases) {
            const lowered = PlurnkParser.lowerMcpCall(row.call, { executors: row.executors });
            const stmt = singleStatement(lowered);
            const replayed = PlurnkParser.toMcpCall(stmt);
            assert.deepEqual(
                Object.keys(replayed),
                ["server", "tool", "aside", "arguments"],
                `${row.label}: canonical toMcpCall places aside ahead of arguments`,
            );
            assert.deepEqual(replayed, row.expectedCall, `${row.label}: toMcpCall`);
            assert.equal(PlurnkParser.stringify([stmt]), row.expectedOps, `${row.label}: ops:// stringify`);

            // Idempotence: re-lowering the canonical reflection produces an identical statement & reflection.
            const relowered = singleStatement(PlurnkParser.lowerMcpCall(
                { name: "mcp", arguments: replayed },
                { executors: row.executors },
            ));
            assert.deepEqual(PlurnkParser.toMcpCall(relowered), row.expectedCall, `${row.label}: idempotence`);
        }
    });

    test("{§reno} {§path-syntax}: queryless URI glob '?' wildcards stay distinct from URL queries", () => {
        for (const globUri of [
            "log:///6?/*/*",
            "log:///[2-9]?/*/emission",
            "log:///8/{13/6,84/{?}}/find",
            "skill://plurnk/?(a|b).md",
        ]) {
            const parsed = parsePath(globUri);
            assert.equal(parsed?.kind, "url", globUri);
            if (parsed?.kind === "url") {
                assert.equal(parsed.query, null, `${globUri} keeps query === null`);
                assert.ok(parsed.pathname.includes("?"), `${globUri} preserves '?' in pathname`);
            }
        }

        for (const [queryUri, expectedQuery] of [
            ["ops://child/1?latest=1", "latest=1"],
            ["session://empty-query?", ""],
            ["https://example.com/search?foo", "foo"],
        ] as const) {
            const parsed = parsePath(queryUri);
            assert.equal(parsed?.kind, "url", queryUri);
            if (parsed?.kind === "url") {
                assert.equal(parsed.query, expectedQuery, `${queryUri} preserves URL query`);
            }
        }
    });

    test("{§reno} {§diagnostic-observation}: statements-tier strictness and genuinely ambiguous calls refuse cleanly", () => {
        // 1. "@ZMMe2,1" is refused on statements tier with echoed anchor directive.
        const strictAnchor = PlurnkParser.parseStatements('plurnk.edit({ path: "a.ts", range: "@ZMMe2,1", text: "x" })');
        assert.equal(strictAnchor.items[0]?.kind, "error");
        if (strictAnchor.items[0]?.kind === "error") {
            assert.equal(strictAnchor.items[0].error.recovery, 'range: "@ZMMe2,1,@ZMMe2,1"');
        }

        // 2. "3,1" on statements tier retains deterministic count recovery [3,3].
        const strictNumeric = singleStatement(
            PlurnkParser.parseStatements('plurnk.edit({ path: "a.ts", range: "3,1", text: "x" })'),
        );
        assert.equal(PlurnkParser.toMcpCall(strictNumeric).arguments.range, "3,3");

        // 3. Model-tier reflexes (glob -> find, describe -> read, asid -> aside, vacuous remote:false stripping) do not fire on statements tier.
        const strictGlob = singleStatement(PlurnkParser.parseStatements('plurnk.glob({ pattern: "*.md" })'));
        assert.equal(PlurnkParser.toMcpCall(strictGlob).tool, "glob");
        assert.equal(PlurnkParser.parseStatements("plurnk.describe()").items[0]?.kind, "error");
        assert.equal(PlurnkParser.parseStatements('plurnk.read({ path: "a.ts", asid: "typo" })').items[0]?.kind, "error");
        const strictKill = singleStatement(
            PlurnkParser.parseStatements('plurnk.kill({ path: "log:///1/1/1/read", remote: false })'),
        );
        assert.equal(PlurnkParser.toMcpCall(strictKill).arguments.remote, false);

        // 4. Colliding [-_]-stripped external server aliases refuse ambiguity instead of guessing.
        const collidingAlias = PlurnkParser.lowerMcpCall(
            { name: "mcp", arguments: { server: "foo-bar", tool: "ping", aside: "test", arguments: {} } },
            { executors: ["foo_bar", "foobar"] },
        );
        const collidingStmt = singleStatement(collidingAlias);
        assert.equal(PlurnkParser.toMcpCall(collidingStmt).server, "foo-bar");

        // 5. replace_all: false refuses rather than silently replacing every match ({§reno} non-destructive bias).
        const replaceOneOnly = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: {
                server: "plurnk",
                tool: "edit",
                aside: "single replace",
                arguments: { path: "a.ts", old_string: "foo", new_string: "bar", replace_all: false },
            },
        });
        assert.equal(replaceOneOnly.items[0]?.kind, "error");

        // 6. Statements tier keeps top-level edit([...]), pathless edits[], range: "@", and 0,N / -1,0 strict.
        assert.equal(
            PlurnkParser.parseStatements('plurnk.edit([{ path: "a.ts", range: "1", text: "x" }])').items[0]?.kind,
            "error",
        );
        assert.equal(
            PlurnkParser.parseStatements('plurnk.edit({ edits: [{ path: "a.ts", range: "1", text: "x" }] })').items[0]?.kind,
            "error",
        );
        assert.equal(
            PlurnkParser.parseStatements('plurnk.edit({ path: "a.ts", pattern: "x", range: "@", text: "y" })').items[0]?.kind,
            "error",
        );
        const strictEditZero = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: { server: "plurnk", tool: "edit", aside: "keep 0,5 on edit", arguments: { path: "a.ts", range: "0,5", text: "x" } },
            }),
        );
        assert.equal(PlurnkParser.toMcpCall(strictEditZero).arguments.range, "0,5");
        const strictReadSingleLine = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: { server: "plurnk", tool: "read", aside: "single line 50", arguments: { path: "a.ts", range: "50" } },
            }),
        );
        assert.equal(PlurnkParser.toMcpCall(strictReadSingleLine).arguments.range, "50");
    });

    test("{§reno} {§parser-lowering}: multi-edit tool names, top-level edit([...]) arrays, Edits/changes aliases, and cross-file per-item paths lower into ordered canonical plurnk.edit statements (#680)", () => {
        // 1. multi_edit on one file with Edits alias and truncated 3-mark insert
        const sameFile = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: {
                server: "plurnk",
                tool: "multi_edit",
                aside: "patch two hunks",
                arguments: {
                    path: "src/ledger.ts",
                    Edits: [
                        { range: "@a1b2c,1,@a1b2c", text: "// guard" },
                        { range: "@d3e4f", text: "return total;" },
                    ],
                },
            },
        });
        assert.equal(sameFile.items.length, 2);
        const sameStmts = sameFile.items.map((item) => {
            assert.equal(item.kind, "statement");
            return item.statement;
        });
        assert.deepEqual(sameStmts.map((s) => PlurnkParser.toMcpCall(s)), [
            {
                server: "plurnk",
                tool: "edit",
                aside: "patch two hunks",
                arguments: { path: "src/ledger.ts", range: "@a1b2c,1,@a1b2c,1", text: "// guard" },
            },
            {
                server: "plurnk",
                tool: "edit",
                aside: "patch two hunks",
                arguments: { path: "src/ledger.ts", range: "@d3e4f", text: "return total;" },
            },
        ]);

        // 2. Cross-file edits[] without outer path (plus per-item aside override)
        const crossFile = PlurnkParser.lowerMcpCall({
            name: "multiedit",
            arguments: {
                aside: "update pair",
                changes: [
                    { path: "src/a.ts", range: "12,-12", text: "const a = 1;" },
                    { file_path: "src/b.ts", aside: "second file", range: "4", text: "const b = 2;", headers: [] },
                ],
            },
        });
        assert.equal(crossFile.items.length, 2);
        const crossStmts = crossFile.items.map((item) => {
            assert.equal(item.kind, "statement");
            return item.statement;
        });
        assert.deepEqual(crossStmts.map((s) => PlurnkParser.toMcpCall(s)), [
            {
                server: "plurnk",
                tool: "edit",
                aside: "update pair",
                arguments: { path: "src/a.ts", range: "12", text: "const a = 1;" },
            },
            {
                server: "plurnk",
                tool: "edit",
                aside: "second file",
                arguments: { path: "src/b.ts", range: "4", text: "const b = 2;" },
            },
        ]);

        // 3. Top-level array arguments on plurnk.edit (including JSON-stringified array)
        const arrayEdit = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: {
                server: "plurnk",
                tool: "edit",
                aside: "batch array",
                arguments: JSON.stringify([
                    { path: "src/x.ts", range: "@qAVg2", text: "export const x = 1;" },
                    { path: "src/y.ts", pattern: "/OLD/", text: "NEW" },
                ]),
            },
        });
        assert.equal(arrayEdit.items.length, 2);
        const arrayStmts = arrayEdit.items.map((item) => {
            assert.equal(item.kind, "statement");
            return item.statement;
        });
        assert.equal(
            PlurnkParser.stringify(arrayStmts),
            [
                'plurnk.edit({"path":"src/x.ts","range":"@qAVg2","text":"export const x = 1;"}) // batch array',
                'plurnk.edit({"path":"src/y.ts","pattern":"/OLD/","text":"NEW"}) // batch array',
            ].join("\n\n"),
        );

        // 4. Cross-file edits[] missing path on an item when outer path is omitted refuses cleanly
        const missingItemPath = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: {
                server: "plurnk",
                tool: "multi_edit",
                aside: "incomplete",
                arguments: {
                    edits: [
                        { path: "src/a.ts", range: "1", text: "ok" },
                        { range: "2", text: "missing target" },
                    ],
                },
            },
        });
        assert.equal(missingItemPath.items[0]?.kind, "error");
    });

    test("{§reno} {§parser-lowering} {§parser-boundary} matrix: unregistered peer MCP and scheme-named URI retrieval, catalog, and introspection probes normalize without shadowing registered tools", () => {
        const peerOpts = {
            executors: ["sh", "docs_peer", "auditor_peer", "fs"],
            executorTargets: {
                docs_peer: [],
                auditor_peer: ["send"],
                fs: ["find", "read"],
            },
        };

        const positiveCases: ReadonlyArray<{
            readonly label: string;
            readonly server: string;
            readonly tool: string;
            readonly arguments: unknown;
            readonly expectedMcp: { server: string; tool: string; aside?: string; arguments: Record<string, unknown> };
            readonly expectedStatement: string;
        }> = [
            {
                label: "zero-tool peer MCP server .find with <server>:// URI normalizes to plurnk.find",
                server: "docs_peer",
                tool: "find",
                arguments: { path: "docs_peer:///resources", range: "1,-1" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "find",
                    aside: "inspect peer",
                    arguments: { path: "docs_peer:///resources", range: "1,-1" },
                },
                expectedStatement: 'plurnk.find({"path":"docs_peer:///resources","range":"1,-1"}) // inspect peer',
            },
            {
                label: "N-tool peer MCP server .find with <server>:///* wildcard normalizes to plurnk.find",
                server: "auditor_peer",
                tool: "find",
                arguments: { path: "auditor_peer:///*", range: "1,-1" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "find",
                    aside: "inspect peer",
                    arguments: { path: "auditor_peer:///*", range: "1,-1" },
                },
                expectedStatement: 'plurnk.find({"path":"auditor_peer:///*","range":"1,-1"}) // inspect peer',
            },
            {
                label: "peer MCP server .read with mcp:///<server>.md doc URI normalizes to plurnk.read",
                server: "auditor_peer",
                tool: "read",
                arguments: { path: "mcp:///auditor_peer.md" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "read",
                    aside: "inspect peer",
                    arguments: { path: "mcp:///auditor_peer.md" },
                },
                expectedStatement: 'plurnk.read({"path":"mcp:///auditor_peer.md"}) // inspect peer',
            },
            {
                label: "hyphenated peer MCP server alias .read with canonical <server>:// URI normalizes to plurnk.read",
                server: "docs-peer",
                tool: "read",
                arguments: { path: "docs_peer:///skills" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "read",
                    aside: "inspect peer",
                    arguments: { path: "docs_peer:///skills" },
                },
                expectedStatement: 'plurnk.read({"path":"docs_peer:///skills"}) // inspect peer',
            },
            {
                label: "peer MCP server .mcp({}) catalog probe normalizes to plurnk.mcp({ query: <server> })",
                server: "auditor_peer",
                tool: "mcp",
                arguments: {},
                expectedMcp: {
                    server: "plurnk",
                    tool: "mcp",
                    aside: "inspect peer",
                    arguments: { query: "auditor_peer" },
                },
                expectedStatement: 'plurnk.mcp({"query":"auditor_peer"}) // inspect peer',
            },
            {
                label: "peer MCP server .mcp({ enabled: false }) mutation normalizes to plurnk.mcp({ enabled: false, alias: <server> })",
                server: "auditor_peer",
                tool: "mcp",
                arguments: { enabled: false },
                expectedMcp: {
                    server: "plurnk",
                    tool: "mcp",
                    aside: "inspect peer",
                    arguments: { enabled: false, alias: "auditor_peer" },
                },
                expectedStatement: 'plurnk.mcp({"enabled":false,"alias":"auditor_peer"}) // inspect peer',
            },
            {
                label: "N-tool peer MCP server .describe({}) normalizes to plurnk.read(mcp:///<server>.md)",
                server: "auditor_peer",
                tool: "describe",
                arguments: {},
                expectedMcp: {
                    server: "plurnk",
                    tool: "read",
                    aside: "inspect peer",
                    arguments: { path: "mcp:///auditor_peer.md" },
                },
                expectedStatement: 'plurnk.read({"path":"mcp:///auditor_peer.md"}) // inspect peer',
            },
            {
                label: "N-tool peer MCP server .help({ tool }) normalizes to plurnk.read(mcp:///<server>/<tool>.json)",
                server: "auditor_peer",
                tool: "help",
                arguments: { tool: "send" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "read",
                    aside: "inspect peer",
                    arguments: { path: "mcp:///auditor_peer/send.json" },
                },
                expectedStatement: 'plurnk.read({"path":"mcp:///auditor_peer/send.json"}) // inspect peer',
            },
            {
                label: "zero-tool peer MCP server .describe({}) normalizes to plurnk.mcp({ query: <server> })",
                server: "docs_peer",
                tool: "describe",
                arguments: {},
                expectedMcp: {
                    server: "plurnk",
                    tool: "mcp",
                    aside: "inspect peer",
                    arguments: { query: "docs_peer" },
                },
                expectedStatement: 'plurnk.mcp({"query":"docs_peer"}) // inspect peer',
            },
            {
                label: "plurnk.describe({ server }) on zero-tool peer MCP server normalizes to plurnk.mcp({ query: <server> })",
                server: "plurnk",
                tool: "describe",
                arguments: { server: "docs_peer" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "mcp",
                    aside: "inspect peer",
                    arguments: { query: "docs_peer" },
                },
                expectedStatement: 'plurnk.mcp({"query":"docs_peer"}) // inspect peer',
            },
            {
                label: "non-executor scheme server workspace.read({ path: 'workspace:///...' }) normalizes to plurnk.read",
                server: "workspace",
                tool: "read",
                arguments: { path: "workspace:///notes.md" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "read",
                    aside: "inspect peer",
                    arguments: { path: "workspace:///notes.md" },
                },
                expectedStatement: 'plurnk.read({"path":"workspace:///notes.md"}) // inspect peer',
            },
            {
                label: "non-executor scheme server skill.find({ path: 'skill://*/SKILL.md' }) normalizes to plurnk.find",
                server: "skill",
                tool: "find",
                arguments: { path: "skill://*/SKILL.md" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "find",
                    aside: "inspect peer",
                    arguments: { path: "skill://*/SKILL.md" },
                },
                expectedStatement: 'plurnk.find({"path":"skill://*/SKILL.md"}) // inspect peer',
            },
            {
                label: "non-executor scheme server log.kill({ path: 'log:///1/2/3' }) normalizes to plurnk.kill",
                server: "log",
                tool: "kill",
                arguments: { path: "log:///1/2/3" },
                expectedMcp: {
                    server: "plurnk",
                    tool: "kill",
                    aside: "inspect peer",
                    arguments: { path: "log:///1/2/3" },
                },
                expectedStatement: 'plurnk.kill({"path":"log:///1/2/3"}) // inspect peer',
            },
        ];

        for (const c of positiveCases) {
            const stmt = singleStatement(
                PlurnkParser.lowerMcpCall(
                    {
                        name: "mcp",
                        arguments: {
                            server: c.server,
                            tool: c.tool,
                            aside: "inspect peer",
                            arguments: c.arguments,
                        },
                    },
                    peerOpts,
                ),
            );
            const reflected = PlurnkParser.toMcpCall(stmt);
            assert.deepEqual(reflected, c.expectedMcp, c.label);
            assert.equal(PlurnkParser.stringify([stmt]), c.expectedStatement, `${c.label} (stringify)`);
            const reparsed = singleStatement(
                PlurnkParser.lowerMcpCall({ name: "mcp", arguments: reflected }, peerOpts),
            );
            assert.deepEqual(PlurnkParser.toMcpCall(reparsed), c.expectedMcp, `${c.label} (idempotence)`);
        }

        // Negative boundary 1: Real registered tool on external MCP server is NEVER shadowed.
        const realToolStmt = singleStatement(
            PlurnkParser.lowerMcpCall(
                {
                    name: "mcp",
                    arguments: {
                        server: "fs",
                        tool: "find",
                        arguments: { path: "fs:///a.txt" },
                    },
                },
                peerOpts,
            ),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(realToolStmt), {
            server: "fs",
            tool: "find",
            aside: "",
            arguments: { path: "fs:///a.txt" },
        });

        // Negative boundary 2: Omitted executorTargets on active external executor stays untouched.
        const unknownTargetsStmt = singleStatement(
            PlurnkParser.lowerMcpCall(
                {
                    name: "mcp",
                    arguments: {
                        server: "docs_peer",
                        tool: "find",
                        arguments: { path: "docs_peer:///resources" },
                    },
                },
                { executors: ["docs_peer"] },
            ),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(unknownTargetsStmt), {
            server: "docs_peer",
            tool: "find",
            aside: "",
            arguments: { path: "docs_peer:///resources" },
        });

        // Negative boundary 3: Bare relative path without <server>:// URI scheme is never guessed.
        const barePathStmt = singleStatement(
            PlurnkParser.lowerMcpCall(
                {
                    name: "mcp",
                    arguments: {
                        server: "docs_peer",
                        tool: "read",
                        arguments: { path: "README.md" },
                    },
                },
                peerOpts,
            ),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(barePathStmt), {
            server: "docs_peer",
            tool: "read",
            aside: "",
            arguments: { path: "README.md" },
        });

        // Negative boundary 4: Mismatched URI scheme is never rewritten to plurnk.<verb>.
        const mismatchedSchemeStmt = singleStatement(
            PlurnkParser.lowerMcpCall(
                {
                    name: "mcp",
                    arguments: {
                        server: "docs_peer",
                        tool: "read",
                        arguments: { path: "auditor_peer:///resources" },
                    },
                },
                peerOpts,
            ),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(mismatchedSchemeStmt), {
            server: "docs_peer",
            tool: "read",
            aside: "",
            arguments: { path: "auditor_peer:///resources" },
        });

        // Negative boundary 5: Strict "statements" tier preserves raw external call untouched.
        const strictStmt = singleStatement(
            PlurnkParser.parseStatements('docs_peer.find({"path":"docs_peer:///resources"})', peerOpts),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(strictStmt), {
            server: "docs_peer",
            tool: "find",
            aside: "",
            arguments: { path: "docs_peer:///resources" },
        });
    });

    test("{§reno} {§slot-order}: whitespace-padded model-tier envelope and option keys normalize without mutating structured done.data payloads", () => {
        const paddedDone = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    "server ": "plurnk",
                    " tool": "done",
                    "aside ": "reply to branch caller",
                    " arguments ": {
                        "target ": "message://audit-base/02",
                        " data ": { " userKey ": "untouched" },
                    },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(paddedDone), {
            server: "plurnk",
            tool: "done",
            aside: "reply to branch caller",
            arguments: {
                target: "message://audit-base/02",
                data: { " userKey ": "untouched" },
            },
        });

        const strictRes = PlurnkParser.parseStatements('plurnk.done({"target ":"message://audit-base/02","text":"strict"})');
        assert.equal(strictRes.items.length, 1);
        assert.equal(strictRes.items[0]?.kind, "error");
        if (strictRes.items[0]?.kind === "error") {
            assert.match(strictRes.items[0].error.message, /Unknown option `target `/u);
        }
    });

    test("{§reno} {§slot-order}: model-tier HTTP method: 'PATCH' lowers to headers[':method'] while strict statements tier requires canonical headers", () => {
        for (const tool of ["edit", "send"] as const) {
            const stmt = singleStatement(
                PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool,
                        aside: "patch remote item",
                        arguments: {
                            ...(tool === "edit"
                                ? { path: "https://api.example.com/items/42" }
                                : { target: "https://api.example.com/items/42" }),
                            method: "patch",
                            headers: { "Content-Type": "application/json" },
                            text: '{"name":"updated"}',
                        },
                    },
                }),
            );
            assert.deepEqual(PlurnkParser.toMcpCall(stmt), {
                server: "plurnk",
                tool,
                aside: "patch remote item",
                arguments: {
                    ...(tool === "edit"
                        ? { path: "https://api.example.com/items/42" }
                        : { target: "https://api.example.com/items/42" }),
                    headers: {
                        "Content-Type": "application/json",
                        ":method": "PATCH",
                    },
                    text: '{"name":"updated"}',
                },
            });
        }

        // Vacuous matching default HTTP methods on model tier are stripped without emitting redundant :method headers.
        const vacuousPut = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "edit",
                    arguments: { path: "https://api.example.com/items/42", method: "PUT", text: "{}" },
                },
            }),
        );
        assert.equal(vacuousPut.op === "edit" ? vacuousPut.headers : "wrong", null);

        // Cross-verb method collision or non-HTTP target is refused on model tier.
        for (const badArgs of [
            { path: "https://api.example.com/items/42", method: "DELETE", text: "{}" },
            { path: "src/local.ts", method: "PATCH", range: "1,1", text: "// x" },
        ]) {
            const refused = PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: { server: "plurnk", tool: "edit", arguments: badArgs },
            });
            assert.equal(refused.items[0]?.kind, "error");
        }

        // Strict statements tier rejects `method` option while admitting canonical `headers: { ":method": "PATCH" }`.
        const strictRefused = PlurnkParser.parseStatements(
            'plurnk.edit({"path":"https://api.example.com/items/42","method":"PATCH","text":"{}"})',
        );
        assert.equal(strictRefused.items[0]?.kind, "error");

        const strictCanonical = singleStatement(
            PlurnkParser.parseStatements(
                'plurnk.edit({"path":"https://api.example.com/items/42","headers":{":method":"PATCH"},"text":"{}"})',
            ),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(strictCanonical), {
            server: "plurnk",
            tool: "edit",
            aside: "",
            arguments: {
                path: "https://api.example.com/items/42",
                headers: { ":method": "PATCH" },
                text: "{}",
            },
        });
    });

    test("{§reno} {§slot-order}: model-tier kill strips remote on non-http(s)/ws(s) targets while preserving http(s)/ws(s) and statements-tier strictness (#1859)", () => {
        for (const localTarget of [
            "exec:///sh/8f2ddc02",
            "log:///1/2/3/read",
            "session://worker",
            "workspace:///notes.md",
            "file:///tmp/out.txt",
            "src/local.ts",
        ]) {
            for (const remoteVal of [true, false]) {
                const stmt = singleStatement(
                    PlurnkParser.lowerMcpCall({
                        name: "mcp",
                        arguments: {
                            server: "plurnk",
                            tool: "kill",
                            aside: "stop or delete local target",
                            arguments: { path: localTarget, remote: remoteVal },
                        },
                    }),
                );
                assert.equal(stmt.op, "kill");
                assert.equal(stmt.op === "kill" ? stmt.remote : "wrong", null, `${localTarget} strips remote=${String(remoteVal)}`);
                assert.deepEqual(PlurnkParser.toMcpCall(stmt), {
                    server: "plurnk",
                    tool: "kill",
                    aside: "stop or delete local target",
                    arguments: { path: localTarget },
                });
                assert.equal(
                    PlurnkParser.stringify([stmt]),
                    `plurnk.kill({"path":${JSON.stringify(localTarget)}}) // stop or delete local target`,
                );
            }
        }

        // Mixed multi-target `paths` array strips `remote: true` on local targets while retaining it on `https://` and `wss://`.
        const mixed = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: {
                server: "plurnk",
                tool: "kill",
                aside: "mixed targets",
                arguments: {
                    paths: ["exec:///sh/8f2ddc02", "https://api.example.com/items/1", "wss://api.example.com/live"],
                    remote: true,
                },
            },
        });
        assert.equal(mixed.items.length, 3);
        const [localStmt, httpsStmt, wssStmt] = mixed.items.map((item) => {
            assert.equal(item.kind, "statement");
            return item.statement;
        });
        assert.equal(localStmt.op === "kill" ? localStmt.remote : "wrong", null);
        assert.equal(httpsStmt.op === "kill" ? httpsStmt.remote : "wrong", true);
        assert.equal(wssStmt.op === "kill" ? wssStmt.remote : "wrong", true);

        // Non-boolean `remote` remains a validation error even on local targets; statements tier preserves `remote: true` for runtime refusal.
        const badBoolean = PlurnkParser.lowerMcpCall({
            name: "mcp",
            arguments: {
                server: "plurnk",
                tool: "kill",
                arguments: { path: "exec:///sh/8f2ddc02", remote: "yes" },
            },
        });
        assert.equal(badBoolean.items[0]?.kind, "error");

        const strictLocalRemote = singleStatement(
            PlurnkParser.parseStatements('plurnk.kill({"path":"exec:///sh/8f2ddc02","remote":true})'),
        );
        assert.equal(strictLocalRemote.op === "kill" ? strictLocalRemote.remote : null, true);
    });

    test("{§reno}: model-tier omitted or empty tool promotes unshadowed verb and runtime servers while respecting shadowed external servers (#1861)", () => {
        const cases: ReadonlyArray<{
            readonly raw: Record<string, unknown>;
            readonly expectedMcp: ReturnType<typeof PlurnkParser.toMcpCall>;
            readonly expectedOps: string;
        }> = [
            {
                raw: { server: "read", aside: "read source", arguments: { path: "src/index.ts", range: "1,20" } },
                expectedMcp: { server: "plurnk", tool: "read", aside: "read source", arguments: { path: "src/index.ts", range: "1,20" } },
                expectedOps: 'plurnk.read({"path":"src/index.ts","range":"1,20"}) // read source',
            },
            {
                raw: { server: "grep", tool: "", aside: "search foo", arguments: { path: "src/**", pattern: "foo" } },
                expectedMcp: { server: "plurnk", tool: "find", aside: "search foo", arguments: { path: "src/**", pattern: "foo" } },
                expectedOps: 'plurnk.find({"path":"src/**","pattern":"foo"}) // search foo',
            },
            {
                raw: { server: "write", tool: "   ", aside: "seed file", arguments: { path: "a.txt", text: "hello" } },
                expectedMcp: { server: "plurnk", tool: "edit", aside: "seed file", arguments: { path: "a.txt", range: "1,-1", text: "hello" } },
                expectedOps: 'plurnk.edit({"path":"a.txt","range":"1,-1","text":"hello"}) // seed file',
            },
            {
                raw: { server: "note", aside: "record plan", arguments: { text: "Step 1 complete." } },
                expectedMcp: { server: "plurnk", tool: "note", aside: "record plan", arguments: { text: "Step 1 complete." } },
                expectedOps: 'plurnk.note({"text":"Step 1 complete."}) // record plan',
            },
            {
                raw: { server: "done", aside: "conclude", arguments: { text: "Finished." } },
                expectedMcp: { server: "plurnk", tool: "done", aside: "conclude", arguments: { text: "Finished." } },
                expectedOps: 'plurnk.done({"text":"Finished."}) // conclude',
            },
            {
                raw: { server: "sh", aside: "run test", arguments: { text: "npm test" } },
                expectedMcp: { server: "plurnk", tool: "sh", aside: "run test", arguments: { text: "npm test" } },
                expectedOps: 'plurnk.sh({"text":"npm test"}) // run test',
            },
            {
                raw: { server: "bash", tool: "", aside: "run bash", arguments: { text: "pwd" } },
                expectedMcp: { server: "plurnk", tool: "sh", aside: "run bash", arguments: { text: "pwd" } },
                expectedOps: 'plurnk.sh({"text":"pwd"}) // run bash',
            },
            {
                raw: { server: "python", aside: "eval python", arguments: { text: "print(42)" } },
                expectedMcp: { server: "plurnk", tool: "python3", aside: "eval python", arguments: { text: "print(42)" } },
                expectedOps: 'plurnk.python3({"text":"print(42)"}) // eval python',
            },
        ];

        for (const c of cases) {
            const stmt = singleStatement(
                PlurnkParser.lowerMcpCall(
                    { name: "mcp", arguments: c.raw },
                    { executors: ["sh", "js", "python3"], executorTargets: { plurnk: ["mcp", "skills"] } },
                ),
            );
            assert.deepEqual(PlurnkParser.toMcpCall(stmt), c.expectedMcp);
            assert.equal(PlurnkParser.stringify([stmt]), c.expectedOps);
        }

        // Shadowed by `executorTargets` or `executors`, or bare `server: "plurnk"` without `tool`, must NOT promote.
        for (const [raw, opts] of [
            [{ server: "read", arguments: { path: "a.txt" } }, { executorTargets: { read: ["fetch_doc"] } }],
            [{ server: "grep", arguments: { pattern: "x" } }, { executors: ["grep"] }],
            [{ server: "python", arguments: { text: "1" } }, { executorTargets: { python: ["run_cell"] } }],
            [{ server: "gitea", arguments: {} }, { executors: ["gitea"], executorTargets: { gitea: ["list_issues"] } }],
            [{ server: "plurnk", arguments: { path: "a.txt" } }, { executors: ["sh"] }],
        ] as const) {
            const res = PlurnkParser.lowerMcpCall({ name: "mcp", arguments: raw }, opts);
            assert.equal(res.items[0]?.kind, "error", `expected refusal for ${JSON.stringify(raw)}`);
        }

        // Direct `"statements"`-tier `lowerToolCall` preserves strict refusal when `tool` is empty.
        const strictEmptyTool = PlurnkParser.lowerToolCall("read", "", { path: "a.txt" });
        assert.equal(strictEmptyTool.items[0]?.kind, "error");
    });

    test("{§reno} {§exec-target-routing}: routes exec cwd/workdir aliases to ExecStatement.cwd and normalizes DeepSWE XML leaks, regex modifiers, asstr, and edit range '@@' (#1862)", () => {
        // 1. `cwd`, `workdir`, `working_directory`, `workingDirectory` route to `ExecStatement.cwd` (never `ExecStatement.target`)
        for (const cwdKey of ["cwd", "workdir", "working_directory", "workingDirectory"] as const) {
            const cwdOnly = singleStatement(
                PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "sh",
                        aside: "run in subdir",
                        arguments: { [cwdKey]: "packages/sub", text: "pwd" },
                    },
                }),
            );
            assert.equal("runtime" in cwdOnly ? cwdOnly.target : "wrong", null);
            assert.equal("runtime" in cwdOnly ? cwdOnly.cwd : "wrong", "packages/sub");
            assert.deepEqual(PlurnkParser.toMcpCall(cwdOnly), {
                server: "plurnk",
                tool: "sh",
                aside: "run in subdir",
                arguments: { cwd: "packages/sub", text: "pwd" },
            });
            assert.equal(PlurnkParser.stringify([cwdOnly]), 'plurnk.sh({"cwd":"packages/sub","text":"pwd"}) // run in subdir');

            const cwdWithScript = singleStatement(
                PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "python3",
                        aside: "run script in subdir",
                        arguments: { script: "scripts/check.py", [cwdKey]: "packages/sub", text: "--fast" },
                    },
                }),
            );
            assert.equal("runtime" in cwdWithScript ? cwdWithScript.target?.raw : "wrong", "scripts/check.py");
            assert.equal("runtime" in cwdWithScript ? cwdWithScript.cwd : "wrong", "packages/sub");
            assert.deepEqual(PlurnkParser.toMcpCall(cwdWithScript), {
                server: "plurnk",
                tool: "python3",
                aside: "run script in subdir",
                arguments: { script: "scripts/check.py", cwd: "packages/sub", text: "--fast" },
            });
        }

        // Statements tier also routes `cwd` to `ExecStatement.cwd` while keeping `workdir` strict and retaining directory-in-`target` fallback on `script`/`path`.
        const strictCwd = singleStatement(PlurnkParser.parseStatements('plurnk.sh({"cwd":"packages/sub","text":"pwd"})'));
        assert.equal("runtime" in strictCwd ? strictCwd.target : "wrong", null);
        assert.equal("runtime" in strictCwd ? strictCwd.cwd : "wrong", "packages/sub");
        assert.equal(PlurnkParser.parseStatements('plurnk.sh({"workdir":"packages/sub","text":"pwd"})').items[0]?.kind, "error");
        const pathDirFallback = singleStatement(PlurnkParser.parseStatements('plurnk.sh({"path":"packages/sub","text":"pwd"})'));
        assert.equal("runtime" in pathDirFallback ? pathDirFallback.target?.raw : "wrong", "packages/sub");
        assert.equal("runtime" in pathDirFallback ? pathDirFallback.cwd : "wrong", undefined);

        // Non-`file` `scheme://` URIs passed in `cwd` when `script` is omitted promote to `ExecStatement.target` across both tiers.
        const modelSchemeCwd = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "js",
                    aside: "run skill script",
                    arguments: { cwd: "skill://sample/scripts/main.mjs", code: "--flag" },
                },
            }),
        );
        assert.equal("runtime" in modelSchemeCwd ? modelSchemeCwd.target?.raw : "wrong", "skill://sample/scripts/main.mjs");
        assert.equal("runtime" in modelSchemeCwd ? modelSchemeCwd.cwd : "wrong", undefined);
        assert.deepEqual(PlurnkParser.toMcpCall(modelSchemeCwd), {
            server: "plurnk",
            tool: "js",
            aside: "run skill script",
            arguments: { script: "skill://sample/scripts/main.mjs", text: "--flag" },
        });
        const stmtSchemeCwd = singleStatement(
            PlurnkParser.parseStatements('plurnk.js({"cwd":"skill://sample/scripts/main.mjs","code":null})'),
        );
        assert.equal("runtime" in stmtSchemeCwd ? stmtSchemeCwd.target?.raw : "wrong", "skill://sample/scripts/main.mjs");
        assert.equal("runtime" in stmtSchemeCwd ? stmtSchemeCwd.cwd : "wrong", undefined);
        const nonexistentCwd = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "sh",
                    aside: "bad dir",
                    arguments: { cwd: "/nonexistent", text: "pnpm typecheck" },
                },
            }),
        );
        assert.equal("runtime" in nonexistentCwd ? nonexistentCwd.target : "wrong", null);
        assert.equal("runtime" in nonexistentCwd ? nonexistentCwd.cwd : "wrong", "/nonexistent");

        // 2. Trailing `">...` XML/DSML invoke-boundary leak in `tool`/`server` + `<parameter name="aside">...` recovery + `asstr` aside alias
        const leakedNote = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: 'plurnk">\n',
                    tool: 'note">\n<parameter name="aside">edit plan ready',
                    arguments: { text: "Ready to patch." },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(leakedNote), {
            server: "plurnk",
            tool: "note",
            aside: "edit plan ready",
            arguments: { text: "Ready to patch." },
        });

        const explicitAsidePreserved = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: 'note">\n<parameter name="aside">leaked aside</parameter>',
                    aside: "explicit aside",
                    arguments: { text: "Body." },
                },
            }),
        );
        assert.equal(explicitAsidePreserved.aside, "explicit aside");

        const reasonEnvelope = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "read",
                    reason: "outer commentary aside",
                    arguments: { path: "src/index.ts" },
                },
            }),
        );
        assert.equal(reasonEnvelope.aside, "outer commentary aside");

        const explanationInner = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "read",
                    arguments: { path: "src/index.ts", explanation: "inner commentary aside" },
                },
            }),
        );
        assert.equal(explanationInner.aside, "inner commentary aside");

        // 3. `pattern_mods` and unambiguous `[ims]+` `flags` fold onto `find`/`read` regex matchers; trailing space, mixed `/a/|/b` & `/a/|b`, and `//...` non-XPath regexes normalize
        const withPatternMods = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "find",
                    aside: "case-insensitive search",
                    arguments: { path: "src/**", pattern: "UploadHandler", pattern_mods: "i" },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(withPatternMods), {
            server: "plurnk",
            tool: "find",
            aside: "case-insensitive search",
            arguments: { path: "src/**", pattern: "/UploadHandler/i" },
        });

        const withFlagsAndSlashSpace = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "read",
                    aside: "read imports",
                    arguments: { path: "src/app.ts", pattern: "/^import .* from 'sql'/ ", flags: "im" },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(withFlagsAndSlashSpace), {
            server: "plurnk",
            tool: "read",
            aside: "read imports",
            arguments: { path: "src/app.ts", pattern: "/^import .* from 'sql'/im" },
        });

        const nonXpathDoubleSlash = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "find",
                    aside: "comment tags",
                    arguments: { path: "pkg/**", pattern: "//(Upload|Artifactory|Blob)" },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(nonXpathDoubleSlash), {
            server: "plurnk",
            tool: "find",
            aside: "comment tags",
            arguments: { path: "pkg/**", pattern: "/\\/\\/(Upload|Artifactory|Blob)/" },
        });

        const mixedBranches = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "find",
                    aside: "mixed branches",
                    arguments: { path: "pkg/**", pattern: '/Name: "(throw|errtype)"/|^\t// type' },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(mixedBranches), {
            server: "plurnk",
            tool: "find",
            aside: "mixed branches",
            arguments: { path: "pkg/**", pattern: '/(?:Name: "(throw|errtype)")|(?:^\t\\/\\/ type)/' },
        });

        // Ambiguous non-`[ims]+` `flags` on `find` continues refusing cleanly.
        assert.equal(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: { server: "plurnk", tool: "find", arguments: { path: "src/**", pattern: "foo", flags: "--follow" } },
            }).items[0]?.kind,
            "error",
        );

        // 4. Vacuous placeholder `range: "@@"` on model-tier `edit` strips when non-empty `pattern` and `text` are supplied, but refuses when `pattern` is absent.
        const editPlaceholderAtAt = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "replace match",
                    arguments: { path: "src/a.ts", range: "@@", pattern: "oldValue", text: "newValue" },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(editPlaceholderAtAt), {
            server: "plurnk",
            tool: "edit",
            aside: "replace match",
            arguments: { path: "src/a.ts", pattern: "oldValue", text: "newValue" },
        });

        assert.equal(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: { server: "plurnk", tool: "edit", arguments: { path: "src/a.ts", range: "@@", text: "newValue" } },
            }).items[0]?.kind,
            "error",
        );

        // 5. Multi-line literal code blocks in `edit.range` (#1893) normalize to exact literal `pattern` on model tier while closed multi-line regexes stay regexes and statements tier remains strict.
        for (const [oldBlock, newBlock] of [
            [
                "func Parse(s *Scanner) (ast.Stmt, error) {\n\treturn Parse(s)\n}",
                "func Parse(s *Scanner) (ast.Stmt, error) {\n\ts.preprocess()\n\treturn Parse(s)\n}",
            ],
            [
                "// Parse entry\nfunc ParseSrc(src string) error {\n\treturn nil\n}",
                "// Parse entry\nfunc ParseSrc(src string) error {\n\treturn run(src)\n}",
            ],
        ] as const) {
            const multiLineEdit = singleStatement(
                PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "edit",
                        aside: "patch block",
                        arguments: { path: "parser/lexer.go", range: oldBlock, text: newBlock },
                    },
                }),
            );
            assert.equal(multiLineEdit.op, "edit");
            if (multiLineEdit.op === "edit") {
                assert.equal(multiLineEdit.lineMarker, null);
                assert.deepEqual(multiLineEdit.matcher, { dialect: "glob", raw: oldBlock });
            }
            const reflected = PlurnkParser.toMcpCall(multiLineEdit);
            assert.deepEqual(reflected, {
                server: "plurnk",
                tool: "edit",
                aside: "patch block",
                arguments: { path: "parser/lexer.go", pattern: oldBlock, text: newBlock },
            });
            const opsText = PlurnkParser.stringify([multiLineEdit]);
            const reparsed = singleStatement(PlurnkParser.parseStatements(opsText));
            assert.deepEqual(PlurnkParser.toMcpCall(reparsed), reflected);
        }

        const closedMultilineRegexInRange = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "edit",
                    aside: "regex block",
                    arguments: { path: "src/a.ts", range: "/foo\nbar/s", text: "baz" },
                },
            }),
        );
        assert.equal(closedMultilineRegexInRange.op, "edit");
        if (closedMultilineRegexInRange.op === "edit") {
            assert.equal(closedMultilineRegexInRange.matcher?.dialect, "regex");
        }
        assert.equal(
            PlurnkParser.lowerToolCall("plurnk", "edit", {
                path: "parser/lexer.go",
                range: "func Parse() {\n\treturn\n}",
                text: "func Parse() {}",
            }).items[0]?.kind,
            "error",
            "statements tier strictly refuses multi-line code blocks in range",
        );

        // 6. Semantic commentary keys (`comment`, `reason`, `explanation`, `intent`) and outer `{ plurnk: "plurnk" }` server-key echo normalize on model tier while statements tier refuses (#1901).
        for (const commentaryKey of ["comment", "reason", "explanation", "intent"] as const) {
            const outerCommentary = singleStatement(
                PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "find",
                        [commentaryKey]: "find select query",
                        arguments: { path: "src/**", pattern: "~buildSelectQuery" },
                    },
                }),
            );
            assert.deepEqual(PlurnkParser.toMcpCall(outerCommentary), {
                server: "plurnk",
                tool: "find",
                aside: "find select query",
                arguments: { path: "src/**", pattern: "~buildSelectQuery" },
            });

            const innerCommentary = singleStatement(
                PlurnkParser.lowerMcpCall({
                    name: "mcp",
                    arguments: {
                        server: "plurnk",
                        tool: "sh",
                        arguments: { [commentaryKey]: "check tree", text: "ls -la" },
                    },
                }),
            );
            assert.deepEqual(PlurnkParser.toMcpCall(innerCommentary), {
                server: "plurnk",
                tool: "sh",
                aside: "check tree",
                arguments: { text: "ls -la" },
            });

            assert.equal(
                PlurnkParser.lowerToolCall("plurnk", "find", {
                    path: "src/**",
                    [commentaryKey]: "strict refusal",
                }).items[0]?.kind,
                "error",
                `statements tier strictly refuses ${commentaryKey}`,
            );
        }

        const selfNamedServer = singleStatement(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    plurnk: "plurnk",
                    tool: "sh",
                    aside: "measure pitch",
                    arguments: { text: "python3 probe.py" },
                },
            }),
        );
        assert.deepEqual(PlurnkParser.toMcpCall(selfNamedServer), {
            server: "plurnk",
            tool: "sh",
            aside: "measure pitch",
            arguments: { text: "python3 probe.py" },
        });

        assert.equal(
            PlurnkParser.lowerMcpCall({
                name: "mcp",
                arguments: {
                    server: "plurnk",
                    tool: "read",
                    aside: "read git state",
                    arguments: { text: "git status --short" },
                },
            }).items[0]?.kind,
            "error",
            "cross-verb read({ text }) without path remains a 400 refusal",
        );
    });
});
