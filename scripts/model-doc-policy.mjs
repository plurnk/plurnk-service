// {§teaching-corpus} {§lint-gate} — mechanical enforcement of MODEL_DOC_STYLE.md invariants
// across model-facing docs (`plurnk-*/docs/**/*.md`, `plurnk-*/skills/**/*.md`) and core tool projections.
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: node scripts/model-doc-policy.mjs   (a step of npm run root:lint)
Enforces MODEL_DOC_STYLE.md invariants across model-facing docs and core tool projections ({§teaching-corpus}, {§lint-gate}):
no orphaned docs, no undeclared PLURNK_* identifiers, no spec/issue provenance leaks, and no soft-advice words or "..." JSON placeholders.
Reads: MODEL_DOC_STYLE.md, workspace package.json/.env.defaults/docs/skills, PlurnkSkill.ts, Paths.ts, and CoreOperationTools.ts.
Writes: violations to stderr; exit 1 on any.
`);

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// Synthetic runtime-injected variables supplied to subprocesses (`Exec.ts`) and MCP definitions (`plurnk-mcp`).
export const RUNTIME_INJECTED_PLURNK_VARS = new Set([
    "PLURNK_ENV",
    "PLURNK_PROJECT_ROOT",
    "PLURNK_SESSION",
    "PLURNK_STATE_DIR",
    "PLURNK_WORKSPACE",
]);

const TOOL_PROJECTION_SOURCES = [
    "plurnk-core/src/teaching/CoreOperationTools.ts",
    "plurnk-core/src/teaching/QuestionTool.ts",
    "plurnk-core/src/teaching/StorageTool.ts",
];

const SPEC_TAG_PATTERN = /\{?§[a-z][a-z0-9-]*\}?/gu;
const ISSUE_CITATION_PATTERN = /\(#\d+\)/gu;
const SOFT_ADVICE_PATTERN = /\b(?:prefer|recommended|best practice|reach for|be careful to)\b/giu;
const JSON_PLACEHOLDER_VALUE_PATTERN = /"[^"\n]+"\s*:\s*"(?:\.\.\.|…|placeholder|todo|<[a-z][a-z0-9_-]*>)"/giu;
const TS_OBJECT_PLACEHOLDER_PATTERN = /(?:[A-Za-z_][A-Za-z0-9_]*|"[^"\n]+")\s*:\s*"(?:\.\.\.|…|placeholder|todo|<[a-z][a-z0-9_-]*>)"/giu;

const stripTsCommentsAndRecoveryTemplates = (source) =>
    source
        .replace(/\/\*[\s\S]*?\*\//gu, "")
        .split("\n")
        .filter((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith("//")) return false;
            if (trimmed.includes("const workingForm =") || trimmed.startsWith("recovery:")) return false;
            return true;
        })
        .map((line) => line.replace(/\s+\/\/.*$/u, ""))
        .join("\n");

export const parseDeclaredPlurnkEnv = (envDefaultsTexts) => {
    const exact = new Set();
    const dynamicPrefixes = new Set();
    for (const text of envDefaultsTexts) {
        for (const line of text.split(/\r?\n/u)) {
            const exactMatch = /^#?\s*(PLURNK_[A-Z0-9_]+)=/u.exec(line);
            if (exactMatch !== null) {
                exact.add(exactMatch[1]);
            }
            for (const dynMatch of line.matchAll(/\b(PLURNK_[A-Z0-9_]+_)<[A-Za-z0-9_-]+>/gu)) {
                dynamicPrefixes.add(dynMatch[1]);
            }
        }
    }
    return { exact, dynamicPrefixes: [...dynamicPrefixes] };
};

export const isAdmittedPlurnkVar = (token, tail, declared) => {
    if (RUNTIME_INJECTED_PLURNK_VARS.has(token)) return true;
    if (declared.exact.has(token)) return true;
    if (declared.dynamicPrefixes.some((prefix) => token.startsWith(prefix) && token.length > prefix.length)) {
        return true;
    }
    if (token.endsWith("_")) {
        const nextChar = tail[0] ?? "";
        if (nextChar === "*" || nextChar === "<") {
            return [...declared.exact, ...declared.dynamicPrefixes].some((candidate) => candidate.startsWith(token));
        }
        const braceMatch = /^\{([A-Z0-9_,]+)\}/u.exec(tail);
        if (braceMatch !== null) {
            const branches = braceMatch[1].split(",").filter((part) => part.length > 0);
            return branches.length > 0 && branches.every((part) => declared.exact.has(`${token}${part}`));
        }
    }
    return false;
};

export const inspectModelDocPolicy = ({
    modelDocs,
    projectedDocs,
    envDefaultsTexts,
    toolProjectionSources = [],
}) => {
    const violations = [];
    const onDiskNames = new Set(modelDocs.map(({ name }) => name));

    for (const name of [...onDiskNames].toSorted()) {
        if (!projectedDocs.has(name)) {
            violations.push(`${name}: orphaned model-facing doc with no runtime projection owner`);
        }
    }
    for (const projected of [...projectedDocs].toSorted()) {
        if (!onDiskNames.has(projected)) {
            violations.push(`${projected}: projected model-facing doc does not exist on disk`);
        }
    }

    const declared = parseDeclaredPlurnkEnv(envDefaultsTexts);

    for (const { name, content } of modelDocs) {
        for (const match of content.matchAll(SPEC_TAG_PATTERN)) {
            violations.push(`${name}: leaks specification tag '${match[0]}' into model-facing doc`);
        }
        for (const match of content.matchAll(ISSUE_CITATION_PATTERN)) {
            violations.push(`${name}: leaks issue provenance '${match[0]}' into model-facing doc`);
        }
        for (const match of content.matchAll(SOFT_ADVICE_PATTERN)) {
            violations.push(`${name}: uses banned soft-advice phrase '${match[0]}'`);
        }
        for (const match of content.matchAll(JSON_PLACEHOLDER_VALUE_PATTERN)) {
            violations.push(`${name}: uses banned placeholder JSON value '${match[0]}' instead of a universal example idiom`);
        }
        for (const match of content.matchAll(/\b(PLURNK_[A-Za-z0-9_]+)/gu)) {
            const token = match[1];
            const afterIdx = (match.index ?? 0) + token.length;
            const tail = content.slice(afterIdx, afterIdx + 80);
            if (!isAdmittedPlurnkVar(token, tail, declared)) {
                violations.push(`${name}: references undeclared or retired identifier '${token}'`);
            }
        }
    }

    for (const { name, content } of toolProjectionSources) {
        const cleaned = stripTsCommentsAndRecoveryTemplates(content);
        for (const match of cleaned.matchAll(SPEC_TAG_PATTERN)) {
            violations.push(`${name}: leaks specification tag '${match[0]}' into model-facing tool projection`);
        }
        for (const match of cleaned.matchAll(ISSUE_CITATION_PATTERN)) {
            violations.push(`${name}: leaks issue provenance '${match[0]}' into model-facing tool projection`);
        }
        for (const match of cleaned.matchAll(SOFT_ADVICE_PATTERN)) {
            violations.push(`${name}: uses banned soft-advice phrase '${match[0]}' in tool projection`);
        }
        for (const match of cleaned.matchAll(TS_OBJECT_PLACEHOLDER_PATTERN)) {
            violations.push(`${name}: uses banned placeholder value '${match[0]}' in tool projection`);
        }
    }

    return violations;
};

const listMarkdownUnder = async (root, dir) => {
    let entries;
    try {
        entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch {
        return [];
    }
    const out = [];
    for (const entry of entries) {
        const rel = join(dir, entry.name).replaceAll("\\", "/");
        if (entry.isDirectory()) {
            out.push(...await listMarkdownUnder(root, rel));
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
            out.push(rel);
        }
    }
    return out;
};

const listTypeScriptSourcesUnder = async (root, dir) => {
    let entries;
    try {
        entries = await readdir(join(root, dir), { withFileTypes: true });
    } catch {
        return [];
    }
    const out = [];
    for (const entry of entries) {
        const rel = join(dir, entry.name).replaceAll("\\", "/");
        if (entry.isDirectory()) {
            out.push(...await listTypeScriptSourcesUnder(root, rel));
        } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
            out.push(rel);
        }
    }
    return out;
};

export const collectRepositoryModelDocInputs = async (root = ROOT) => {
    const rootPkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const workspaces = rootPkg.workspaces ?? [];
    const workspaceByPackageName = new Map();
    const modelDocPaths = [];
    const envDefaultsTexts = [];

    for (const ws of workspaces) {
        const pkg = JSON.parse(await readFile(join(root, ws, "package.json"), "utf8"));
        if (typeof pkg.name === "string") {
            workspaceByPackageName.set(pkg.name, ws);
        }
        try {
            envDefaultsTexts.push(await readFile(join(root, ws, ".env.defaults"), "utf8"));
        } catch {
            // workspace has no .env.defaults
        }
        modelDocPaths.push(...await listMarkdownUnder(root, `${ws}/docs`));
        modelDocPaths.push(...await listMarkdownUnder(root, `${ws}/skills`));
    }

    const projectedDocs = new Set();

    // 1. Teaching corpus (`plurnk-meta/src/index.ts`) consumed via `PlurnkSkill.ts`.
    const metaIndex = await readFile(join(root, "plurnk-meta/src/index.ts"), "utf8");
    const plurnkSkill = await readFile(join(root, "plurnk-core/src/teaching/PlurnkSkill.ts"), "utf8");
    const corePaths = await readFile(join(root, "plurnk-core/src/Paths.ts"), "utf8");

    const metaCorpusEntries = new Map();
    for (const match of metaIndex.matchAll(/([A-Za-z0-9_]+)\s*:\s*(?:Object\.freeze\(\{\s*source:\s*)?"((?:docs|skills)\/[^"]+\.md)"/gu)) {
        metaCorpusEntries.set(match[1], `plurnk-meta/${match[2]}`);
    }
    for (const [key, docPath] of metaCorpusEntries) {
        if (
            plurnkSkill.includes(`TEACHING_CORPUS.${key}`)
            || plurnkSkill.includes(`TEACHING_CORPUS.skillChapters.${key}`)
            || plurnkSkill.includes(`TEACHING_CORPUS.docs.${key}.source`)
        ) {
            projectedDocs.add(docPath);
        }
    }

    // 2. `Paths.ts` + `PlurnkSkill.ts` direct & cross-package `docs/*.md` bindings.
    const pathsDocProps = new Map();
    for (const match of corePaths.matchAll(/static\s+([A-Za-z0-9_]+)\s*=\s*resolve\(Paths\.#PACKAGE_ROOT,\s*"(docs\/[^"]+\.md)"\)/gu)) {
        pathsDocProps.set(match[1], `plurnk-core/${match[2]}`);
    }
    for (const [prop, docPath] of pathsDocProps) {
        if (plurnkSkill.includes(`Paths.${prop}`)) {
            projectedDocs.add(docPath);
        }
    }
    for (const match of plurnkSkill.matchAll(/resolve\(Paths\.packageRoot,\s*"(docs\/[^"]+\.md)"\)/gu)) {
        projectedDocs.add(`plurnk-core/${match[1]}`);
    }
    const pkgVars = new Map();
    for (const match of plurnkSkill.matchAll(/const\s+([A-Za-z0-9_]+)\s*=\s*optionalPackageDir\("(@plurnk\/[^"/]+)\/package\.json"\)/gu)) {
        const ws = workspaceByPackageName.get(match[2]);
        if (ws !== undefined) pkgVars.set(match[1], ws);
    }
    for (const match of plurnkSkill.matchAll(/resolve\(([A-Za-z0-9_]+),\s*"(docs\/[^"]+\.md)"\)/gu)) {
        const ws = pkgVars.get(match[1]);
        if (ws !== undefined) projectedDocs.add(`${ws}/${match[2]}`);
    }
    for (const match of plurnkSkill.matchAll(/import\.meta\.resolve\("(@plurnk\/[^"/]+)\/package\.json"\)[^"\n]*"(docs\/[^"]+\.md)"/gu)) {
        const ws = workspaceByPackageName.get(match[1]);
        if (ws !== undefined) projectedDocs.add(`${ws}/${match[2]}`);
    }

    // 3. `FunctionalityAdapter` `docsDir` (`<ws>/docs/<family>.md`) and `plurnk-execs-common` runtimes (`docs/<runtime>.md`).
    for (const ws of workspaces) {
        const tsFiles = await listTypeScriptSourcesUnder(root, `${ws}/src`);
        const contents = await Promise.all(tsFiles.map((rel) => readFile(join(root, rel), "utf8")));
        const wsConstants = new Map();
        for (const text of contents) {
            for (const match of text.matchAll(/(?:export\s+)?const\s+([A-Z0-9_]*FAMILY)\s*=\s*"([a-z][a-z0-9]*)"/gu)) {
                wsConstants.set(match[1], match[2]);
            }
        }
        for (const text of contents) {
            if (/\bdocsDir\b/u.test(text)) {
                const literalFamily = /\bfamily\s*(?:=|:)\s*"([a-z][a-z0-9]*)"/u.exec(text)?.[1];
                const identRef = /\bfamily\s*(?:=|:)\s*([A-Z0-9_]*FAMILY)\b/u.exec(text)?.[1];
                const family = literalFamily ?? (identRef === undefined ? undefined : wsConstants.get(identRef));
                if (family !== undefined) {
                    projectedDocs.add(`${ws}/docs/${family}.md`);
                }
            }
        }
    }
    const execRuntimes = await readFile(join(root, "plurnk-execs-common/src/runtimes.ts"), "utf8");
    for (const match of execRuntimes.matchAll(/\bname:\s*"([a-z][a-z0-9]*)"/gu)) {
        projectedDocs.add(`plurnk-execs-common/docs/${match[1]}.md`);
    }

    const modelDocs = await Promise.all(modelDocPaths.toSorted().map(async (rel) => ({
        name: rel,
        content: await readFile(join(root, rel), "utf8"),
    })));

    const toolProjectionSources = await Promise.all(TOOL_PROJECTION_SOURCES.map(async (rel) => ({
        name: relative(root, join(root, rel)).replaceAll("\\", "/"),
        content: await readFile(join(root, rel), "utf8"),
    })));

    return { modelDocs, projectedDocs, envDefaultsTexts, toolProjectionSources };
};

if (import.meta.main) {
    const inputs = await collectRepositoryModelDocInputs(ROOT);
    const violations = inspectModelDocPolicy(inputs);
    if (violations.length > 0) {
        process.stderr.write(`Model doc policy violations:\n  ${violations.join("\n  ")}\n`);
        process.exit(1);
    }
    process.stdout.write(`model doc policy OK (${inputs.modelDocs.length} model docs verified)\n`);
}
