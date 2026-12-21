import assert from "node:assert/strict";
import test from "node:test";
import { Validator, type JsonSchema } from "@plurnk/plurnk-contracts";
import ToolInputSchema from "./ToolInputSchema.ts";

test("{§executor-discovery} a required closed set of strings previews its first value and lists bounded choices in the aside (#762, #1228)", () => {
    const issueRead = {
        type: "object",
        required: ["method", "owner", "issue_number"],
        properties: {
            method: { type: "string", enum: ["get", "get_comments", "get_labels"] },
            owner: { type: "string" },
            issue_number: { type: "number" },
        },
    };
    assert.equal(ToolInputSchema.preview(issueRead), '{"method": "get", "owner": "", "issue_number": 0}');
    assert.equal(ToolInputSchema.asideNote(issueRead), '(method: "get"|"get_comments"|"get_labels")');

    const oversizedOrMixed = {
        type: "object", required: ["a", "b", "c", "d", "e", "f"],
        properties: {
            a: { type: "string", enum: Array.from({ length: 13 }, (_, i) => `v${i}`) },
            b: { type: "string", enum: ["x", 1] },
            c: { type: "boolean" },
            d: { type: "array" },
            e: { type: "object" },
            f: {},
        },
    };
    assert.equal(ToolInputSchema.preview(oversizedOrMixed), '{"a": "v0", "b": "x", "c": false, "d": [], "e": {}, "f": null}');
    assert.equal(ToolInputSchema.asideNote(oversizedOrMixed), undefined);
});

test("{§executor-discovery} a schema that requires one of several inputs previews its first branch while keeping branch alternatives visible in the aside (#1473)", () => {
    const oneOf = {
        type: "object", additionalProperties: false,
        properties: { source: { type: "string" }, configuration: { type: "object" } },
        anyOf: [{ required: ["source"] }, { required: ["configuration"] }],
    };
    assert.equal(ToolInputSchema.preview(oneOf), '{"source": ""}');
    assert.deepEqual(ToolInputSchema.requiredFields(oneOf), ["source"]);
    assert.equal(ToolInputSchema.asideNote(oneOf), "(or configuration: object)");
    assert.deepEqual(ToolInputSchema.requiredFields({ type: "object", required: ["a"], anyOf: [{ required: ["a", "b"] }] }), ["a", "b"]);

    const jsExec: JsonSchema = {
        type: "object",
        additionalProperties: false,
        anyOf: [{ required: ["text"] }, { required: ["script"] }],
        properties: {
            text: { type: "string" },
            script: { type: "string" },
            args: { type: "array", items: { type: "string" } },
            cwd: { type: "string" },
        },
    };
    assert.equal(ToolInputSchema.preview(jsExec), '{"text": ""}');
    assert.equal(ToolInputSchema.asideNote(jsExec), "(or script: string; args?: string[], cwd?: string)");
});

test("{§executor-discovery} surfaces optional properties, nested object/array shapes, and bounded tails (#1228)", () => {
    const fillForm = {
        type: "object",
        required: ["fields"],
        properties: {
            fields: {
                type: "array",
                items: {
                    type: "object",
                    required: ["target", "name", "type", "value"],
                    properties: {
                        element: { type: "string" },
                        name: { type: "string" },
                        target: { type: "string" },
                        type: { type: "string", enum: ["textbox", "checkbox", "radio", "combobox", "slider"] },
                        value: { type: "string" },
                    },
                },
            },
        },
    };
    assert.equal(
        ToolInputSchema.asideNote(fillForm),
        '(fields: {target: string, name: string, type: "textbox"|"checkbox"|"radio"|"combobox"|"slider", value: string, element?: string}[])',
    );
    assert.equal(
        ToolInputSchema.expression("browser", {
            body: { role: "JSON arguments", required: true },
            target: { role: "MCP tool", required: true, kind: "literal" },
            inputSchema: fillForm,
        }, { exactTarget: "browser_fill_form", aside: "-> Fill form --", schemaPath: "mcp:///browser/browser_fill_form.json" }),
        '`browser_fill_form` `{"fields": []}` — Description: -> Fill form — (fields: {target: string, name: string, type: "textbox"|"checkbox"|"radio"|"combobox"|"slider", value: string, element?: string}[]) Schema: mcp:///browser/browser_fill_form.json',
    );

    const manyOptionalProps = Object.fromEntries(Array.from({ length: 18 }, (_, i) => [`opt${i}`, { type: "string" }]));
    const capped = ToolInputSchema.asideNote({ type: "object", properties: manyOptionalProps });
    assert.ok(capped?.endsWith(", … +2 opt)"), `expected bounded optional tail, got ${capped}`);

    assert.equal(
        ToolInputSchema.asideNote({
            type: "object",
            properties: {
                discover: {
                    type: ["string", "object", "boolean"],
                    properties: { query: { type: "string" }, limit: { type: "integer" } },
                },
            },
        }),
        "(discover?: string|object|boolean)",
    );

    assert.equal(
        ToolInputSchema.asideNote({
            type: "object",
            required: ["mode"],
            properties: {
                mode: { type: "string", enum: ["list", "add"] },
                alias: { type: "string" },
                definition: { $ref: "https://schemas.plurnk.xyz/v0/McpServerDefinition.json" },
                selector: { $ref: "#/$defs/selector" },
            },
            $defs: { selector: { oneOf: [{ type: "string" }, { type: "integer" }] } },
        }),
        '(mode: "list"|"add"; alias?: string, definition?: {type: "stdio", command: string, args?: string[], env?: object, cwd?: string, plurnkWorkspace?: string|string[], … +2 opt}|{type: "streamable-http", url: string, headers?: object, authorization?: object, plurnkWorkspace?: string|string[], plurnkSession?: string, … +1 opt}, selector?: string|integer)',
    );

    const topLevelUnion = Validator.schemaByRef("https://schemas.plurnk.xyz/v0/McpServerDefinition.json") as JsonSchema;
    assert.equal(ToolInputSchema.preview(topLevelUnion), '{"type": "stdio", "command": ""}');
    assert.equal(
        ToolInputSchema.asideNote(topLevelUnion),
        '({type: "stdio", command: string, args?: string[], env?: object, cwd?: string, plurnkWorkspace?: string|string[], … +2 opt}|{type: "streamable-http", url: string, headers?: object, authorization?: object, plurnkWorkspace?: string|string[], plurnkSession?: string, … +1 opt})',
    );
});

test("{§executor-discovery} targetSegment encodes reserved URI characters and references resolves repository schemas", () => {
    assert.equal(ToolInputSchema.targetSegment("issue/read(1)!"), "issue%2Fread%281%29%21");
    const ref = "https://schemas.plurnk.xyz/v0/McpServerDefinition.json";
    const schema = {
        $id: "https://example.com/root.json",
        type: "object",
        properties: {
            definition: { $ref: ref },
            external: { $ref: "https://not-a-server.invalid/schema.json" },
        },
    };
    assert.deepEqual(ToolInputSchema.references(schema), [
        Validator.schemaByRef(ref),
        Validator.schemaByRef("https://schemas.plurnk.xyz/v0/SkillDefinition.json"),
        Validator.schemaByRef("https://schemas.plurnk.xyz/v0/McpOAuth.json"),
    ]);
});

test("{§executor-discovery} projects numeric bounds, scalar defaults, valid preview bounds, safe-integer sentinel elision, and string-default elision (#1731)", () => {
    const zeroBasedPaged: JsonSchema = {
        type: "object",
        required: ["access_token"],
        properties: {
            query: { type: "string", default: "" },
            page_index: { type: "integer", minimum: 0, default: 0 },
            page_limit: { type: "integer", minimum: 1, maximum: 20, default: 5 },
            sort_by: { anyOf: [{ type: "string" }, { type: "null" }], default: null },
            access_token: { type: "string" },
        },
    };
    assert.equal(ToolInputSchema.preview(zeroBasedPaged), '{"access_token": ""}');
    assert.equal(
        ToolInputSchema.asideNote(zeroBasedPaged),
        '(query?: string = "", page_index?: integer[>=0] = 0, page_limit?: integer[1..20] = 5, sort_by?: string|null = null)',
    );

    const oneBasedAndBoundsMatrix: JsonSchema = {
        type: "object",
        required: ["page", "ratio", "negative_rank"],
        properties: {
            page: { type: "integer", minimum: 1 },
            ratio: { type: "number", exclusiveMinimum: 0, maximum: 1 },
            negative_rank: { type: "integer", maximum: -1 },
            per_page: { type: "integer", minimum: 1, maximum: 100, default: 30 },
            offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
            unbounded_safe: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
            upper_inclusive: { type: "number", maximum: 50 },
            upper_exclusive: { type: "integer", exclusiveMaximum: 10 },
            half_open_right: { type: "number", minimum: 0, exclusiveMaximum: 1 },
            open_both: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
            draft04_exclusive: { type: "number", minimum: 0, exclusiveMinimum: true },
            order: { $ref: "#/$defs/order", default: "asc" },
            include_archived: { type: "boolean", default: false },
            long_prompt: { type: "string", default: "a".repeat(33) },
            multiline_note: { type: "string", default: "line1\nline2" },
            nested: {
                type: "object",
                properties: {
                    limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
                },
            },
        },
        $defs: {
            order: { type: "string", enum: ["asc", "desc"] },
        },
    };
    assert.equal(ToolInputSchema.preview(oneBasedAndBoundsMatrix), '{"page": 1, "ratio": 0.5, "negative_rank": -1}');
    assert.equal(
        ToolInputSchema.asideNote(oneBasedAndBoundsMatrix),
        '(page: integer[>=1], ratio: number[>0..1], negative_rank: integer[<=-1]; per_page?: integer[1..100] = 30, offset?: integer[>=0], unbounded_safe?: integer, upper_inclusive?: number[<=50], upper_exclusive?: integer[<10], half_open_right?: number[0..<1], open_both?: number[>0..<1], draft04_exclusive?: number[>0], order?: "asc"|"desc" = "asc", include_archived?: boolean = false, long_prompt?: string, multiline_note?: string, nested?: {limit?: integer[1..25] = 10})',
    );
});

test("{§executor-discovery} projects non-trivial parameter descriptions, filters identifier echoes, truncates with ellipsis, and detects elided schema details (#1733)", () => {
    const completeTask: JsonSchema = {
        type: "object",
        required: [],
        properties: {
            answer: {
                description: "The answer to the task instruction. Pass it if and only if the task requests an answer. If the task is not a question, leave it null.",
                default: null,
                anyOf: [{ type: "number" }, { type: "integer" }, { type: "string" }],
            },
            status: {
                type: "string",
                enum: ["success", "fail"],
                description: "Mark the task complete.",
                default: "success",
            },
            page_index: {
                type: "integer",
                description: "The page index.",
            },
            repoId: {
                type: "string",
                description: "repo id!",
            },
        },
    };
    const projected = ToolInputSchema.propertyDescriptions(completeTask, 512);
    assert.equal(projected.elided, false);
    assert.deepEqual(projected.lines, [
        "- `answer`: The answer to the task instruction. Pass it if and only if the task requests an answer. If the task is not a question, leave it null.",
        "- `status`: Mark the task complete.",
    ]);
    assert.equal(ToolInputSchema.hasElidedDetail(completeTask, 512), false);
    assert.equal(ToolInputSchema.hasElidedDetail(completeTask, 0), true, "omitting non-trivial descriptions counts as elided");

    const truncated = ToolInputSchema.propertyDescriptions(completeTask, 40);
    assert.equal(truncated.elided, true);
    assert.ok(truncated.lines[0]?.endsWith("…"));
    assert.equal(ToolInputSchema.hasElidedDetail(completeTask, 40), true);

    const rendered = ToolInputSchema.expression("supervisor", {
        body: { role: "JSON arguments", required: false },
        target: { role: "MCP tool", required: true, kind: "literal" },
        inputSchema: completeTask,
    }, {
        exactTarget: "supervisor__complete_task",
        aside: "Mark the currently active task as complete with the given answer.",
        includeSchemaNote: true,
        propertyDescriptionChars: 512,
    });
    assert.equal(
        rendered,
        [
            '`supervisor__complete_task` `{}` — Mark the currently active task as complete with the given answer. (answer?: number|integer|string = null, status?: "success"|"fail" = "success", page_index?: integer, repoId?: string)',
            "- `answer`: The answer to the task instruction. Pass it if and only if the task requests an answer. If the task is not a question, leave it null.",
            "- `status`: Mark the task complete.",
        ].join("\n"),
    );

    const nestedAndConstrained: JsonSchema = {
        type: "object",
        required: ["filter"],
        properties: {
            filter: {
                type: "object",
                properties: {
                    since: { type: "string", format: "date", description: "Inclusive ISO-8601 start date (YYYY-MM-DD)." },
                },
            },
            items: {
                type: "array",
                items: {
                    type: "object",
                    properties: {
                        sku: { type: "string", description: "Catalog SKU code." },
                    },
                },
            },
        },
    };
    assert.deepEqual(ToolInputSchema.propertyDescriptions(nestedAndConstrained, 512).lines, [
        "- `filter.since`: Inclusive ISO-8601 start date (YYYY-MM-DD).",
        "- `items[].sku`: Catalog SKU code.",
    ]);
    assert.equal(ToolInputSchema.hasElidedDetail(nestedAndConstrained, 512), true, "string format constraint triggers elided detail");
});
