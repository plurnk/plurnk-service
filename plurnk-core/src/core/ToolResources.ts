import { Knob } from "@plurnk/plurnk-meta";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import { isExecution, isRecord, type JsonSchema } from "@plurnk/plurnk-contracts";
import {
    ToolInputSchema,
    type RuntimeInvocationDecl,
    type RuntimeSummaryDecl,
    type RuntimeToolRegistry,
} from "@plurnk/plurnk-execs";

export interface ToolResource {
    readonly scheme: "plurnk" | "mcp";
    readonly pathname: string;
    readonly content: string;
}

interface ToolSource {
    readonly runtime: string;
    readonly summary: RuntimeSummaryDecl;
    readonly invocation: RuntimeInvocationDecl;
    readonly details: string;
    readonly registry: RuntimeToolRegistry | null;
    // {§tools-resource-materialization} — relative to the Session's generated root.
    readonly resourcesPath?: string;
    readonly compactToolsIndex?: boolean;
}

const inlineCode = (value: string): string => {
    const longest = Math.max(0, ...[...value.matchAll(/`+/gu)].map((match) => match[0].length));
    const fence = "`".repeat(longest + 1);
    const padding = value.startsWith("`") || value.endsWith("`") ? " " : "";
    return `${fence}${padding}${value}${padding}${fence}`;
};

const unwrapLeadingInlineCode = (line: string): string | undefined => {
    const fence = /^(`+)/u.exec(line)?.[1];
    if (fence === undefined) return undefined;
    const rest = line.slice(fence.length);
    const close = new RegExp(`(?<!\`)${fence}(?!\`)`, "u").exec(rest);
    if (close === null) return undefined;
    const inner = rest.slice(0, close.index);
    if (
        inner.length >= 2
        && inner.startsWith(" ")
        && inner.endsWith(" ")
        && (inner[1] === "`" || inner[inner.length - 2] === "`")
    ) {
        return inner.slice(1, -1);
    }
    return inner;
};

const splitToolsBody = (body: string): { invocations: string[]; sections: string[] } => {
    const lines = body.split("\n");
    let fence: string | undefined;
    const sectionStarts: number[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const ticks = /^(`{3,}|~{3,})/u.exec(line)?.[1];
        if (fence === undefined && ticks !== undefined) fence = ticks;
        else if (fence !== undefined && line.trimEnd() === fence) fence = undefined;
        else if (fence === undefined && line.startsWith("## ") && i >= 2 && lines[i - 1] === "") {
            sectionStarts.push(i);
        }
    }
    if (sectionStarts.length === 0) {
        return { invocations: body.length === 0 ? [] : body.split("\n\n"), sections: [] };
    }
    const invocationsText = lines.slice(0, sectionStarts[0] - 1).join("\n");
    const sections = sectionStarts.map((start, idx) => {
        const end = idx + 1 < sectionStarts.length ? sectionStarts[idx + 1] - 1 : lines.length;
        return lines.slice(start, end).join("\n");
    });
    return {
        invocations: invocationsText.length === 0 ? [] : invocationsText.split("\n\n"),
        sections,
    };
};

const escapeCell = (value: string): string => value.replaceAll("|", "\\|");

const summaryParagraph = (value: string): string =>
    /^(?:[>#+*`~-]|\d+[.)]\s|<)/u.test(value) && !value.startsWith("`")
        ? `\\${value}`
        : value;

const requirement = (required: boolean): string => required ? "required" : "optional";

const invocationRows = (
    invocation: RuntimeInvocationDecl,
    exactTarget?: string,
): string[] => {
    const exclusive = invocation.exclusive === true ? "; choose either target or body" : "";
    const target = invocation.target === undefined
        ? "unavailable"
        : exactTarget === undefined
            ? `${requirement(invocation.target.required)}: ${invocation.target.role}${exclusive}`
            : `${requirement(invocation.target.required)}: exact target ${inlineCode(exactTarget)}; ${invocation.target.role}${exclusive}`;
    const body = `${requirement(invocation.body.required)}: ${invocation.body.role}${exclusive}`;
    return [
        "| Input | Contract |",
        "| --- | --- |",
        `| \`(target)\` | ${escapeCell(target)} |`,
        `| body | ${escapeCell(body)} |`,
    ];
};

const multiToolSummary = (targets: readonly string[], description?: string): string => {
    const roster = `Tools: ${targets.join(", ")}.`;
    const normalized = description === undefined ? "" : ToolInputSchema.asideText(description);
    if (normalized === "") return roster;
    const withPeriod = /[.!?]$/u.test(normalized) ? normalized : `${normalized}.`;
    return `${withPeriod} ${roster}`;
};
const invocationInput = (invocation: RuntimeInvocationDecl): string | undefined =>
    ToolInputSchema.input(invocation);

const summaryWitness = (
    runtime: string,
    invocation: RuntimeInvocationDecl,
    exactTarget: string | undefined,
    summary?: string,
): string => {
    const input = exactTarget === undefined && invocation.inputSchema === undefined
        ? invocation.example?.body
        : invocationInput(invocation);
    return ToolInputSchema.expression(runtime, invocation, {
        exactTarget,
        aside: summary,
        includeSchemaNote: false,
        body: input ?? null,
    });
};

const authoredSummary = (source: ToolSource, summary: string): string => {
    if (
        !summary.startsWith("await ")
        && !summary.startsWith("plurnk.")
        && !summary.startsWith(`${source.runtime}.`)
        && !summary.startsWith(`${source.runtime}[`)
    ) return summary;
    // {§mcp-expressions} — the source's own runtime is the known executor for its summary.
    const { items } = PlurnkParser.parseStatements(summary, { executors: [source.runtime] });
    const item = items[0];
    if (items.length !== 1 || item?.kind !== "statement" || !isExecution(item.statement)) return summary;
    const statement = item.statement;
    if (statement.runtime !== source.runtime || statement.body !== null || statement.target === null) return summary;
    const invocation = source.registry?.tools.find(({ target }) => target === statement.target?.raw)?.invocation;
    const input = invocation === undefined ? undefined : invocationInput(invocation);
    if (input === undefined) return summary;
    return ToolInputSchema.expression(source.runtime, invocation!, {
        exactTarget: statement.target.raw,
        aside: statement.aside ?? undefined,
        includeSchemaNote: false,
        body: input,
    });
};

const renderInvocation = (
    runtime: string,
    invocation: RuntimeInvocationDecl,
    exactTarget?: string,
    aside?: string,
    schemaPath?: string,
): string[] => [
    "## Invocation",
    "",
    ...invocationRows(invocation, exactTarget),
    "",
    ToolInputSchema.expression(runtime, invocation, {
        exactTarget,
        aside,
        schemaPath,
        body: invocationInput(invocation) ?? null,
    }),
];

const renderDocument = (
    title: string,
    summary: string,
    invocation: string[],
    details: string,
): string => [
    `# ${title}`,
    "",
    "## Summary",
    "",
    summaryParagraph(summary),
    "",
    ...invocation,
    ...(details.length === 0 ? [] : ["", details.trimEnd()]),
].join("\n");

const schemaDocument = (
    scheme: "plurnk" | "mcp",
    pathname: string,
    title: string,
    schema: JsonSchema,
    details: string,
    definition?: unknown,
): ToolResource => {
    const refs = ToolInputSchema.references(schema);
    const meta = isRecord(definition) ? definition : null;
    const doc: Record<string, unknown> = {
        title: typeof (schema as { title?: unknown }).title === "string"
            ? (schema as { title?: unknown }).title
            : typeof meta?.title === "string" ? `${title} (${meta.title})` : title,
        ...(details.trim().length === 0 || typeof (schema as { description?: unknown }).description === "string"
            ? {}
            : { description: details }),
        ...schema,
        ...(meta !== null && isRecord(meta.outputSchema) ? { outputSchema: meta.outputSchema } : {}),
        ...(meta !== null && isRecord(meta.annotations) && Object.keys(meta.annotations).length > 0 ? { annotations: meta.annotations } : {}),
        ...(meta !== null && isRecord(meta.execution) && Object.keys(meta.execution).length > 0 ? { execution: meta.execution } : {}),
    };
    if (refs.length > 0) {
        const existingDefs = (schema as { $defs?: Record<string, unknown> }).$defs ?? {};
        const defs: Record<string, unknown> = { ...existingDefs };
        for (const refDoc of refs) {
            const refId = (refDoc as { $id?: string }).$id;
            const defKey = refId ?? (refDoc as { title?: string }).title ?? "ref";
            defs[defKey] = refDoc;
        }
        doc.$defs = defs;
    }
    return {
        scheme,
        pathname,
        content: JSON.stringify(doc, null, 2),
    };
};

export default class ToolResources {
    // {§executor-discovery} An invocation's copyable expression: its call and input preview, as its document shows them.
    static expression(runtime: string, invocation: RuntimeInvocationDecl, exactTarget?: string): string {
        return ToolInputSchema.expression(runtime, invocation, { exactTarget });
    }

    static schemeOf(resourcesPath?: string): "plurnk" | "mcp" {
        return resourcesPath === "/tools" ? "mcp" : "plurnk";
    }

    static documentPath(runtime: string, _resourcesPath?: string): string {
        return `/${runtime}.md`;
    }

    static toolDocumentPath(runtime: string, target: string, resourcesPath?: string): string {
        return `${ToolResources.documentPath(runtime, resourcesPath).slice(0, -3)}/${ToolResources.targetSegment(target)}.json`;
    }

    // Every document `render` writes for a runtime: its page, its tool catalog, and its children.
    static documents(runtime: string, resourcesPath?: string): (pathname: string) => boolean {
        const page = ToolResources.documentPath(runtime, resourcesPath);
        const root = page.slice(0, -".md".length);
        return (pathname) => pathname === page || pathname === `${root}.json` || pathname.startsWith(`${root}/`);
    }

    static targetSegment(target: string): string {
        return ToolInputSchema.targetSegment(target);
    }

    static async filterSummaryForVisibleTools(
        pathname: string,
        aside: string | undefined,
        visible: (pathname: string) => boolean | Promise<boolean>,
    ): Promise<string | undefined> {
        if (aside === undefined || !pathname.endsWith(".md") || pathname.slice(1).includes("/")) return aside;
        if (pathname === "/plurnk.md") {
            const [hasQuestion, hasAdmin] = await Promise.all([
                visible("/plurnk/question.json"),
                visible("/plurnk/env.json"),
            ]);
            if (!hasQuestion && !hasAdmin) {
                aside = aside.replace(", workspace configuration, and user questions.", ".");
            } else if (!hasQuestion) {
                aside = aside.replace(", workspace configuration, and user questions.", ", and workspace configuration.");
            } else if (!hasAdmin) {
                aside = aside.replace(", workspace configuration, and user questions.", ", and user questions.");
            }
        }
        const match = /^(?:([\s\S]*) )?Tools: ([^\n]+)\.$/u.exec(aside);
        if (match === null) return aside;
        const [, description, rawTools] = match;
        const root = pathname.slice(0, -".md".length);
        const tools = rawTools.split(", ").filter((tool) => tool.length > 0);
        if (tools.length === 0) return aside;
        const checks = await Promise.all(tools.map(async (tool) => ({
            tool,
            isVisible: await visible(`${root}/${ToolResources.targetSegment(tool)}.json`),
        })));
        if (checks.every(({ isVisible }) => isVisible)) return aside;
        const kept = checks.filter(({ isVisible }) => isVisible).map(({ tool }) => tool);
        if (kept.length === 0) return aside;
        return description === undefined || description.length === 0
            ? `Tools: ${kept.join(", ")}.`
            : `${description} Tools: ${kept.join(", ")}.`;
    }

    static async filterDocumentForVisibleTools(
        pathname: string,
        content: string,
        visible: (pathname: string) => boolean | Promise<boolean>,
    ): Promise<string> {
        if ((!pathname.endsWith(".md") && !pathname.endsWith(".json")) || pathname.slice(1).includes("/")) return content;
        if (pathname.endsWith(".json")) {
            const root = pathname.slice(0, -".json".length);
            let parsed: unknown;
            try {
                parsed = JSON.parse(content);
            } catch {
                return content;
            }
            if (!isRecord(parsed) || !Array.isArray(parsed.tools)) return content;
            const checks = await Promise.all(parsed.tools.map(async (tool) =>
                !isRecord(tool) || typeof tool.name !== "string"
                    ? true
                    : await visible(`${root}/${ToolResources.targetSegment(tool.name)}.json`),
            ));
            if (checks.every(Boolean)) return content;
            return JSON.stringify({
                ...parsed,
                tools: parsed.tools.filter((_, index) => checks[index]),
            }, null, 2);
        }
        const summaryMarker = "\n## Summary\n\n";
        const toolsMarker = "\n## Tools\n\n";
        const summaryStart = content.indexOf(summaryMarker);
        if (summaryStart === -1) return content;
        const summaryLineStart = summaryStart + summaryMarker.length;
        const summaryLineEnd = content.indexOf("\n\n", summaryLineStart);
        if (summaryLineEnd === -1) return content;
        const summaryLine = content.slice(summaryLineStart, summaryLineEnd);
        const unescapedSummary = summaryLine.startsWith("\\") ? summaryLine.slice(1) : summaryLine;
        const filteredSummaryRaw = await ToolResources.filterSummaryForVisibleTools(pathname, unescapedSummary, visible);
        const filteredSummary = filteredSummaryRaw === undefined || filteredSummaryRaw === unescapedSummary
            ? summaryLine
            : summaryParagraph(filteredSummaryRaw);
        const toolsIndex = content.indexOf(toolsMarker, summaryLineEnd);
        if (toolsIndex === -1) {
            return filteredSummary === summaryLine
                ? content
                : `${content.slice(0, summaryLineStart)}${filteredSummary}${content.slice(summaryLineEnd)}`;
        }
        const root = pathname.slice(0, -".md".length);
        const { invocations, sections } = splitToolsBody(content.slice(toolsIndex + toolsMarker.length));
        const [invocationChecks, sectionChecks] = await Promise.all([
            Promise.all(invocations.map(async (paragraph) => {
                const target = unwrapLeadingInlineCode(paragraph);
                return target === undefined ? true : await visible(`${root}/${ToolResources.targetSegment(target)}.json`);
            })),
            Promise.all(sections.map(async (section) => {
                const firstLine = section.split("\n", 1)[0] ?? "";
                const target = firstLine.startsWith("## ") ? unwrapLeadingInlineCode(firstLine.slice(3)) : undefined;
                return target === undefined ? true : await visible(`${root}/${ToolResources.targetSegment(target)}.json`);
            })),
        ]);
        if (
            filteredSummary === summaryLine
            && invocationChecks.every(Boolean)
            && sectionChecks.every(Boolean)
        ) {
            return content;
        }
        const keptInvocations = invocations.filter((_, index) => invocationChecks[index]);
        const keptSections = sections.filter((_, index) => sectionChecks[index]);
        const tail = [
            "## Tools",
            "",
            keptInvocations.join("\n\n"),
            ...(keptSections.length === 0 ? [] : ["", keptSections.join("\n\n")]),
        ].join("\n");
        return `${content.slice(0, summaryLineStart)}${filteredSummary}${content.slice(summaryLineEnd, toolsIndex + 1)}${tail}`;
    }

    static render(source: ToolSource): ToolResource[] {
        const scheme = ToolResources.schemeOf(source.resourcesPath);
        const pathname = ToolResources.documentPath(source.runtime, source.resourcesPath);
        const childrenRoot = pathname.slice(0, -3);
        if (source.registry === null) {
            if (typeof source.summary !== "string") {
                throw new Error("runtime summary derives from tools but the runtime has no exact tool registry");
            }
            const schema = source.invocation.inputSchema;
            // {§tools-resource-materialization} — the catalog row must not advertise teaching that is not there.
            const headerOnly = schema === undefined && source.details.trim().length === 0;
            const summary = headerOnly ? `${source.summary} (invocation only)` : source.summary;
            const child = schema === undefined ? [] : [schemaDocument(
                scheme, `${childrenRoot}/input.json`, source.runtime, schema, source.details,
            )];
            return [{
                scheme,
                pathname,
                content: renderDocument(
                    source.runtime,
                    summaryWitness(source.runtime, source.invocation, undefined, summary),
                    renderInvocation(
                        source.runtime,
                        source.invocation,
                        undefined,
                        summary,
                        child[0] === undefined ? undefined : `${scheme}://${child[0].pathname}`,
                    ),
                    schema === undefined ? source.details : "",
                ),
            }, ...child];
        }
        if (source.registry.tools.length === 0) return [];

        // Declaration order is the taught order (a family's lifecycle verbs, a server's tools).
        const tools = source.registry.tools;
        // {§executor-discovery} — registry validation guarantees all definitions or none.
        const catalog: ToolResource[] = tools[0].definition === undefined ? [] : [{
            scheme,
            pathname: `${childrenRoot}.json`,
            content: JSON.stringify({ tools: tools.map(({ definition }) => definition) }, null, 2),
        }];
        const schemaPath = (target: string): string => `${childrenRoot}/${ToolResources.targetSegment(target)}.json`;
        // {§find} — the runtime's summary is its complete menu: a single-tool witness or a clean
        // `Tools: ...` roster shown whole by the catalog without fake pipe-in-brackets syntax.
        const summary = typeof source.summary === "string"
            ? authoredSummary(source, source.summary)
            : tools.length === 1
                ? summaryWitness(source.runtime, tools[0].invocation, tools[0].target, source.summary.description)
                : multiToolSummary(tools.map(({ target }) => target), source.summary.description);
        const compactToolsIndex = source.compactToolsIndex ?? (source.runtime === "plurnk");
        const paramChars = compactToolsIndex ? 0 : Knob.integer("PLURNK_SERVICE_TOOL_PARAM_CHARS", 0);
        const toolInvocations = tools.map((tool) => {
            const hasSchema = tool.invocation.inputSchema !== undefined;
            const normalizedDetails = ToolInputSchema.asideText(tool.details ?? "");
            const normalizedSummary = ToolInputSchema.asideText(tool.summary);
            const hasExtraDetails = normalizedDetails.length > 0 && normalizedDetails !== normalizedSummary;
            const showSchemaPath = !compactToolsIndex
                && hasSchema
                && (hasExtraDetails || ToolInputSchema.hasElidedDetail(tool.invocation.inputSchema, paramChars));
            return ToolInputSchema.expression(
                source.runtime,
                tool.invocation,
                {
                    exactTarget: tool.target,
                    aside: tool.summary,
                    ...(showSchemaPath ? { schemaPath: `${scheme}://${schemaPath(tool.target)}` } : {}),
                    includeSchemaNote: hasSchema,
                    propertyDescriptionChars: paramChars,
                    body: invocationInput(tool.invocation) ?? null,
                },
            );
        });
        // A target's details nest as `## <target>`; their own headings demote
        // one level so the target heading stays the section boundary.
        const demote = (value: string): string => {
            let marker: string | undefined;
            return value.split("\n").map((line) => {
                const ticks = /^(`{3,}|~{3,})/u.exec(line)?.[1];
                if (marker === undefined && ticks !== undefined) marker = ticks;
                else if (marker !== undefined && line.trimEnd() === marker) marker = undefined;
                return marker !== undefined ? line : line.replace(/^(#{2,5}) /u, "#$1 ");
            }).join("\n");
        };
        const sections = tools
            .filter((tool) => tool.invocation.inputSchema === undefined && (tool.details ?? "").length > 0)
            .map((tool) => `## ${inlineCode(tool.target)}\n\n${demote((tool.details ?? "").trimEnd())}`);
        const runtimeDetails = source.details.trimEnd();
        const runtimeDocument = renderDocument(
            source.runtime,
            summary,
            [
                ...(runtimeDetails.length === 0 ? [] : [runtimeDetails, ""]),
                "## Tools", "",
                toolInvocations.join("\n\n"),
            ],
            sections.join("\n\n"),
        );
        return [
            { scheme, pathname, content: runtimeDocument },
            ...tools.flatMap((tool) =>
                tool.invocation.inputSchema === undefined ? [] : [schemaDocument(
                    scheme, schemaPath(tool.target), `${source.runtime}: ${tool.target}`, tool.invocation.inputSchema, tool.details ?? "", tool.definition,
                )]),
            ...catalog,
        ];
    }
}
