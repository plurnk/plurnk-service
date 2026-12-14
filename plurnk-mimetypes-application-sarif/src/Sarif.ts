// {§sarif-reading} — OASIS SARIF 2.1.0 (`application/sarif+json`) projection, symbols, and JSON source regions.
import { BaseHandler, projectJsonToXml } from "@plurnk/plurnk-mimetypes/runtime";
import { JsonSource } from "@plurnk/plurnk-mimetypes-application-json";
import type { HandlerContent, MimeSymbol, QueryDialect, QueryMatch } from "@plurnk/plurnk-mimetypes/runtime";
import { getNodeValue, parseTree, type Node } from "jsonc-parser";

interface SarifMessage {
    readonly text?: unknown;
    readonly markdown?: unknown;
    readonly arguments?: unknown;
}

interface SarifRule {
    readonly id?: unknown;
    readonly defaultConfiguration?: { readonly level?: unknown };
}

interface SarifArtifact {
    readonly location?: { readonly uri?: unknown };
}

interface SarifPhysicalLocation {
    readonly artifactLocation?: {
        readonly uri?: unknown;
        readonly index?: unknown;
    };
    readonly region?: {
        readonly startLine?: unknown;
        readonly startColumn?: unknown;
        readonly endLine?: unknown;
        readonly endColumn?: unknown;
    };
}

interface SarifSuppression {
    readonly kind?: unknown;
    readonly status?: unknown;
}

interface SarifFix {
    readonly description?: SarifMessage;
}

interface SarifResult {
    readonly ruleId?: unknown;
    readonly ruleIndex?: unknown;
    readonly level?: unknown;
    readonly kind?: unknown;
    readonly message?: SarifMessage;
    readonly locations?: ReadonlyArray<{ readonly physicalLocation?: SarifPhysicalLocation }>;
    readonly suppressions?: readonly SarifSuppression[];
    readonly fixes?: readonly SarifFix[];
}

interface SarifRun {
    readonly tool?: {
        readonly driver?: {
            readonly name?: unknown;
            readonly semanticVersion?: unknown;
            readonly version?: unknown;
            readonly rules?: readonly SarifRule[];
        };
    };
    readonly artifacts?: readonly SarifArtifact[];
    readonly results?: readonly SarifResult[];
}

interface SarifLog {
    readonly version: "2.1.0";
    readonly runs: readonly SarifRun[];
}

interface Projection {
    readonly markdown: string;
    readonly symbols: MimeSymbol[];
    readonly summaryLine: string;
}

export default class Sarif extends BaseHandler {
    override extractRaw(content: HandlerContent): MimeSymbol[] {
        const doc = safeParseSarif(content);
        return doc !== null ? projectSarif(doc).symbols : [];
    }

    override content(content: HandlerContent): string | undefined {
        const doc = safeParseSarif(content);
        if (doc === null) return undefined;
        const md = projectSarif(doc).markdown;
        return md.length > 0 ? md : undefined;
    }

    override summary(content: HandlerContent): string | undefined {
        const doc = safeParseSarif(content);
        return doc !== null ? projectSarif(doc).summaryLine : undefined;
    }

    override deepJson(content: HandlerContent): unknown {
        return safeParseSarif(content);
    }

    override async query(
        content: HandlerContent,
        dialect: QueryDialect,
        pattern: string,
        flags?: string,
    ): Promise<QueryMatch[]> {
        if (dialect === "jsonpath" && typeof content === "string") {
            const tree = parseTree(content);
            if (tree !== undefined && isSarifLog(getNodeValue(tree))) {
                const { queryJsonpathObject } = await import("@plurnk/plurnk-mimetypes");
                return queryJsonpathObject(getNodeValue(tree) as unknown, pattern, sourceRegions(tree, content));
            }
        }
        return super.query(content, dialect, pattern, flags);
    }

    override deepXml(content: HandlerContent): Promise<string> {
        if (typeof content !== "string") return super.deepXml(content);
        const parsed = this.deepJson(content);
        if (parsed === null) return super.deepXml(content);
        const tree = parseTree(content);
        if (tree === undefined) return super.deepXml(content);
        const regions = sourceRegions(tree, content);
        const span = (pointer: string) => {
            const region = regions(pointer)?.[0];
            return region === undefined
                ? undefined
                : {
                      line: region.startLine,
                      endLine: region.endLine,
                      column: region.startColumn,
                      endColumn: region.endColumn,
                  };
        };
        return Promise.resolve(projectJsonToXml(parsed, "root", span, "value"));
    }

    override validate(content: HandlerContent): void {
        const value: unknown = JSON.parse(toStr(content));
        if (!isSarifLog(value)) {
            throw new SyntaxError("SARIF 2.1.0 document must be a JSON object with version '2.1.0' and a 'runs' array.");
        }
    }
}

function isSarifLog(value: unknown): value is SarifLog {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        (value as { version?: unknown }).version === "2.1.0" &&
        Array.isArray((value as { runs?: unknown }).runs)
    );
}

function safeParseSarif(content: HandlerContent): SarifLog | null {
    let value: unknown;
    try {
        value = JSON.parse(toStr(content));
    } catch (cause) {
        if (cause instanceof SyntaxError) return null;
        throw cause;
    }
    return isSarifLog(value) ? value : null;
}

function sourceRegions(tree: Node, content: string): (pointer: string) => QueryMatch["regions"] {
    const source = new JsonSource(content, tree);
    return (pointer) => {
        const region = source.region(pointer);
        return region === undefined ? undefined : [region];
    };
}

function isSuppressed(result: SarifResult): boolean {
    const suppressions = result.suppressions;
    if (!Array.isArray(suppressions) || suppressions.length === 0) return false;
    return suppressions.every(
        (item) =>
            typeof item === "object" &&
            item !== null &&
            (item.status === undefined || item.status === "accepted"),
    );
}

function formatMessage(msg: SarifMessage | undefined): string {
    if (msg === undefined || typeof msg !== "object" || msg === null) return "";
    const raw =
        typeof msg.text === "string" && msg.text.length > 0
            ? msg.text
            : typeof msg.markdown === "string"
              ? msg.markdown
              : "";
    if (raw.length === 0) return "";
    const args = Array.isArray(msg.arguments) ? msg.arguments : [];
    const interpolated = raw.replace(/\{(\d+)\}/gu, (whole, idxText: string) => {
        const idx = Number.parseInt(idxText, 10);
        const arg = args[idx];
        return typeof arg === "string" || typeof arg === "number" ? String(arg) : whole;
    });
    return interpolated.replace(/\s+/gu, " ").trim();
}

function posInt(val: unknown): number | undefined {
    return typeof val === "number" && Number.isSafeInteger(val) && val >= 1 ? val : undefined;
}

function formatLocation(
    loc: SarifPhysicalLocation | undefined,
    artifacts: readonly SarifArtifact[],
): string {
    if (loc === undefined || typeof loc !== "object" || loc === null) return "";
    const directUri =
        typeof loc.artifactLocation?.uri === "string" ? loc.artifactLocation.uri : undefined;
    const artifactIdx =
        typeof loc.artifactLocation?.index === "number" &&
        Number.isSafeInteger(loc.artifactLocation.index) &&
        loc.artifactLocation.index >= 0
            ? loc.artifactLocation.index
            : undefined;
    const indexedUri =
        directUri === undefined && artifactIdx !== undefined && typeof artifacts[artifactIdx]?.location?.uri === "string"
            ? artifacts[artifactIdx]?.location?.uri
            : undefined;
    const rawUri = (directUri ?? indexedUri ?? "").trim().replace(/^file:\/\//u, "").replace(/^\.\//u, "");
    if (rawUri.length === 0) return "";

    const startLine = posInt(loc.region?.startLine);
    if (startLine === undefined) return rawUri;
    const startCol = posInt(loc.region?.startColumn);
    const endLine = posInt(loc.region?.endLine);
    const endCol = posInt(loc.region?.endColumn);

    if (startCol !== undefined && endLine !== undefined && endCol !== undefined && (endLine !== startLine || endCol !== startCol)) {
        return `${rawUri}:${startLine}:${startCol}-${endLine}:${endCol}`;
    }
    if (startCol !== undefined) {
        return `${rawUri}:${startLine}:${startCol}`;
    }
    if (endLine !== undefined && endLine !== startLine) {
        return `${rawUri}:${startLine}-${endLine}`;
    }
    return `${rawUri}:${startLine}`;
}

function resolveRuleAndLevel(
    result: SarifResult,
    rules: readonly SarifRule[],
    ruleLevelsById: ReadonlyMap<string, string>,
): { ruleLabel: string; level: string } {
    const indexedRule =
        typeof result.ruleIndex === "number" &&
        Number.isSafeInteger(result.ruleIndex) &&
        result.ruleIndex >= 0
            ? rules[result.ruleIndex]
            : undefined;
    const ruleId =
        typeof result.ruleId === "string" && result.ruleId.trim().length > 0
            ? result.ruleId.trim()
            : typeof indexedRule?.id === "string" && indexedRule.id.trim().length > 0
              ? indexedRule.id.trim()
              : "finding";
    const explicitLevel = typeof result.level === "string" && result.level.trim().length > 0 ? result.level.trim() : undefined;
    const indexedDefault =
        typeof indexedRule?.defaultConfiguration?.level === "string"
            ? indexedRule.defaultConfiguration.level.trim()
            : undefined;
    const kindFallback =
        result.kind === "pass" || result.kind === "informational" || result.kind === "notApplicable"
            ? "none"
            : "warning";
    const level = explicitLevel ?? indexedDefault ?? ruleLevelsById.get(ruleId) ?? kindFallback;
    return { ruleLabel: ruleId, level };
}

function projectSarif(doc: SarifLog): Projection {
    const lines: string[] = [];
    const symbols: MimeSymbol[] = [];
    const toolNames: string[] = [];
    let totalActive = 0;
    let totalSuppressed = 0;

    if (doc.runs.length === 0) {
        return {
            markdown: "_No runs recorded in SARIF 2.1.0 report._",
            symbols: [],
            summaryLine: "SARIF 2.1.0 report: 0 runs, 0 findings",
        };
    }

    for (const [runIdx, run] of doc.runs.entries()) {
        if (lines.length > 0) lines.push("");
        const driverName =
            typeof run?.tool?.driver?.name === "string" && run.tool.driver.name.trim().length > 0
                ? run.tool.driver.name.trim()
                : "unknown-tool";
        const driverVersion =
            typeof run?.tool?.driver?.semanticVersion === "string" && run.tool.driver.semanticVersion.trim().length > 0
                ? run.tool.driver.semanticVersion.trim()
                : typeof run?.tool?.driver?.version === "string" && run.tool.driver.version.trim().length > 0
                  ? run.tool.driver.version.trim()
                  : "";
        const toolLabel = driverVersion.length > 0 ? `${driverName} ${driverVersion}` : driverName;
        toolNames.push(toolLabel);

        const rules = Array.isArray(run?.tool?.driver?.rules) ? run.tool.driver.rules : [];
        const ruleLevelsById = new Map<string, string>();
        for (const r of rules) {
            if (
                typeof r?.id === "string" &&
                r.id.trim().length > 0 &&
                typeof r?.defaultConfiguration?.level === "string" &&
                r.defaultConfiguration.level.trim().length > 0
            ) {
                ruleLevelsById.set(r.id.trim(), r.defaultConfiguration.level.trim());
            }
        }
        const artifacts = Array.isArray(run?.artifacts) ? run.artifacts : [];
        const rawResults = Array.isArray(run?.results) ? run.results : [];
        const activeResults: SarifResult[] = [];
        let suppressedCount = 0;
        for (const item of rawResults) {
            if (typeof item !== "object" || item === null) continue;
            if (isSuppressed(item)) {
                suppressedCount += 1;
            } else {
                activeResults.push(item);
            }
        }
        totalActive += activeResults.length;
        totalSuppressed += suppressedCount;

        const headingName = `Run ${runIdx + 1}: ${toolLabel}`;
        const countSummary = `${activeResults.length} ${activeResults.length === 1 ? "result" : "results"}${
            suppressedCount > 0 ? `, ${suppressedCount} suppressed` : ""
        }`;
        const headingLine = lines.length + 1;
        lines.push(`## ${headingName} (${countSummary})`);

        const findingSyms: MimeSymbol[] = [];
        if (activeResults.length === 0) {
            lines.push("_No active findings._");
        } else {
            for (const res of activeResults) {
                const { ruleLabel, level } = resolveRuleAndLevel(res, rules, ruleLevelsById);
                const firstLoc = Array.isArray(res.locations) ? res.locations[0]?.physicalLocation : undefined;
                const locLabel = formatLocation(firstLoc, artifacts);
                const msgLabel = formatMessage(res.message);
                const fixLabel = formatMessage(Array.isArray(res.fixes) ? res.fixes[0]?.description : undefined);

                const segments = [`- [${level}] ${ruleLabel}`];
                if (locLabel.length > 0) segments.push(locLabel);
                if (msgLabel.length > 0) segments.push(msgLabel);
                let lineText = segments.join(" — ");
                if (fixLabel.length > 0) lineText += ` (fix: ${fixLabel})`;

                lines.push(lineText);
                const lineNum = lines.length;
                findingSyms.push({
                    name: locLabel.length > 0 ? `${ruleLabel} @ ${locLabel}` : ruleLabel,
                    kind: "field",
                    container: headingName,
                    line: lineNum,
                    endLine: lineNum,
                });
            }
        }

        symbols.push(
            {
                name: headingName,
                kind: "heading",
                level: 2,
                line: headingLine,
                endLine: lines.length,
            },
            ...findingSyms,
        );
    }

    const summaryParts = [
        `SARIF 2.1.0 report: ${doc.runs.length} ${doc.runs.length === 1 ? "run" : "runs"} (${toolNames.join(", ")})`,
        `${totalActive} ${totalActive === 1 ? "finding" : "findings"}`,
        ...(totalSuppressed > 0 ? [`${totalSuppressed} suppressed`] : []),
    ];

    return {
        markdown: lines.join("\n"),
        symbols,
        summaryLine: summaryParts.join(", "),
    };
}

function toStr(content: HandlerContent): string {
    return typeof content === "string" ? content : new TextDecoder("utf-8").decode(content);
}
