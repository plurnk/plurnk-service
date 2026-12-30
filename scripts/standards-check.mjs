// {§standards-watcher} — Hermetic standards ledger check (`--offline`, `npm run standards:check`),
// deterministic `STANDARDS.md` writer (`--write`, `npm run standards:write`), and live upstream
// GitHub standards drift detector (`npm run standards:drift`, #662).
// Watches upstream MCP ext-* repos, Final/Accepted MCP SEPs, ACP schema-v2.* releases & acp-tck,
// and Agent Skills independent of npm SDK release cadences.
import { execFile } from "node:child_process";
import { access, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs, promisify } from "node:util";
import { usage } from "./lib/usage.mjs";

usage(import.meta, `
usage: npm run standards:check   (node scripts/standards-check.mjs --offline)
       npm run standards:write   (node scripts/standards-check.mjs --write)
       npm run standards:drift   (node scripts/standards-check.mjs)
Verifies watchedStandards schema, freshness age budgets, specTag and testWitness proof, and STANDARDS.md parity (--offline); --write regenerates STANDARDS.md; without --offline, also queries GitHub for upstream SHA/tag drift, newly created ext-* repositories, and newly Final/Accepted MCP SEPs ({§standards-watcher}).
Reads: deps-waivers.json, STANDARDS.md, workspace SPEC.md files; without --offline, GitHub API via gh.
Writes: STANDARDS.md (only with --write).
`);

const run = promisify(execFile);
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const SHA_RE = /^[0-9a-f]{40}$/u;
const ISSUE_URL_RE = /^https:\/\/repo\.possumtech\.com\/plurnk\/[a-z0-9._-]+\/issues\/\d+$/u;
const SPEC_HEADING_RE = /^#{2,4}\s+§([a-z0-9-]+)\s+\S/gmu;
const DISPOSITIONS = new Set(["adopted", "implementing", "excluded"]);
const SEP_STATUSES = new Set(["final", "accepted", "in-review"]);
const UNREACHABLE_RE = /network timeout|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ERR_SOCKET_TIMEOUT|FETCH_ERROR|socket hang up|TLS|connect ECONNREFUSED|Could not resolve host|error connecting to api\.github\.com|HTTP 5\d\d|rate limit|not logged into any GitHub hosts/iu;

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === "string" && value.trim().length > 0;
const NUMERIC_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "variant" });
const SEMVER_TAIL_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

const parseSemverTail = (tag) => {
    const match = SEMVER_TAIL_RE.exec(tag);
    if (!match) return null;
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        pre: match[4] ? match[4].split(".") : null,
    };
};

const comparePreIdentifiers = (a, b) => {
    const aNum = /^\d+$/u.test(a);
    const bNum = /^\d+$/u.test(b);
    if (aNum && bNum) return Number(a) - Number(b);
    if (aNum !== bNum) return aNum ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
};

const compareSemverDesc = (svA, svB) => {
    if (svA.major !== svB.major) return svB.major - svA.major;
    if (svA.minor !== svB.minor) return svB.minor - svA.minor;
    if (svA.patch !== svB.patch) return svB.patch - svA.patch;
    if (svA.pre === null && svB.pre === null) return 0;
    if (svA.pre === null) return -1;
    if (svB.pre === null) return 1;
    const len = Math.min(svA.pre.length, svB.pre.length);
    for (let i = 0; i < len; i += 1) {
        const cmp = comparePreIdentifiers(svB.pre[i], svA.pre[i]);
        if (cmp !== 0) return cmp;
    }
    return svB.pre.length - svA.pre.length;
};

export const selectLatestMatchingTag = (tagNames, tagPrefix) => {
    const matching = tagNames.filter((t) => typeof t === "string" && t.startsWith(tagPrefix));
    if (matching.length === 0) return "";
    return matching.toSorted((a, b) => {
        const svA = parseSemverTail(a);
        const svB = parseSemverTail(b);
        if (svA !== null && svB !== null) {
            const cmp = compareSemverDesc(svA, svB);
            if (cmp !== 0) return cmp;
        }
        return NUMERIC_COLLATOR.compare(b, a);
    })[0];
};

export const collectDeclaredSpecTags = async (rootDir) => {
    const tags = new Set();
    const walk = async (dir) => {
        let entries;
        try {
            entries = await readdir(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist" || entry.name === ".tmp") {
                continue;
            }
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                await walk(full);
            } else if (entry.isFile() && entry.name === "SPEC.md") {
                const text = await readFile(full, "utf8");
                for (const match of text.matchAll(SPEC_HEADING_RE)) {
                    tags.add(match[1]);
                }
            }
        }
    };
    await walk(rootDir);
    return tags;
};

const validateFreshness = (label, entry, nowMs, violations) => {
    const verifiedAt = entry?.verifiedAt;
    const budgetDays = entry?.budgetDays;
    if (!DATE_RE.test(String(verifiedAt)) || Number.isNaN(Date.parse(`${String(verifiedAt)}T00:00:00Z`))) {
        violations.push(`${label}: verifiedAt '${String(verifiedAt)}' must be YYYY-MM-DD`);
    } else if (Number.isSafeInteger(budgetDays) && budgetDays > 0 && budgetDays <= 30) {
        const elapsedDays = Math.floor((nowMs - Date.parse(`${String(verifiedAt)}T00:00:00Z`)) / DAY_MS);
        if (elapsedDays > budgetDays) {
            violations.push(
                `${label}: verifiedAt ${verifiedAt} is ${elapsedDays}d old (budget: ${budgetDays}d) — `
                + "run 'npm run standards:drift' and update pinned/verifiedAt in deps-waivers.json",
            );
        }
    }
    if (!Number.isSafeInteger(budgetDays) || budgetDays <= 0 || budgetDays > 30) {
        violations.push(`${label}: budgetDays must be an integer in 1..30`);
    }
};

const validateDisposition = async (label, entry, declaredSpecTags, fileExists, violations) => {
    const disposition = entry?.disposition;
    if (!DISPOSITIONS.has(disposition)) {
        violations.push(`${label}: disposition '${String(disposition)}' must be 'adopted', 'implementing', or 'excluded'`);
        return;
    }
    if (Array.isArray(entry.specTags)) {
        for (const tag of entry.specTags) {
            if (!isNonEmptyString(tag)) {
                violations.push(`${label}: specTags entries must be non-empty strings`);
            } else if (declaredSpecTags !== null && !declaredSpecTags.has(tag)) {
                violations.push(`${label}: specTag '${tag}' does not resolve to any declared §${tag} heading in SPEC.md`);
            }
        }
    } else if (entry.specTags !== undefined) {
        violations.push(`${label}: specTags must be an array of tag names when present`);
    }

    if (disposition === "adopted") {
        if (!Array.isArray(entry.specTags) || entry.specTags.length === 0) {
            violations.push(`${label}: adopted standard must list at least one specTag witness`);
        }
        if (!isNonEmptyString(entry.testWitness)) {
            violations.push(`${label}: adopted standard must declare a non-empty testWitness file path`);
        } else if (fileExists !== null && !(await fileExists(entry.testWitness))) {
            violations.push(`${label}: testWitness '${entry.testWitness}' does not exist`);
        }
    } else if (disposition === "implementing") {
        if (!ISSUE_URL_RE.test(String(entry.issue ?? ""))) {
            violations.push(`${label}: implementing standard requires a canonical Forge issue URL (https://repo.possumtech.com/plurnk/<repo>/issues/<N>)`);
        }
    } else if (disposition === "excluded") {
        if (!isNonEmptyString(entry.rationale)) {
            violations.push(`${label}: excluded standard requires a non-empty rationale`);
        }
        if (!isNonEmptyString(entry.reevaluateOn)) {
            violations.push(`${label}: excluded standard requires a non-empty reevaluateOn trigger`);
        }
    }
};

export const evaluateStandardsLocal = async ({
    policy,
    declaredSpecTags = null,
    fileExists = null,
    nowMs = Date.now(),
}) => {
    const violations = [];
    if (!isRecord(policy)) {
        return ["deps-waivers.json: root value must be a JSON object"];
    }
    const ws = policy.watchedStandards;
    if (!isRecord(ws)) {
        return ["deps-waivers.json: watchedStandards must be an object"];
    }
    if (!Array.isArray(ws.orgs) || ws.orgs.length === 0) {
        violations.push("deps-waivers.json: watchedStandards.orgs must be a non-empty array");
    } else {
        for (const [idx, org] of ws.orgs.entries()) {
            if (!isRecord(org) || !isNonEmptyString(org.org) || !isNonEmptyString(org.repoPrefix) || !isNonEmptyString(org.why)) {
                violations.push(`watchedStandards.orgs[${idx}]: requires non-empty { org, repoPrefix, why }`);
            }
        }
    }

    if (!isRecord(ws.sepTracker)) {
        violations.push("deps-waivers.json: watchedStandards.sepTracker must be an object");
    } else {
        const { repo, labels, minNumber, why } = ws.sepTracker;
        if (!isNonEmptyString(repo) || !repo.includes("/")) {
            violations.push("watchedStandards.sepTracker.repo must be '<owner>/<repo>'");
        }
        if (!Array.isArray(labels) || labels.length === 0 || labels.some((l) => !isNonEmptyString(l))) {
            violations.push("watchedStandards.sepTracker.labels must be a non-empty array of label names");
        }
        if (!Number.isSafeInteger(minNumber) || minNumber < 1) {
            violations.push("watchedStandards.sepTracker.minNumber must be a positive integer");
        }
        if (!isNonEmptyString(why)) {
            violations.push("watchedStandards.sepTracker.why must be a non-empty string");
        }
    }

    if (!Array.isArray(ws.repos) || ws.repos.length === 0) {
        violations.push("deps-waivers.json: watchedStandards.repos must be a non-empty array");
    } else {
        const seenIds = new Set();
        for (const entry of ws.repos) {
            const label = `watchedStandards.repos[${String(entry?.id ?? "?")}]`;
            if (!isRecord(entry) || !isNonEmptyString(entry.id) || !isNonEmptyString(entry.family) || !isNonEmptyString(entry.name)) {
                violations.push(`${label}: requires non-empty { id, family, name }`);
                continue;
            }
            if (seenIds.has(entry.id)) {
                violations.push(`${label}: duplicate standard id '${entry.id}'`);
            }
            seenIds.add(entry.id);
            if (!isNonEmptyString(entry.repo) || !entry.repo.includes("/")) {
                violations.push(`${label}: repo must be '<owner>/<repo>'`);
            }
            if (entry.track === "branch") {
                if (!isNonEmptyString(entry.ref)) {
                    violations.push(`${label}: branch-tracked standard requires non-empty ref`);
                }
                if (!SHA_RE.test(String(entry.pinned ?? ""))) {
                    violations.push(`${label}: branch-tracked standard requires a 40-hex commit SHA in pinned`);
                }
            } else if (entry.track === "tagPrefix") {
                if (!isNonEmptyString(entry.tagPrefix)) {
                    violations.push(`${label}: tagPrefix-tracked standard requires non-empty tagPrefix`);
                }
                if (!isNonEmptyString(entry.pinned) || !String(entry.pinned).startsWith(String(entry.tagPrefix ?? ""))) {
                    violations.push(`${label}: pinned tag '${String(entry.pinned)}' must start with '${String(entry.tagPrefix)}'`);
                }
            } else {
                violations.push(`${label}: track '${String(entry.track)}' must be 'branch' or 'tagPrefix'`);
            }
            validateFreshness(label, entry, nowMs, violations);
            await validateDisposition(label, entry, declaredSpecTags, fileExists, violations);
        }
    }

    if (!Array.isArray(ws.seps) || ws.seps.length === 0) {
        violations.push("deps-waivers.json: watchedStandards.seps must be a non-empty array");
    } else {
        const seenNumbers = new Set();
        for (const entry of ws.seps) {
            const label = `watchedStandards.seps[SEP-${String(entry?.number ?? "?")}]`;
            if (!isRecord(entry) || !Number.isSafeInteger(entry.number) || entry.number < 1 || !isNonEmptyString(entry.title)) {
                violations.push(`${label}: requires positive integer number and non-empty title`);
                continue;
            }
            if (seenNumbers.has(entry.number)) {
                violations.push(`${label}: duplicate SEP number ${entry.number}`);
            }
            seenNumbers.add(entry.number);
            if (!SEP_STATUSES.has(entry.status)) {
                violations.push(`${label}: status '${String(entry.status)}' must be 'final', 'accepted', or 'in-review'`);
            }
            validateFreshness(label, entry, nowMs, violations);
            await validateDisposition(label, entry, declaredSpecTags, fileExists, violations);
        }
    }

    return violations;
};

export const evaluateStandardsDrift = ({
    watchedStandards,
    upstreamOrgRepos = {},
    upstreamPins = {},
    upstreamSeps = [],
}) => {
    const violations = [];
    const trackedRepos = new Set((watchedStandards.repos ?? []).map((entry) => entry.repo));

    for (const orgWatch of watchedStandards.orgs ?? []) {
        const discovered = upstreamOrgRepos[`${orgWatch.org}/${orgWatch.repoPrefix}`] ?? [];
        for (const fullName of discovered) {
            if (!trackedRepos.has(fullName)) {
                violations.push(
                    `unclassified upstream repo '${fullName}' matches ${orgWatch.org}/${orgWatch.repoPrefix}* — `
                    + "add an explicit disposition to deps-waivers.json watchedStandards.repos",
                );
            }
        }
    }

    for (const entry of watchedStandards.repos ?? []) {
        if (!Object.hasOwn(upstreamPins, entry.id) || upstreamPins[entry.id] === undefined) continue;
        const live = upstreamPins[entry.id];
        const target = entry.track === "tagPrefix" ? `${entry.tagPrefix}*` : `${entry.ref}${entry.path ? ` (${entry.path})` : ""}`;
        if (!isNonEmptyString(live)) {
            violations.push(
                `${entry.id} (${entry.repo} ${target}): upstream returned no matching ${entry.track === "tagPrefix" ? "release or Git tag" : "commit"} for pinned ${entry.pinned.slice(0, 24)}`,
            );
        } else if (live !== entry.pinned) {
            violations.push(
                `${entry.id} (${entry.repo} ${target}): pinned ${entry.pinned.slice(0, 24)} trails upstream ${live.slice(0, 24)} — `
                + "diff upstream changes, update adoption/issue, and refresh pinned + verifiedAt",
            );
        }
    }

    const trackedSeps = new Map((watchedStandards.seps ?? []).map((entry) => [entry.number, entry]));
    const minNumber = watchedStandards.sepTracker?.minNumber ?? 1;
    for (const sep of upstreamSeps) {
        const tracked = trackedSeps.get(sep.number);
        if (!tracked) {
            if (sep.number < minNumber) continue;
            violations.push(
                `unclassified upstream ${sep.status} SEP-${sep.number} (${sep.title}) — `
                + "add an explicit disposition to deps-waivers.json watchedStandards.seps",
            );
        } else if (tracked.status !== sep.status) {
            violations.push(
                `SEP-${sep.number} (${sep.title}): tracked status '${tracked.status}' differs from upstream '${sep.status}' — `
                + "review SEP diff and update status + verifiedAt in deps-waivers.json watchedStandards.seps",
            );
        }
    }

    return violations;
};

const mdEscape = (text) => String(text ?? "").replaceAll("|", "\\|").replaceAll("\n", " ").trim();

const formatWitness = (entry) => {
    const parts = [];
    if (Array.isArray(entry.specTags) && entry.specTags.length > 0) {
        parts.push(entry.specTags.map((tag) => `{§${tag}}`).join(", "));
    }
    if (isNonEmptyString(entry.testWitness)) {
        parts.push(`\`${entry.testWitness}\``);
    }
    if (isNonEmptyString(entry.issue)) {
        const match = /\/issues\/(\d+)$/u.exec(entry.issue);
        const label = match ? `#${match[1]}` : entry.issue;
        parts.push(`[${label}](${entry.issue})`);
    }
    if (entry.disposition === "excluded" && isNonEmptyString(entry.rationale)) {
        parts.push(`${mdEscape(entry.rationale)} (Re-evaluate: ${mdEscape(entry.reevaluateOn)})`);
    }
    return parts.join(" · ") || "—";
};

export const renderStandardsMarkdown = (policy) => {
    const watched = policy.watched ?? [];
    const ws = policy.watchedStandards ?? { repos: [], seps: [] };
    const lines = [
        "# Upstream Standards Matrix",
        "",
        "Generated deterministically from `deps-waivers.json` (`npm run standards:write`; verified offline by `npm run standards:check` and online by `npm run standards:drift`, {§standards-watcher}).",
        "",
        "## Protocol SDKs",
        "",
        "| Package | Workspaces | Pin | Verified | Budget |",
        "| --- | --- | --- | --- | --- |",
    ];
    for (const entry of watched) {
        lines.push(
            `| \`${mdEscape(entry.name)}\` | ${entry.workspaces.map((w) => `\`${mdEscape(w)}\``).join(", ")} | \`${mdEscape(entry.resolved)}\` (${mdEscape(entry.requirement)}) | ${mdEscape(entry.verifiedAt)} | ${entry.budgetDays}d |`,
        );
    }
    lines.push(
        "",
        "## Watched Specifications & Extensions",
        "",
        "| Family | Standard | Upstream Pin | Disposition | Witness / Issue / Rationale | Verified |",
        "| --- | --- | --- | --- | --- | --- |",
    );
    for (const entry of ws.repos ?? []) {
        const pin = entry.track === "branch" ? `\`${entry.pinned.slice(0, 10)}\`` : `\`${mdEscape(entry.pinned)}\``;
        const link = `[${mdEscape(entry.name)}](https://github.com/${entry.repo})`;
        lines.push(
            `| ${mdEscape(entry.family)} | ${link} | ${pin} | \`${mdEscape(entry.disposition)}\` | ${formatWitness(entry)} | ${mdEscape(entry.verifiedAt)} |`,
        );
    }
    lines.push(
        "",
        "## Tracked MCP SEPs",
        "",
        "| SEP | Title | Upstream | Disposition | Witness / Issue / Rationale | Verified |",
        "| --- | --- | --- | --- | --- | --- |",
    );
    const sepRepo = ws.sepTracker?.repo ?? "modelcontextprotocol/modelcontextprotocol";
    for (const entry of [...(ws.seps ?? [])].toSorted((a, b) => b.number - a.number)) {
        const sepLink = `[SEP-${entry.number}](https://github.com/${sepRepo}/issues/${entry.number})`;
        lines.push(
            `| ${sepLink} | ${mdEscape(entry.title)} | \`${mdEscape(entry.status)}\` | \`${mdEscape(entry.disposition)}\` | ${formatWitness(entry)} | ${mdEscape(entry.verifiedAt)} |`,
        );
    }
    lines.push("");
    return lines.join("\n");
};

const ghApiJson = async (endpoint) => {
    const { stdout } = await run("gh", ["api", endpoint], { maxBuffer: 32 * 1024 * 1024 });
    return JSON.parse(stdout);
};

export const queryUpstreamStandards = async (watchedStandards, ghApi = ghApiJson) => {
    const upstreamOrgRepos = {};
    for (const orgWatch of watchedStandards.orgs ?? []) {
        const repos = await ghApi(`orgs/${orgWatch.org}/repos?per_page=100`);
        upstreamOrgRepos[`${orgWatch.org}/${orgWatch.repoPrefix}`] = repos
            .filter((r) => !r.archived && typeof r.name === "string" && r.name.startsWith(orgWatch.repoPrefix))
            .map((r) => r.full_name)
            .toSorted();
    }

    const upstreamPins = {};
    for (const entry of watchedStandards.repos ?? []) {
        if (entry.track === "branch") {
            if (isNonEmptyString(entry.path)) {
                const commits = await ghApi(`repos/${entry.repo}/commits?sha=${encodeURIComponent(entry.ref)}&path=${encodeURIComponent(entry.path)}&per_page=1`);
                upstreamPins[entry.id] = commits[0]?.sha ?? "";
            } else {
                const commit = await ghApi(`repos/${entry.repo}/commits/${encodeURIComponent(entry.ref)}`);
                upstreamPins[entry.id] = commit?.sha ?? "";
            }
        } else if (entry.track === "tagPrefix") {
            const releases = await ghApi(`repos/${entry.repo}/releases?per_page=50`);
            const match = Array.isArray(releases)
                ? releases.find((r) => typeof r?.tag_name === "string" && r.tag_name.startsWith(entry.tagPrefix))
                : undefined;
            if (isNonEmptyString(match?.tag_name)) {
                upstreamPins[entry.id] = match.tag_name;
            } else {
                const encodedPrefix = entry.tagPrefix.split("/").map(encodeURIComponent).join("/");
                const refs = await ghApi(`repos/${entry.repo}/git/matching-refs/tags/${encodedPrefix}`);
                const tagNames = Array.isArray(refs)
                    ? refs
                        .map((r) => (typeof r?.ref === "string" && r.ref.startsWith("refs/tags/") ? r.ref.slice("refs/tags/".length) : ""))
                        .filter((t) => t.length > 0)
                    : [];
                upstreamPins[entry.id] = selectLatestMatchingTag(tagNames, entry.tagPrefix);
            }
        }
    }

    const trackedSepNumbers = new Set((watchedStandards.seps ?? []).map((entry) => entry.number));
    const sepByNumber = new Map();
    const tracker = watchedStandards.sepTracker;
    if (isRecord(tracker)) {
        for (const label of tracker.labels ?? []) {
            const issues = await ghApi(`repos/${tracker.repo}/issues?labels=SEP,${encodeURIComponent(label)}&state=all&per_page=100`);
            for (const issue of issues) {
                if (typeof issue.number !== "number" || (issue.number < tracker.minNumber && !trackedSepNumbers.has(issue.number))) continue;
                const existing = sepByNumber.get(issue.number);
                if (!existing || label === "final") {
                    sepByNumber.set(issue.number, {
                        number: issue.number,
                        title: String(issue.title ?? ""),
                        status: label,
                    });
                }
            }
        }
    }

    return {
        upstreamOrgRepos,
        upstreamPins,
        upstreamSeps: [...sepByNumber.values()].toSorted((a, b) => a.number - b.number),
    };
};

if (import.meta.main) {
    const { values } = parseArgs({
        options: {
            offline: { type: "boolean", default: false },
            write: { type: "boolean", default: false },
        },
        strict: true,
    });
    const rootDir = process.cwd();
    const policy = JSON.parse(await readFile(path.join(rootDir, "deps-waivers.json"), "utf8"));
    const declaredSpecTags = await collectDeclaredSpecTags(rootDir);
    const fileExists = async (relPath) => {
        try {
            await access(path.join(rootDir, relPath));
            return true;
        } catch {
            return false;
        }
    };

    const localViolations = await evaluateStandardsLocal({
        policy,
        declaredSpecTags,
        fileExists,
        nowMs: Date.now(),
    });
    if (localViolations.length > 0) {
        console.error(`standards-check FAILED — ${localViolations.length} local standards policy violation(s):`);
        for (const v of localViolations) console.error(`  ${v}`);
        process.exit(1);
    }

    const expectedMarkdown = renderStandardsMarkdown(policy);
    const standardsPath = path.join(rootDir, "STANDARDS.md");
    if (values.write) {
        await writeFile(standardsPath, expectedMarkdown, "utf8");
        console.log(`standards-check: wrote STANDARDS.md (${policy.watchedStandards.repos.length} specs/extensions, ${policy.watchedStandards.seps.length} SEPs)`);
        process.exit(0);
    }

    let currentMarkdown = null;
    try {
        currentMarkdown = await readFile(standardsPath, "utf8");
    } catch (error) {
        if (error?.code !== "ENOENT") throw error;
    }
    if (currentMarkdown !== expectedMarkdown) {
        console.error("standards-check FAILED — STANDARDS.md is missing or out of sync with deps-waivers.json; run 'npm run standards:write'.");
        process.exit(1);
    }

    if (values.offline) {
        console.log(`standards-check OK (offline) — ${policy.watchedStandards.repos.length} specs/extensions, ${policy.watchedStandards.seps.length} SEPs, STANDARDS.md aligned`);
        process.exit(0);
    }

    let live;
    try {
        live = await queryUpstreamStandards(policy.watchedStandards);
    } catch (cause) {
        const text = `${cause?.stdout ?? ""}\n${cause?.stderr ?? ""}\n${cause?.message ?? ""}`;
        if (!UNREACHABLE_RE.test(text)) throw cause;
        console.warn(`standards-check: GitHub API UNREACHABLE — continuing offline (#662).\n${text.trim().slice(0, 300)}`);
        process.exit(0);
    }

    const driftViolations = evaluateStandardsDrift({
        watchedStandards: policy.watchedStandards,
        ...live,
    });
    if (driftViolations.length > 0) {
        console.error(`standards-check FAILED — ${driftViolations.length} upstream standards drift violation(s):`);
        for (const v of driftViolations) console.error(`  ${v}`);
        process.exit(1);
    }

    console.log(`standards-check OK — ${policy.watchedStandards.repos.length} specs/extensions, ${policy.watchedStandards.seps.length} SEPs verified against live upstream`);
}
