import { EFFORTS, isExecutionOp, isRecord, type JsonSchema, type PlurnkOp } from "@plurnk/plurnk-contracts";
import type { RuntimeRegisteredTool } from "@plurnk/plurnk-execs";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";

interface CoreOperationToolSpec {
    readonly op: PlurnkOp;
    readonly target: Lowercase<PlurnkOp>;
    readonly summary: string;
    readonly inputSchema: JsonSchema;
    readonly details: string;
}

const HEADERS_SCHEMA = {
    type: "object",
    additionalProperties: { type: "string" },
    description: "Optional HTTP request headers.",
} as const satisfies JsonSchema;

const ATTACHMENTS_SCHEMA = {
    type: "array",
    items: { type: "string", minLength: 1 },
    description: "Optional resource paths or URIs to attach.",
} as const satisfies JsonSchema;

const SELECTION_ENDPOINT_SCHEMA = {
    type: ["string", "object"],
    oneOf: [
        { type: "string", minLength: 1 },
        {
            type: "object",
            additionalProperties: false,
            required: ["path"],
            properties: {
                path: { type: "string", minLength: 1, description: "Target path or URI." },
                range: { type: "string", description: "Optional line or character range." },
                pattern: { type: "string", description: "Optional content matcher." },
                headers: HEADERS_SCHEMA,
            },
        },
    ],
} as const satisfies JsonSchema;

const CORE_OPERATION_SPECS: readonly CoreOperationToolSpec[] = [
    {
        op: "note",
        target: "note",
        summary: "Distill and persist conclusions, findings, and plans across turns.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                text: { type: "string", description: "Conclusion, finding, or plan to persist across turns." },
            },
            examples: [
                { text: "Finding: parseConfig (src/config.ts:42) returns null on empty input instead of throwing. Plan: inspect call sites in src/index.ts next." },
            ],
        },
        details: "Each note records an immutable `note://<session>/<loop>/<turn>/<item>` source and an active `log:///<loop>/<turn>/<item>/note` row; `kill` on `log:///<loop>/<turn>/<item>` curates the active log row.",
    },
    {
        op: "find",
        target: "find",
        summary: "List matching paths, or match pattern locations inside a path; range pages results.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["path"],
            properties: {
                path: { type: "string", minLength: 1, description: "Project path, URI, or glob/extglob (e.g. \"*\" or \"src/**/*.ts\"; `workspace:///` and `session://<name>/` are internal Extended Storage URIs)." },
                range: { type: "string", description: "Result page range (e.g. \"1,50\" or \"1,-1\")." },
                pattern: { type: "string", description: "Content matcher (see skill://plurnk/pattern.md)." },
                headers: HEADERS_SCHEMA,
            },
            examples: [
                { path: "src/**/*.ts", range: "1,-1", pattern: "/TODO/" },
            ],
        },
        details: "",
    },
    {
        op: "read",
        target: "read",
        summary: "Read files (admitting untracked on-disk paths when `autoAdd` is `true`, as `find` does), entries, streams, or only the lines a pattern selects (`range` \"1,100\", \"-50,-1\", or \"1,-1\" bounds source lines).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["path"],
            properties: {
                path: { type: "string", minLength: 1, description: "Project path, URI, or glob/extglob (append `#channel` for non-default channels; `workspace:///` and `session://<name>/` are internal Extended Storage URIs)." },
                range: { type: "string", description: "Source line or character range (e.g. \"1,100\", \"-50,-1\", \"1,-1\", \"@a1b2c,@d3e4f\"); bounds the source slice before any `pattern` filter." },
                pattern: { type: "string", description: "Select only matching lines or nodes (see skill://plurnk/pattern.md)." },
                headers: HEADERS_SCHEMA,
            },
            examples: [
                { path: "src/**/*.ts", range: "1,-1", pattern: "/TODO/" },
                { path: "largeExampleFile.txt", range: "101,200" },
                { path: "events.jsonl", range: "-50,-1" },
            ],
        },
        details: "",
    },
    {
        op: "edit",
        target: "edit",
        summary: "Create a file or entry, or replace all pattern matches or a 1-based/@hash range (\"@a1b2c\" from read's N<@hash> gutter or \"42\" replaces a line; \"@a1b2c,@d3e4f\" or \"42,50\" replaces a span, \"1,-1\" whole entry; \"0\" prepends; \"-1\" appends; \"@a1b2c,1,@a1b2c,1\" inserts before @a1b2c; \"@a1b2c,5,@a1b2c,8\" columns [5,8)).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["path"],
            properties: {
                path: { type: "string", minLength: 1, description: "Project path, internal Extended Storage URI (`workspace:///...` or `session://<name>/...`), or glob/extglob." },
                range: {
                    type: "string",
                    description: "1-based inclusive line or Unicode code-point column scope: `@a1b2c` or `42` (replace that single line, from read's `1<@a1b2c>` prefix on editable entries or 1-based line number); `@a1b2c,@d3e4f` or `42,50` (inclusive line span — replaces both boundary lines and everything between; `1,-1` replaces the whole entry); `@a1b2c,5,@a1b2c,8` or `42,5,42,8` (column span [SC, EC), e.g. `bar` in `foo bar baz`); `@a1b2c,1,@a1b2c,1` or `42,1,42,1` (zero-width whole-line insert before that line); `0` / `-1` (insert line(s) before first / after last line; trailing newline optional).",
                },
                pattern: { type: "string", description: "Pattern whose matches are all replaced by text (see skill://plurnk/pattern.md)." },
                text: { type: "string", description: "Literal replacement text or file content (empty string deletes)." },
                headers: HEADERS_SCHEMA,
            },
            examples: [
                { path: "example.py", range: "@a1b2c,@d3e4f", text: "return value" },
                { path: "example.py", range: "@a1b2c,1,@a1b2c,1", text: "    guard(value)" },
                { path: "example.py", range: "-1", text: "export default main;" },
                { path: "src/**/*.js", pattern: "/foo/", text: "bar" },
            ],
        },
        details: "Read prefixes editable lines with an N<@a1b2c> gutter (read-only lines with N:); line and column numbers start at 1 immediately after >. @hash anchors track line identity live across edits; numeric ranges on one resource in the same turn resolve against the turn-start snapshot and apply atomically bottom-up (overlapping numeric ranges refuse the batch).",
    },
    {
        op: "copy",
        target: "copy",
        summary: "Copy files, entries, streams, or text regions.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["from", "to"],
            properties: {
                from: { ...SELECTION_ENDPOINT_SCHEMA, description: "Source path or selection ({ path, range?, pattern?, headers? })." },
                to: { ...SELECTION_ENDPOINT_SCHEMA, description: "Destination path or selection ({ path, range?, pattern?, headers? })." },
            },
            examples: [
                { from: "source.txt", to: "copy.txt" },
                { from: "exec:///sh/ab3d5678", to: "build.log" },
            ],
        },
        details: "",
    },
    {
        op: "move",
        target: "move",
        summary: "Move files, entries, curatable log:/// items, or text regions.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["from", "to"],
            properties: {
                from: { ...SELECTION_ENDPOINT_SCHEMA, description: "Source path or selection ({ path, range?, pattern?, headers? })." },
                to: { ...SELECTION_ENDPOINT_SCHEMA, description: "Destination path or selection ({ path, range?, pattern?, headers? })." },
            },
            examples: [
                { from: "draft.md", to: "final.md" },
            ],
        },
        details: "",
    },
    {
        op: "kill",
        target: "kill",
        summary: "Delete an entry, stop a live stream or child session, or curate log:/// items (\"log:///1/2/3\" or \"log:///1/[2-7]/*/{read,sh}\"; turn 1 is fixed).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["path"],
            properties: {
                path: { type: "string", minLength: 1, description: "Target entry, stream, child session, or log item path (log item paths nest as `log:///1/2/3/read` for loop/turn/item/op; globs/extglobs like \"log:///1/[2-7]/*/{read,sh}\" curate in bulk)." },
                range: { type: "string", description: "Optional range to delete." },
                pattern: { type: "string", description: "Optional pattern to delete." },
                remote: { type: "boolean", description: "Issue HTTP DELETE when path is an http(s):// URL." },
                headers: HEADERS_SCHEMA,
            },
            examples: [
                { path: "log:///1/[2-7]/*/{read,sh}" },
            ],
        },
        details: "Log item paths nest: `log:///1/2/3` (or `log:///1/2/3/read`) is `loop/turn/item[/op]`. Turn 1 initialization rows and turn-source archives (`ops://`, `reasoning://`, `note://`) are immutable; curating active log rows uses `log:///...`.",
    },
    {
        op: "work",
        target: "work",
        summary: "Delegate a task to a child session (\"session://<name>\"); its `done` returns the answer, and `session://<name>` persists for later tasks (`session://<name>/AGENTS.md` sets standing instructions).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                target: { type: "string", description: "Child session URI (e.g. \"session://child\")." },
                text: { type: "string", description: "Complete task prompt for the child session." },
                persona: { type: "string", minLength: 1, description: "Optional workspace persona name bound to the newly created child session." },
                model: { type: "string", minLength: 1, description: "Optional model alias or provider/model selector for the newly created child session." },
                effort: { type: "string", enum: [...EFFORTS], description: "Optional reasoning effort for the newly created child session." },
                scopes: {
                    type: "array",
                    items: { type: "string", minLength: 1 },
                    description: "Optional capability scope ceiling for the newly created child session (subset of this session's scopes, e.g. [\"files:read\", \"mcp:exampleServer:exampleTool\"]; [] grants zero external I/O).",
                },
                outputSchema: {
                    type: "object",
                    description: "Optional JSON Schema 2020-12 contract required on the child session's done response (readable at session://<name>#json).",
                },
            },
            examples: [
                { target: "session://exampleSessionName", text: "Describe the child's complete task in the prompt." },
                { target: "session://exampleSessionName", persona: "examplePersona", text: "Describe the child's complete task in the prompt." },
            ],
        },
        details: "",
    },
    {
        op: "fork",
        target: "fork",
        summary: "Branch this session (or a quiescent donor session via `from`) into a child session (\"session://<name>\") initialized with a copy of the donor's log and scratch.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                target: { type: "string", description: "Child session URI (e.g. \"session://child\")." },
                from: { type: "string", description: "Optional quiescent donor session URI (e.g. \"session://scout\") whose settled log and scratch seed the forked child while keeping supervision under this session." },
                text: { type: "string", description: "Task prompt for the forked child session." },
                persona: { type: "string", minLength: 1, description: "Optional workspace persona name overriding the inherited persona on the forked session." },
                model: { type: "string", minLength: 1, description: "Optional model alias or provider/model selector overriding the inherited model." },
                effort: { type: "string", enum: [...EFFORTS], description: "Optional reasoning effort overriding the inherited effort." },
                scopes: {
                    type: "array",
                    items: { type: "string", minLength: 1 },
                    description: "Optional capability scope ceiling for the forked child session (subset of this session's and the donor's scopes, e.g. [\"files:read\", \"mcp:exampleServer:exampleTool\"]; [] grants zero external I/O).",
                },
                outputSchema: {
                    type: "object",
                    description: "Optional JSON Schema 2020-12 contract required on the forked child session's done response (readable at session://<name>#json).",
                },
            },
            examples: [
                { target: "session://branchSession", text: "Explore the alternative approach from our current state." },
                { from: "session://scout", target: "session://specialistA", text: "Implement subsystem A using scout's curated context." },
            ],
        },
        details: "",
    },
    {
        op: "bare",
        target: "bare",
        summary: "Run a single stateless, toolless model call.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                text: { type: "string", description: "Self-contained prompt for the toolless model call." },
                schema: {
                    type: "object",
                    description: "Optional JSON Schema 2020-12 contract constraining the isolated response to validated JSON (readable at log:///<loop>/<turn>/<seq>/bare#json).",
                },
            },
            examples: [
                { text: "A self-contained prompt, with everything it needs pasted in." },
            ],
        },
        details: "",
    },
    {
        op: "wait",
        target: "wait",
        summary: "Yield the turn until open streams or child sessions settle, or until seconds elapse.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                seconds: { type: "number", description: "Optional timer ceiling in seconds before resuming." },
            },
            examples: [
                { seconds: 60 },
            ],
        },
        details: "",
    },
    {
        op: "send",
        target: "send",
        summary: "Deliver a continuing progress update, or send a message to another session (`session://<name>`, `reply: false` for one-way notice) or stream target.",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                target: { type: "string", description: "Recipient URI (e.g. \"session://child\" for another session, or \"message://<session>/<id>\"). Iff there is only one Open Message, URI is optional." },
                text: { type: "string", description: "Message text to deliver." },
                attachments: ATTACHMENTS_SCHEMA,
                headers: HEADERS_SCHEMA,
                reply: { type: "boolean", description: "On session://<name> targets, whether the recipient must resolve this message (default true; false delivers without creating an Open Message)." },
                wake: { type: "boolean", description: "On session://<name> targets with reply: false, whether to wake the recipient session immediately (default false; true sends an active non-obligating notification)." },
                outputSchema: {
                    type: "object",
                    description: "On obligating session://<name> targets (reply !== false), optional JSON Schema 2020-12 contract required on the recipient's done response.",
                },
            },
            examples: [
                { text: "a continuing progress update response" },
            ],
        },
        details: "",
    },
    {
        op: "done",
        target: "done",
        summary: "Deliver the final response to resolve an Open Message and return it to the caller (pass `target` \"message://<session>/<id>\" when multiple are open).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                target: { type: "string", description: "Message URI (\"message://<session>/<id>\") to resolve. Iff there is only one Open Message, URI is optional." },
                text: { type: "string", description: "Final deliverable response (or \"\" to resolve silently when no spoken reply is needed)." },
                data: { description: "Structured JSON value resolving an Open Message (validated against message://<session>/<id>#schema when present)." },
                attachments: ATTACHMENTS_SCHEMA,
            },
            examples: [
                { text: "a final deliverable response" },
            ],
        },
        details: "",
    },
    {
        op: "fail",
        target: "fail",
        summary: "Resolve an Open Message as failed (pass `target` \"message://<session>/<id>\" when multiple are open).",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            required: ["text"],
            properties: {
                target: { type: "string", description: "Message URI (\"message://<session>/<id>\") to fail. Iff there is only one Open Message, URI is optional." },
                text: { type: "string", description: "Explanation of why the Open Message cannot be fulfilled." },
                attachments: ATTACHMENTS_SCHEMA,
            },
            examples: [
                { text: "Cannot complete the request because the target service is unreachable." },
            ],
        },
        details: "",
    },
];

const toRegisteredTool = (spec: CoreOperationToolSpec): RuntimeRegisteredTool => {
    const description = spec.details.length > 0 ? `${spec.summary}\n\n${spec.details}` : spec.summary;
    return {
        target: spec.target,
        summary: spec.summary,
        invocation: {
            body: {
                role: "JSON arguments",
                required: Array.isArray(spec.inputSchema.required) && spec.inputSchema.required.length > 0,
                mimetype: "application/json",
            },
            target: { role: "Plurnk tool", required: true, kind: "literal" },
            inputSchema: spec.inputSchema,
        },
        details: spec.details,
        definition: {
            name: spec.target,
            description,
            inputSchema: spec.inputSchema,
        },
    };
};

const executionOperationTools = (
    executors?: ExecutorRegistry,
    workspaceId?: number,
): readonly RuntimeRegisteredTool[] => {
    if (executors === undefined) return [];
    const out: RuntimeRegisteredTool[] = [];
    for (const tag of executors.availableRuntimes(workspaceId)) {
        if (!isExecutionOp(tag) || tag === "plurnk") continue;
        if (executors.toolRegistry(tag, workspaceId) !== null) continue;
        const entry = executors.entry(tag, workspaceId);
        if (entry === undefined) continue;
        const bodyKey = tag === "sh" || tag === "js" || tag === "python3" ? "text" : "body";
        const bodyLabel = tag === "sh"
            ? "Shell code to run."
            : tag === "js"
                ? "JavaScript code to run."
                : tag === "python3"
                    ? "Python 3 code to run."
                    : "Program to run.";
        const inputSchema: JsonSchema = {
            type: "object",
            additionalProperties: false,
            anyOf: [{ required: [bodyKey] }, { required: ["script"] }],
            properties: {
                [bodyKey]: { type: "string", description: bodyLabel },
                script: { type: "string", description: "Script path or URI to execute." },
                args: {
                    type: "array",
                    items: { type: "string" },
                    description: "Script arguments.",
                },
                cwd: { type: "string", description: "Working directory (defaults to the workspace root)." },
            },
        };
        const summary = typeof entry.summary === "string"
            ? entry.summary
            : (entry.summary.description ?? `${tag} runtime.`);
        const details = entry.details.trim();
        const description = details.length > 0 ? `${summary}\n\n${details}` : summary;
        const exampleBody = entry.invocation.example?.body;
        out.push({
            target: tag,
            summary,
            invocation: {
                body: {
                    role: "JSON arguments",
                    required: true,
                    mimetype: "application/json",
                },
                target: { role: "Plurnk tool", required: true, kind: "literal" },
                ...(exampleBody === undefined ? {} : { example: { body: `{${JSON.stringify(bodyKey)}: ${JSON.stringify(exampleBody)}}` } }),
                inputSchema,
            },
            ...(details.length > 0 ? { details } : {}),
            definition: {
                name: tag,
                description,
                inputSchema,
            },
        });
    }
    return out;
};

export interface EditTeachingOverride {
    readonly summary?: string;
    readonly rangeDescription?: string;
    readonly examples?: readonly Readonly<Record<string, unknown>>[];
    readonly details?: string;
}

const editTeachingOverrides = new WeakMap<object, EditTeachingOverride>();

export const setEditTeachingOverrideForExecutors = (
    executors: object,
    override: EditTeachingOverride,
): void => {
    editTeachingOverrides.set(executors, override);
};

const applyEditTeaching = (
    spec: CoreOperationToolSpec,
    override: EditTeachingOverride,
): RuntimeRegisteredTool => {
    const baseSchema: Readonly<Record<string, unknown>> = isRecord(spec.inputSchema) ? spec.inputSchema : {};
    const baseProperties: Readonly<Record<string, unknown>> = isRecord(baseSchema.properties) ? baseSchema.properties : {};
    const baseRange: Readonly<Record<string, unknown>> = isRecord(baseProperties.range) ? baseProperties.range : {};
    const inputSchema: JsonSchema = {
        ...baseSchema,
        properties: {
            ...baseProperties,
            ...(override.rangeDescription === undefined
                ? {}
                : { range: { ...baseRange, description: override.rangeDescription } }),
        },
        ...(override.examples === undefined ? {} : { examples: [...override.examples] }),
    };
    return toRegisteredTool({
        ...spec,
        summary: override.summary ?? spec.summary,
        details: override.details ?? spec.details,
        inputSchema,
    });
};

export const ALL_CORE_OPERATION_TOOLS: readonly RuntimeRegisteredTool[] = Object.freeze(
    CORE_OPERATION_SPECS.map(toRegisteredTool),
);

export const coreOperationTools = (
    executors?: ExecutorRegistry,
    workspaceId?: number,
): readonly RuntimeRegisteredTool[] => {
    const editOverride = executors === undefined ? undefined : editTeachingOverrides.get(executors);
    const coreTools = editOverride === undefined
        ? ALL_CORE_OPERATION_TOOLS
        : CORE_OPERATION_SPECS.map((spec) =>
            spec.op === "edit" ? applyEditTeaching(spec, editOverride) : toRegisteredTool(spec),
        );
    return [
        ...coreTools,
        ...executionOperationTools(executors, workspaceId),
    ];
};
