import assert from "node:assert/strict";
import test, { describe } from "node:test";
import ToolResources from "./ToolResources.ts";
import EntryManifest from "../schemes/_entry-manifest.ts";
import { Lexer } from "marked";
import { plurnkRuntimeDecl } from "./FunctionalityManager.ts";
import { ALL_CORE_OPERATION_TOOLS } from "./CoreOperationTools.ts";
import { PLURNK_OPS, Validator, type JsonSchema } from "@plurnk/plurnk-contracts";

describe("ToolResources", () => {
test("{§tools-resource-materialization} renders a general runtime as one self-describing resource", () => {
    const resources = ToolResources.render({
        runtime: "example",
        summary: "Compute a thing.",
        invocation: {
            body: { role: "query", required: true },
            example: { body: "something" },
        },
        details: "## Scope\n\nRead-only.",
        registry: null,
    });

    assert.deepEqual(resources.map(({ scheme, pathname }) => `${scheme}://${pathname}`), ["plurnk:///example.md"]);
    const content = resources[0]?.content ?? "";
    assert.match(content, /^# example$/m);
    assert.match(
        content,
        /^## Summary\n\n`example` `\{"text":"something"\}` — Compute a thing\.$/m,
    );
    assert.match(content, /^## Invocation$/m);
    assert.match(content, /^\| body \| required: query \|$/m);
    assert.match(content, /`example` `\{"text":"something"\}` — Compute a thing\./);
    const summary = content.split("## Summary\n\n")[1].split("\n\n")[0];
    assert.equal(Lexer.lex(summary)[0]?.type, "paragraph", "the generic Markdown Summary projection discovers a single paragraph");
    assert.match(content, /^## Scope$/m);
});

test("{§tools-resource-materialization} retains authored non-schema invocations and supplemental details", () => {
    const resources = ToolResources.render({
        runtime: "gitea",
        summary: "Use enabled tools from the gitea MCP server.",
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "MCP tool", required: true, kind: "literal" },
            example: { target: "tool_name" },
        },
        details: "",
        registry: {
            tools: [
                {
                    target: "issue/read",
                    summary: "Read one issue and its discussion.",
                    invocation: {
                        body: { role: "JSON arguments", required: true },
                        target: { role: "MCP tool", required: true, kind: "literal" },
                        signature: '{"owner": string, "repo": string, "index": integer}',
                    },
                    details: "## Inputs\n\n| Property | Required | Contract | Description |\n| --- | --- | --- | --- |\n| `owner` | yes | `string` | Repository owner. |",
                },
                {
                    target: "index",
                    summary: "List repository issues.",
                    invocation: {
                        body: { role: "JSON arguments", required: false },
                        target: { role: "MCP tool", required: true, kind: "literal" },
                        signature: '{"owner"?: string}',
                    },
                },
            ],
        },
    });

    assert.deepEqual(
        resources.map(({ scheme, pathname }) => `${scheme}://${pathname}`),
        ["plurnk:///gitea.md"],
        "authored witnesses without input schemas need no schema document",
    );
    const runtimeDoc = resources[0]?.content ?? "";
    assert.match(runtimeDoc, /^## Summary\n\nUse enabled tools from the gitea MCP server\.$/m);
    assert.match(runtimeDoc, /^## Tools\n\n`issue\/read`[\s\S]*$/m);
    assert.match(
        runtimeDoc,
        /^`index` `\{"owner"\?: string\}` — List repository issues\.$/m,
        "the invocation line is the whole teaching for a detail-less tool — no pointer",
    );
    assert.match(
        runtimeDoc,
        /^`issue\/read` `\{"owner": string, "repo": string, "index": integer\}` — Read one issue and its discussion\.$/m,
    );
    assert.doesNotMatch(runtimeDoc, /Schema: session:/, "no schema is fabricated for authored signatures");
    assert.doesNotMatch(runtimeDoc, /tool_name/, "the runtime document cannot advertise a rejected generic target");
    assert.match(runtimeDoc, /^## `issue\/read`$/m);
    assert.match(runtimeDoc, /^### Inputs$/m, "nested detail headings demote beneath the target section");
    assert.match(runtimeDoc, /^\| `owner` \| yes \| `string` \| Repository owner\. \|$/m);
    assert.doesNotMatch(runtimeDoc, /^## `index`$/m, "a detail-less tool earns no section");
});

test("{§tools-resource-materialization} derives an inventory summary from the effective exact tools", () => {
    const resources = ToolResources.render({
        runtime: "fixture",
        summary: { from: "tools" },
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "tool", required: true, kind: "literal" },
            example: { target: "tool_name" },
        },
        details: "",
        registry: {
            tools: [{
                target: "echo",
                summary: "Echo one message.",
                invocation: {
                    body: { role: "JSON arguments", required: false },
                    target: { role: "tool", required: true, kind: "literal" },
                    signature: '{"message": string}',
                },
            }],
        },
    });

    const runtimeDoc = resources[0]?.content ?? "";
    assert.match(runtimeDoc, /^## Summary\n\n`echo` `\{"message": string\}`$/m);
    assert.doesNotMatch(runtimeDoc, /fail/);
});

// {§find} — a runtime's summary is its complete menu, however many tools it has.
test("{§find} a large runtime's inventory summary names every tool", () => {
    const tool = (name: string) => ({
        target: name,
        summary: `${name} does a thing.`,
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "tool", required: true, kind: "literal" as const },
            signature: '{"query": string}',
        },
    });
    const targets = Array.from({ length: 24 }, (_, index) => `tool_number_${index + 1}_with_a_long_name`);
    const resources = ToolResources.render({
        runtime: "gitea",
        summary: { from: "tools" },
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "tool", required: true, kind: "literal" },
            example: { target: "tool_name" },
        },
        details: "",
        registry: { tools: targets.map(tool) },
    });
    const runtimeDoc = resources[0]?.content ?? "";
    const summary = /^## Summary\n\n(.*)$/m.exec(runtimeDoc)?.[1] ?? "";
    assert.ok(Array.from(summary).length > EntryManifest.summaryCodePoints(), "the complete menu is longer than the prose bound");
    assert.equal(summary, `Tools: ${targets.join(", ")}.`, "every tool is named in declaration order without fake pipe-in-brackets syntax");
    assert.doesNotMatch(summary, /…/);

    const small = ToolResources.render({
        runtime: "brave",
        summary: { from: "tools", description: "Brave Search MCP Server" },
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "tool", required: true, kind: "literal" },
            example: { target: "tool_name" },
        },
        details: "",
        registry: { tools: ["brave_web_search", "brave_news_search"].map(tool) },
    });
    assert.match(small[0]?.content ?? "", /^## Summary\n\nBrave Search MCP Server\. Tools: brave_web_search, brave_news_search\.$/m, "a runtime that fits lists its description and every tool");
});

test("{§tools-resource-materialization} normalizes multiline example bodies to single-line JSON previews in the summary witness", () => {
    const summary = "fixture.echo() // Echo structured input";
    const body = '{\n  "message": "hello"\n}';
    const resources = ToolResources.render({
        runtime: "fixture", summary, details: "",
        invocation: { body: { role: "JSON arguments", required: true }, example: { target: "echo", body } },
        registry: { tools: [{
            target: "echo", summary: "Echo structured input.",
            invocation: {
                body: { role: "JSON arguments", required: true },
                target: { role: "tool", required: true, kind: "literal" },
                example: { body },
            },
        }] },
    });
    const document = resources[0].content;
    const renderedSummary = document.split("## Summary\n\n")[1].split("\n\n")[0];
    assert.equal(renderedSummary, '`echo` `{ "message": "hello" }` — Echo structured input');
    assert.ok(document.includes('`echo` `{ "message": "hello" }` — Echo structured input.'));
});

test("{§tools-resource-materialization} a registry-less runtime with no details is marked invocation-only in its summary", () => {
    const invocation = { body: { role: "the program", required: false }, example: { body: "1+1" } };
    const [bare] = ToolResources.render({ runtime: "calc", summary: "Evaluate calculations.", invocation, details: "   ", registry: null });
    assert.match(bare.content, /^`calc` `\{"text":"1\+1"\}` — Evaluate calculations\. \(invocation only\)$/mu, "the summary line, and so the catalog row, says the document is header-only");
    const [taught] = ToolResources.render({ runtime: "calc", summary: "Evaluate calculations.", invocation, details: "Set `scale` first.", registry: null });
    assert.doesNotMatch(taught.content, /invocation only/u, "a runtime with a body is not marked");
    assert.ok(taught.content.endsWith("Set `scale` first."), "the body closes the document");
});

test("{§functionality-model-projection} {§question-tool} plurnk and external runtime docs and catalogs filter hidden tools regardless of position (#1473, #1479, #1651)", async () => {
    const targets = ["env", "mcp", "skills", "personas", "schedule", "members", "question", "storage"];
    const plurnkResources = ToolResources.render({
        runtime: plurnkRuntimeDecl.name, ...plurnkRuntimeDecl, resourcesPath: "/tools", details: "",
        registry: { tools: targets.map((target) => ({
            target, summary: `${target} summary.`, invocation: plurnkRuntimeDecl.invocation,
            definition: { name: target, description: `${target} summary.` },
        })) },
    });
    const plurnkDoc = plurnkResources.find(({ pathname }) => pathname === "/plurnk.md")!;
    const plurnkCatalog = plurnkResources.find(({ pathname }) => pathname === "/plurnk.json")!;
    const summary = plurnkDoc.content.split("## Summary\n\n")[1].split("\n\n")[0];
    assert.equal(summary, "Core operations, code execution, workspace configuration, and user questions. Tools: env, mcp, skills, personas, schedule, members, question, storage.");

    const hideQuestion = (path: string) => path !== "/plurnk/question.json";
    const filteredPlurnkSummary = await ToolResources.filterSummaryForVisibleTools("/plurnk.md", summary, hideQuestion);
    assert.equal(filteredPlurnkSummary, "Core operations, code execution, and workspace configuration. Tools: env, mcp, skills, personas, schedule, members, storage.");

    const expectedWithoutQuestion = ToolResources.render({
        runtime: plurnkRuntimeDecl.name,
        ...plurnkRuntimeDecl,
        summary: { from: "tools", description: "Core operations, code execution, and workspace configuration." },
        resourcesPath: "/tools",
        details: "",
        registry: { tools: targets.filter((t) => t !== "question").map((target) => ({
            target, summary: `${target} summary.`, invocation: plurnkRuntimeDecl.invocation,
            definition: { name: target, description: `${target} summary.` },
        })) },
    });
    assert.equal(
        await ToolResources.filterDocumentForVisibleTools("/plurnk.md", plurnkDoc.content, hideQuestion),
        expectedWithoutQuestion.find(({ pathname }) => pathname === "/plurnk.md")!.content,
        "filtering hidden non-trailing question produces the exact document without question",
    );
    assert.equal(
        await ToolResources.filterDocumentForVisibleTools("/plurnk.json", plurnkCatalog.content, hideQuestion),
        expectedWithoutQuestion.find(({ pathname }) => pathname === "/plurnk.json")!.content,
        "filtering /plurnk.json removes hidden tools cleanly",
    );

    const externalInvocation = {
        body: { role: "JSON arguments", required: false },
        target: { role: "MCP tool", required: true, kind: "literal" as const },
        signature: "{}",
    };
    const makeExternalTool = (target: string) => ({
        target,
        summary: `Run ${target}.`,
        invocation: externalInvocation,
        details: `## Notes\n\n\`\`\`md\n## Fenced inside ${target}\n\`\`\``,
        definition: { name: target, description: `Run ${target}.` },
    });
    const externalAll = ToolResources.render({
        runtime: "external",
        resourcesPath: "/tools",
        summary: { from: "tools", description: "External MCP Server" },
        invocation: externalInvocation,
        details: "",
        registry: { tools: ["alpha", "secret/ask", "beta"].map(makeExternalTool) },
    });
    const externalExpected = ToolResources.render({
        runtime: "external",
        resourcesPath: "/tools",
        summary: { from: "tools", description: "External MCP Server" },
        invocation: externalInvocation,
        details: "",
        registry: { tools: ["alpha", "beta"].map(makeExternalTool) },
    });
    const hideSecret = (path: string) => path !== "/external/secret%2Fask.json";
    assert.equal(
        await ToolResources.filterSummaryForVisibleTools(
            "/external.md",
            "External MCP Server. Tools: alpha, secret/ask, beta.",
            hideSecret,
        ),
        "External MCP Server. Tools: alpha, beta.",
    );
    assert.equal(
        await ToolResources.filterDocumentForVisibleTools(
            "/external.md",
            externalAll.find(({ pathname }) => pathname === "/external.md")!.content,
            hideSecret,
        ),
        externalExpected.find(({ pathname }) => pathname === "/external.md")!.content,
        "external runtime Markdown filters summary, invocation paragraph, and demoted detail section",
    );
    assert.equal(
        await ToolResources.filterDocumentForVisibleTools(
            "/external.json",
            externalAll.find(({ pathname }) => pathname === "/external.json")!.content,
            hideSecret,
        ),
        externalExpected.find(({ pathname }) => pathname === "/external.json")!.content,
        "external runtime JSON catalog filters hidden tools by percent-encoded segment",
    );
});

test("{§tools-resource-materialization} percent-encodes exact targets without reserving ordinary tool names", () => {
    assert.equal(ToolResources.targetSegment("index"), "index");
    assert.equal(ToolResources.targetSegment("../issue read"), "..%2Fissue%20read");
    assert.equal(ToolResources.targetSegment("issue%2Fread"), "issue%252Fread");
});

test("{§executor-discovery} an empty exact set publishes no runtime", () => {
    assert.deepEqual(ToolResources.render({
        runtime: "resources-only",
        summary: "An MCP server with no enabled tools.",
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "MCP tool", required: true, kind: "literal" },
            example: { target: "tool_name" },
        },
        details: "",
        registry: { tools: [] },
    }), []);
});
});

describe("ToolResources.schema", () => {
const schema = {
    type: "object",
    required: ["repo_id", "filter", "labels", "mode", "selector"],
    properties: {
        repo_id: { type: "integer", minimum: 1, description: "Repository identifier." },
        filter: { type: "object", properties: { state: { enum: ["open", "closed"] } } },
        labels: { type: "array", items: { type: "string" }, minItems: 1 },
        mode: { type: "string", enum: ["open", "all"] },
        selector: { $ref: "#/$defs/selector" },
        page: { type: "integer", default: 1 },
    },
    $defs: { selector: { oneOf: [{ type: "string" }, { type: "integer" }] } },
    if: { properties: { mode: { const: "all" } } },
    // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema's if/then keyword, not a thenable
    then: { required: ["page"] },
    additionalProperties: false,
};
const description = "List issues.\n\n## Selection\n\nUse mode to select the issue states.\n```json\n{}\n```";
const render = (runtime = "gitea", inputSchema: JsonSchema = schema) => ToolResources.render({
    runtime, resourcesPath: "/tools", summary: { from: "tools" }, details: "",
    invocation: {
        body: { role: "JSON arguments", required: false },
        target: { role: "tool", required: true, kind: "literal" },
        example: { target: "issue/read" },
    },
    registry: { tools: [{
        target: "issue/read", summary: "List issues.", details: description,
        invocation: {
            body: { role: "JSON arguments", required: true },
            target: { role: "tool", required: true, kind: "literal" },
            inputSchema,
        },
    }] },
});

test("{§executor-discovery} catalogs required top-level fields in the skeleton, surfaces enums/options in the aside, and preserves the complete schema separately", () => {
    const before = structuredClone(schema);
    const [family, detail] = render();
    assert.equal(family?.scheme, "mcp");
    assert.equal(family?.pathname, "/gitea.md");
    assert.equal(detail?.scheme, "mcp");
    assert.equal(detail?.pathname, "/gitea/issue%2Fread.json");
    assert.match(
        family.content,
        /^`issue\/read` `\{"repo_id": 1, "filter": \{\}, "labels": \[\], "mode": "open", "selector": null\}` — List issues\. \(repo_id: integer\[>=1\], filter: \{state\?: "open"\|"closed"\}, mode: "open"\|"all"; page\?: integer = 1\) Schema: mcp:\/\/\/gitea\/issue%2Fread\.json\n- `repo_id`: Repository identifier\.$/m,
    );
    assert.doesNotMatch(family.content, /oneOf|Selection|minItems/);
    const parsed = JSON.parse(detail.content) as Record<string, unknown>;
    assert.equal(parsed.description, description, "complete multiline description is preserved");
    assert.equal(parsed.title, "gitea: issue/read");
    assert.deepEqual(parsed.properties, schema.properties);
    assert.deepEqual(parsed.required, schema.required);
    assert.doesNotMatch(detail.content, /^## Summary$/m, "schema docs do not impersonate runtime summaries");
    assert.deepEqual(schema, before, "projection never mutates a server's schema");
    assert.equal(render("other")[1]?.pathname, "/other/issue%2Fread.json");
});

test("{§executor-discovery} top-level object unions preview the first branch and summarize branches in the aside", () => {
    const conditional = { type: "object", oneOf: [
        { properties: { first: { type: "string" } }, required: ["first"] },
        { properties: { second: { type: "number" } }, required: ["second"] },
    ] };
    const [family, detail] = render("conditional", conditional);
    assert.match(family.content, /^`issue\/read` `\{"first": ""\}` — List issues\. \(\{first: string\}\|\{second: number\}\) Schema: mcp:\/\/\/conditional\/issue%2Fread\.json$/m);
    assert.doesNotMatch(family.content, /oneOf/);
    const parsed = JSON.parse(detail.content) as Record<string, unknown>;
    assert.deepEqual(parsed.oneOf, conditional.oneOf);
});

test("{§executor-discovery} materializes an exact JSON catalog alongside the compact summary", () => {
    const definitions = [{ name: "issue/read", description, inputSchema: schema,
        outputSchema: { type: "object" }, annotations: { readOnlyHint: true },
        _meta: { vendor: { revision: 1 } },
    }, { name: "issue_write", inputSchema: { type: "object", additionalProperties: false } }];
    const before = structuredClone(definitions);
    const invocation = {
        body: { role: "JSON arguments", required: true },
        target: { role: "tool", required: true, kind: "literal" as const },
        inputSchema: schema,
    };
    const tools = definitions.map((definition) => ({
        target: definition.name, summary: "Manage issues.",
        invocation: { ...invocation, inputSchema: definition.inputSchema }, definition,
    }));
    const source = { runtime: "gitea", resourcesPath: "/tools", summary: { from: "tools" as const },
        details: "", invocation, registry: { tools } };
    const resources = ToolResources.render(source);
    const catalog = resources.find(({ pathname }) => pathname === "/gitea.json");
    assert.ok(catalog, "the family has a sibling JSON catalog");
    assert.deepEqual(JSON.parse(catalog.content), { tools: definitions });
    assert.equal(catalog.content, JSON.stringify({ tools: definitions }, null, 2));
    assert.doesNotMatch(resources[0].content, /mcp:\/\/\/gitea\.json/);
    assert.doesNotMatch(resources[0].content, /outputSchema|vendor|revision/);
    assert.deepEqual(resources.slice(1, 3).map(({ pathname }) => pathname), [
        "/gitea/issue%2Fread.json", "/gitea/issue_write.json",
    ], "individual input schemas remain separately readable");
    const withoutDefinitions = ToolResources.render({ ...source, registry: {
        tools: tools.map((tool) => ({ target: tool.target, summary: tool.summary, invocation: tool.invocation })),
    } });
    const summary = (content: string) => content.split("## Summary\n\n")[1].split("\n\n")[0];
    assert.equal(summary(resources[0].content), summary(withoutDefinitions[0].content));
    assert.ok(!withoutDefinitions.some(({ pathname }) => pathname === catalog.pathname));
    assert.deepEqual(ToolResources.render({ ...source, registry: { tools: [] } }), []);
    assert.deepEqual(definitions, before);
});

test("{§tools-resource-materialization} a featured exact tool includes its required input without expanding the family", () => {
    const tool = {
        target: "search", summary: "Search documents.",
        invocation: {
            body: { role: "JSON arguments", required: true },
            inputSchema: { type: "object", required: ["query"], properties: {
                query: { type: "string" }, page: { type: "integer" },
            } },
        },
    };
    const family = (summary: string) => ToolResources.render({
        runtime: "brave", summary, details: "", invocation: tool.invocation,
        registry: { tools: [tool, { ...tool, target: "news" }] },
    })[0].content.split("## Summary\n\n")[1].split("\n\n")[0];
    assert.equal(family("brave.search() // Search documents"), '`search` `{"query": ""}` — Search documents');
    assert.equal(family("await brave.search(); // Search documents"), '`search` `{"query": ""}` — Search documents');
    for (const authored of [
        "Search documents and news.",
        'brave["search|news"]()',
        "brave.disabled()",
        "other.search()",
        'brave.search({"query":"example"}) // Search documents',
    ]) assert.equal(family(authored), authored);
});

test("{§tools-resource-materialization} aside normalization preserves double-hyphen runtime schema paths", () => {
    const [, detail] = render("gitea--private");
    assert.equal(detail.pathname, "/gitea--private/issue%2Fread.json");
});

test("{§executor-discovery} general schema-backed runtimes also expose an on-demand schema", () => {
    const [family, detail] = ToolResources.render({
        runtime: "query", summary: "Run a query.", details: description, registry: null,
        invocation: { body: { role: "JSON arguments", required: true }, inputSchema: schema },
    });
    assert.equal(detail.scheme, "plurnk");
    assert.equal(detail.pathname, "/query/input.json");
    assert.ok(family.content.includes(`Schema: plurnk://${detail.pathname}`));
    assert.ok(family.content.includes('{"repo_id": 1, "filter": {}, "labels": [], "mode": "open", "selector": null}'));
    assert.deepEqual((JSON.parse(detail.content) as Record<string, unknown>).properties, schema.properties);
});

test("{§executor-discovery} includes original repository-owned referenced schemas without fetching external references", () => {
    const ref = "https://schemas.plurnk.xyz/v0/McpServerDefinition.json";
    const input = { type: "object", required: ["definition"], properties: { definition: { $ref: ref } } };
    const [, detail] = render("mcp", input);
    const parsed = JSON.parse(detail.content) as Record<string, unknown>;
    assert.deepEqual(parsed.properties, input.properties);
    assert.deepEqual((parsed.$defs as Record<string, unknown>)[ref], Validator.schemaByRef(ref));
    const external = { $ref: "https://not-a-server.invalid/schema.json" };
    const [, extDetail] = render("external", external);
    assert.equal((JSON.parse(extDetail.content) as Record<string, unknown>).$ref, external.$ref);
});

test("{§executor-discovery} surfaces optional properties, nested object/array shapes, and bounded tails in the aside (#1228)", () => {
    const withOptions = ToolResources.render({
        runtime: "gitea", resourcesPath: "/tools", summary: { from: "tools" }, details: "",
        invocation: { body: { role: "JSON arguments", required: true }, target: { role: "tool", required: true, kind: "literal" }, example: { target: "search" } },
        registry: { tools: [{
            target: "search", summary: "Search repos.", details: "",
            invocation: {
                body: { role: "JSON arguments", required: true },
                target: { role: "tool", required: true, kind: "literal" },
                inputSchema: {
                    type: "object", required: ["query"],
                    properties: {
                        query: { type: "string" },
                        page: { type: "integer" },
                        sort: { type: "string" },
                        state: { type: "string", enum: ["open", "closed", "all"] },
                        labels: { type: "array", items: { type: "string" } },
                    },
                },
            },
        }] },
    })[0].content;
    assert.equal(
        withOptions.split("## Summary\n\n")[1]?.split("\n\n")[0],
        '`search` `{"query": ""}` — (page?: integer, sort?: string, state?: "open"|"closed"|"all", labels?: string[])',
        "single-tool runtime ## Summary witness projects compact parameter signature note (#703)",
    );
    assert.match(withOptions, /^`search` `\{"query": ""\}` — Search repos\. \(page\?: integer, sort\?: string, state\?: "open"\|"closed"\|"all", labels\?: string\[\]\)$/m);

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
        ToolResources.expression("browser", {
            body: { role: "JSON arguments", required: true },
            target: { role: "MCP tool", required: true, kind: "literal" },
            inputSchema: fillForm,
        }, "browser_fill_form"),
        '`browser_fill_form` `{"fields": []}` — (fields: {target: string, name: string, type: "textbox"|"checkbox"|"radio"|"combobox"|"slider", value: string, element?: string}[])',
    );

    const noOptions = ToolResources.render({
        runtime: "gitea", resourcesPath: "/tools", summary: { from: "tools" }, details: "",
        invocation: { body: { role: "JSON arguments", required: true }, target: { role: "tool", required: true, kind: "literal" }, example: { target: "search" } },
        registry: { tools: [{
            target: "search", summary: "Search repos.", details: "",
            invocation: {
                body: { role: "JSON arguments", required: true },
                target: { role: "tool", required: true, kind: "literal" },
                inputSchema: {
                    type: "object", required: ["query"],
                    properties: { query: { type: "string" } },
                },
            },
        }] },
    })[0].content;
    assert.match(noOptions, /^`search` `\{"query": ""\}` — Search repos\.$/m);
});

test("{§functionality-model-projection} {§tools-resource-materialization} renders all 14 Core VM operations on mcp:///plurnk.md with validated JSON Schema examples", () => {
    assert.deepEqual(
        ALL_CORE_OPERATION_TOOLS.map(({ target }) => target).toSorted(),
        [...PLURNK_OPS].toSorted(),
        "every Core VM operation is registered as a plurnk tool",
    );
    const rendered = ToolResources.render({
        runtime: plurnkRuntimeDecl.name,
        ...plurnkRuntimeDecl,
        details: plurnkRuntimeDecl.details ?? "",
        registry: { tools: [...ALL_CORE_OPERATION_TOOLS] },
    });
    const indexDoc = rendered.find(({ scheme, pathname }) => scheme === "mcp" && pathname === "/plurnk.md");
    assert.ok(indexDoc);
    assert.match(
        indexDoc.content,
        /^`note` `\{"text": ""\}` — Distill and persist conclusions, findings, and plans across turns\.$/m,
    );
    assert.match(
        indexDoc.content,
        /^`find` `\{"path": ""\}` — List matching paths, or match pattern locations inside a path; range pages results\./m,
    );
    assert.match(
        indexDoc.content,
        /^`copy` `\{"from": "", "to": ""\}` — Copy files, entries, streams, or text regions\. \(from: string\|\{path: string, range\?: string, pattern\?: string, headers\?: object\}, to: string\|\{path: string, range\?: string, pattern\?: string, headers\?: object\}\)$/m,
    );
    assert.match(
        indexDoc.content,
        /^`kill` `\{"path": ""\}` — Delete an entry, stop a live stream or child session, or curate log:\/\/\/ items \("log:\/\/\/1\/2\/3" or "log:\/\/\/1\/\[2-7\]\/\*\/\{read,sh\}"; turn 1 is fixed\)\./m,
    );
    assert.match(
        indexDoc.content,
        /^`read` `\{"path": ""\}` — Read files \(admitting untracked on-disk paths when `autoAdd` is `true`, as `find` does\), entries, streams, or only the lines a pattern selects \(`range` "1,100", "-50,-1", or "1,-1" bounds source lines\)\./m,
    );
    assert.match(
        indexDoc.content,
        /^`edit` `\{"path": ""\}` — Create a file or entry, or replace all pattern matches or a 1-based\/@hash range \("@a1b2c" from read's N<@hash> gutter or "42" replaces a line; "@a1b2c,@d3e4f" or "42,50" replaces a span, "1,-1" whole entry; "0" prepends; "-1" appends; "@a1b2c,1,@a1b2c,1" inserts before @a1b2c; "@a1b2c,5,@a1b2c,8" columns \[5,8\)\)\./m,
    );
    assert.match(
        indexDoc.content,
        /^`work` `\{"text": ""\}` — Delegate a task to a child session \("session:\/\/<name>"\); its `done` returns the answer, and `session:\/\/<name>` persists for later tasks \(`session:\/\/<name>\/AGENTS\.md` sets standing instructions\)\./m,
    );
    assert.match(
        indexDoc.content,
        /^`send` `\{"text": ""\}` — Deliver a continuing progress update, or send a message to another session \(`session:\/\/<name>`, `reply: false` for one-way notice\) or stream target\./m,
    );
    assert.match(
        indexDoc.content,
        /^`done` `\{"text": ""\}` — Deliver the final response to resolve an Open Message and return it to the caller \(pass `target` "message:\/\/<session>\/<id>" when multiple are open\)\./m,
    );
    assert.match(
        indexDoc.content,
        /^`fail` `\{"text": ""\}` — Resolve an Open Message as failed \(pass `target` "message:\/\/<session>\/<id>" when multiple are open\)\./m,
    );
    assert.doesNotMatch(
        indexDoc.content,
        /mcp:\/\/\/plurnk\/\w+\.json/,
        "mcp:///plurnk.md stays self-sufficient without schema pull-bait",
    );
    assert.doesNotMatch(indexDoc.content, /Schema: mcp:\/\/\/plurnk\//);
    assert.doesNotMatch(indexDoc.content, /plurnk\.\w+\(/, "mcp:///plurnk.md contains zero call-syntax examples");
    for (const tool of ALL_CORE_OPERATION_TOOLS) {
        assert.ok(indexDoc.content.includes(`\`${tool.target}\` `), `mcp:///plurnk.md includes ${tool.target}`);
        const schemaDoc = rendered.find(({ scheme, pathname }) => scheme === "mcp" && pathname === `/plurnk/${tool.target}.json`);
        assert.ok(schemaDoc, `mcp:///plurnk/${tool.target}.json is materialized`);
        const parsedSchema = JSON.parse(schemaDoc.content) as JsonSchema & { title: string; description?: string; examples?: unknown[] };
        assert.equal(parsedSchema.title, `plurnk: ${tool.target}`);
        assert.ok(Array.isArray(parsedSchema.examples) && parsedSchema.examples.length > 0, `${tool.target}.json carries JSON Schema examples`);
        for (const example of parsedSchema.examples) {
            assert.equal(Validator.validateJsonSchemaInstance(tool.invocation.inputSchema!, example).valid, true, `${tool.target} schema example validates`);
        }
        assert.doesNotMatch(schemaDoc.content, /plurnk\.\w+\(/, `${tool.target}.json contains zero call-syntax examples`);
    }
});

test("{§tools-resource-materialization} {§executor-discovery} projects parameter descriptions on pull-tier MCP pages, surfaces child Schema URIs only when detail is elided, and filters multi-line blocks atomically (#1733)", async () => {
    const completeTaskSchema: JsonSchema = {
        type: "object",
        required: [],
        properties: {
            answer: {
                description: "The answer to the task instruction. If the task is not a question, leave it null.",
                default: null,
                anyOf: [{ type: "number" }, { type: "integer" }, { type: "string" }],
            },
            status: {
                type: "string",
                enum: ["success", "fail"],
                description: "Mark the task complete.",
                default: "success",
            },
        },
    };
    const searchSchema: JsonSchema = {
        type: "object",
        required: ["query"],
        properties: {
            query: {
                type: "string",
                pattern: "^[a-z0-9_ -]+$",
                description: "Normalized search query.",
            },
        },
    };
    const rendered = ToolResources.render({
        runtime: "supervisor",
        resourcesPath: "/tools",
        summary: { from: "tools", description: "AppWorld Supervisor" },
        details: "",
        invocation: {
            body: { role: "JSON arguments", required: false },
            target: { role: "MCP tool", required: true, kind: "literal" },
            example: { target: "supervisor__complete_task" },
        },
        registry: {
            tools: [
                {
                    target: "supervisor__complete_task",
                    summary: "Mark the currently active task as complete with the given answer.",
                    details: "Mark the currently active task as complete with the given answer.",
                    invocation: {
                        body: { role: "JSON arguments", required: false },
                        target: { role: "MCP tool", required: true, kind: "literal" },
                        inputSchema: completeTaskSchema,
                    },
                },
                {
                    target: "supervisor__search",
                    summary: "Search tasks.",
                    details: "Search tasks.",
                    invocation: {
                        body: { role: "JSON arguments", required: true },
                        target: { role: "MCP tool", required: true, kind: "literal" },
                        inputSchema: searchSchema,
                    },
                },
            ],
        },
    });
    const doc = rendered[0].content;
    const summaryLine = doc.split("## Summary\n\n")[1].split("\n\n")[0];
    assert.equal(
        summaryLine,
        "AppWorld Supervisor. Tools: supervisor__complete_task, supervisor__search.",
        "Turn-0 ## Summary token footprint stays untouched",
    );
    assert.match(
        doc,
        /^`supervisor__complete_task` `\{\}` — Mark the currently active task as complete with the given answer\. \(answer\?: number\|integer\|string = null, status\?: "success"\|"fail" = "success"\)\n- `answer`: The answer to the task instruction\. If the task is not a question, leave it null\.\n- `status`: Mark the task complete\.$/m,
        "unelided tool projects full parameter descriptions with no redundant Schema pointer",
    );
    assert.match(
        doc,
        /^`supervisor__search` `\{"query": ""\}` — Search tasks\. Schema: mcp:\/\/\/supervisor\/supervisor__search\.json\n- `query`: Normalized search query\.$/m,
        "elided regex pattern constraint surfaces exact prefixed child Schema URI",
    );

    const filtered = await ToolResources.filterDocumentForVisibleTools(
        "/supervisor.md",
        doc,
        (path) => path !== "/supervisor/supervisor__complete_task.json",
    );
    assert.doesNotMatch(filtered, /supervisor__complete_task|leave it null/, "hidden tool removes both invocation line and parameter bullets");
    assert.match(filtered, /supervisor__search/);
});
});
