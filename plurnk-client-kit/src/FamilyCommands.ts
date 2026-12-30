import {
    Problems,
    SKILL_NAME,
    isRecord,
    isSessionVisibility,
    normalizeFunctionalitySelectors,
    normalizeSessionCapabilityScope,
    type ApplicationServiceUpdateResult,
    type ProblemDetails,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import {
    formatDiscoverPageFooter,
    formatListPageFooter,
    parseFamilyDiscoverArgs,
    parseFamilyListArgs,
} from "./CollectionCommand.ts";
import {
    formatScheduleRows,
    formatScheduleRunResult,
    formatScheduleStatusResult,
    parseScheduleFamilyArgs,
} from "./ScheduleCommand.ts";

class FamilyCommandUsageError extends Error {
    readonly problem: ProblemDetails;

    constructor(detail: string, recovery?: string) {
        super(detail);
        this.name = "FamilyCommandUsageError";
        this.problem = Problems.create(
            "client",
            "usage",
            400,
            detail,
            recovery !== undefined ? { recovery, retryable: false } : { retryable: false },
        );
    }
}

const SHELL_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const MCP_ENV_REF_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/u;
const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

const parseAddPostureFlag = (raw: string): "active" | "opt-in" => {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "active" || normalized === "opt-in") {
        return normalized;
    }
    throw new FamilyCommandUsageError(`Invalid --posture '${raw}'; expected 'active' or 'opt-in'.`);
};

const mergeAddPostureFlag = (
    current: "active" | "opt-in" | undefined,
    next: "active" | "opt-in",
): "active" | "opt-in" => {
    if (current !== undefined && current !== next) {
        throw new FamilyCommandUsageError("Cannot combine --opt-in and --active (conflicting posture flags).");
    }
    return next;
};

const parseDisablePostureFlag = (raw: string): "disabled" | "opt-in" => {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "disabled" || normalized === "opt-in") {
        return normalized;
    }
    throw new FamilyCommandUsageError(`Invalid --posture '${raw}' on disable; expected 'disabled' or 'opt-in'.`);
};

const mergeDisablePostureFlag = (
    current: "disabled" | "opt-in" | undefined,
    next: "disabled" | "opt-in",
): "disabled" | "opt-in" => {
    if (current !== undefined && current !== next) {
        throw new FamilyCommandUsageError("Cannot combine --opt-in and --posture disabled.");
    }
    return next;
};

export const parsePersonaFunctionalityTokens = (
    flag: "--skills" | "--mcp",
    raw: string,
    sub: string,
): readonly string[] | "none" => {
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") {
            throw new FamilyCommandUsageError(`${flag} none is only valid on \`personas replace\`.`);
        }
        return "none";
    }
    if (trimmed.length === 0 || trimmed === "[]") {
        return [];
    }
    let rawTokens: string[];
    if (trimmed.startsWith("[")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new FamilyCommandUsageError(`Invalid ${flag} JSON array: ${msg}`);
        }
        if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string")) {
            throw new FamilyCommandUsageError(`${flag} JSON value must be an array of selector strings.`);
        }
        rawTokens = parsed.map((s) => s.trim()).filter((s) => s.length > 0);
    } else {
        rawTokens = trimmed
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
    }
    const family = flag === "--skills" ? "skills" : "mcp";
    const normalized = normalizeFunctionalitySelectors(family, rawTokens);
    if (!normalized.ok) {
        if (normalized.reason === "builtin-plurnk") {
            throw new FamilyCommandUsageError(
                family === "skills"
                    ? `${flag} cannot disable built-in skill 'plurnk' ('!plurnk').`
                    : `${flag} cannot target built-in server 'plurnk' ('${normalized.token}').`,
            );
        }
        throw new FamilyCommandUsageError(`Invalid ${flag} selector '${normalized.token}'.`);
    }
    return normalized.selectors;
};

export const parsePersonaScopesInput = (raw: string, sub: string): readonly string[] | "none" => {
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") {
            throw new FamilyCommandUsageError("--scopes none is only valid on `personas replace`.");
        }
        return "none";
    }
    if (trimmed.length === 0 || trimmed === "[]") {
        return [];
    }
    let rawTokens: string[];
    if (trimmed.startsWith("[")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new FamilyCommandUsageError(`Invalid --scopes JSON array: ${msg}`);
        }
        if (!Array.isArray(parsed) || !parsed.every((item): item is string => typeof item === "string")) {
            throw new FamilyCommandUsageError("--scopes JSON value must be an array of capability token strings.");
        }
        rawTokens = parsed.map((s) => s.trim()).filter((s) => s.length > 0);
    } else {
        rawTokens = trimmed
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
    }
    if (rawTokens.length === 0) {
        return [];
    }
    const normalized = normalizeSessionCapabilityScope(rawTokens);
    if (!normalized.ok) {
        throw new FamilyCommandUsageError(
            `Invalid --scopes capability token(s): ${normalized.malformedScopes.join(", ")}.`,
        );
    }
    return normalized.scope === null ? ["acp"] : [...normalized.scope];
};

export const parsePersonaOutputSchemaFlag = (
    raw: string,
    sub: string,
): Record<string, unknown> | "none" => {
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") {
            throw new FamilyCommandUsageError("--output-schema none is only valid on `personas replace`.");
        }
        return "none";
    }
    if (trimmed.startsWith("@")) {
        throw new FamilyCommandUsageError(
            `--output-schema '${trimmed}' uses a local file reference; pass an inline JSON Schema object on this surface.`,
        );
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FamilyCommandUsageError(`Invalid --output-schema JSON: ${msg}`);
    }
    if (!isRecord(parsed)) {
        throw new FamilyCommandUsageError("--output-schema must be a JSON Schema object.");
    }
    return parsed;
};

// oxlint-disable-next-line no-control-regex -- explicitly guards against ASCII control characters in single-line titles
const PERSONA_TITLE_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

export const parsePersonaTitleFlag = (raw: string, sub: string): string | undefined => {
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") {
            throw new FamilyCommandUsageError("--title none is only valid on `personas replace`.");
        }
        return undefined;
    }
    if (
        trimmed.length === 0 ||
        !trimmed.isWellFormed() ||
        PERSONA_TITLE_CONTROL_CHAR_RE.test(trimmed) ||
        Array.from(trimmed).length > 128
    ) {
        throw new FamilyCommandUsageError(
            "--title must be a non-empty single-line string (1..128 characters).",
        );
    }
    return trimmed;
};

export const parsePersonaMetadataFlag = (
    raw: string,
    sub: string,
): Record<string, unknown> | "none" => {
    const trimmed = raw.trim();
    if (trimmed === "none") {
        if (sub !== "replace") {
            throw new FamilyCommandUsageError("--metadata none is only valid on `personas replace`.");
        }
        return "none";
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new FamilyCommandUsageError(`Invalid --metadata JSON: ${msg}`);
    }
    if (!isRecord(parsed)) {
        throw new FamilyCommandUsageError("--metadata must be a JSON object.");
    }
    return parsed;
};

const parseHeaderPair = (raw: string): readonly [string, string] => {
    let sepIdx = -1;
    let sepChar = "";
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (ch === ":" || ch === "=") {
            sepIdx = i;
            sepChar = ch;
            break;
        }
    }
    if (sepIdx <= 0) {
        throw new FamilyCommandUsageError(
            `Invalid --header '${raw}'; expected 'Header-Name: value' or 'Header-Name=value'.`,
        );
    }
    const name = raw.slice(0, sepIdx).trim();
    const rawVal = raw.slice(sepIdx + 1);
    const value = sepChar === ":" ? rawVal.replace(/^[ \t]+/u, "") : rawVal;
    if (!HTTP_HEADER_NAME_RE.test(name)) {
        throw new FamilyCommandUsageError(`'${name}' is not a valid HTTP header name.`);
    }
    return [name, value];
};

const parseSecretPair = (raw: string): readonly [string, string] => {
    const eq = raw.indexOf("=");
    if (eq <= 0) {
        throw new FamilyCommandUsageError(`Invalid --secret '${raw}'; expected 'KEY=VALUE'.`);
    }
    const key = raw.slice(0, eq).trim();
    const value = raw.slice(eq + 1);
    if (!SHELL_VAR_NAME_RE.test(key)) {
        throw new FamilyCommandUsageError(`'${key}' is not a valid secret variable name.`);
    }
    if (key.toUpperCase().startsWith("PLURNK_")) {
        throw new FamilyCommandUsageError(`Secret variable '${key}' cannot use the reserved PLURNK_* prefix.`);
    }
    if (value.length === 0) {
        throw new FamilyCommandUsageError(`Secret '${key}' requires a non-empty value.`);
    }
    return [key, value];
};

const parseMcpSkillsSelection = (
    skillTokens: readonly string[],
    rawSkillsSpec: string | undefined,
    noSkills: boolean,
): readonly string[] | Readonly<Record<string, { readonly sha256?: string }>> | undefined => {
    if (noSkills) {
        if (skillTokens.length > 0 || rawSkillsSpec !== undefined) {
            throw new FamilyCommandUsageError("Cannot combine --no-skills with --skill or --skills.");
        }
        return [];
    }
    if (rawSkillsSpec !== undefined) {
        const trimmed = rawSkillsSpec.trim();
        if (trimmed === "" || trimmed === "[]") return [];
        if (trimmed === "{}") return {};
        if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
            let parsed: unknown;
            try {
                parsed = JSON.parse(trimmed);
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                throw new FamilyCommandUsageError(`Invalid --skills JSON: ${msg}`);
            }
            if (Array.isArray(parsed)) {
                const names: string[] = [];
                for (const item of parsed) {
                    if (typeof item !== "string" || !SKILL_NAME.test(item)) {
                        throw new FamilyCommandUsageError(`Invalid skill name '${String(item)}' in --skills.`);
                    }
                    if (!names.includes(item)) names.push(item);
                }
                return names;
            }
            if (isRecord(parsed)) {
                const map: Record<string, { readonly sha256?: string }> = {};
                for (const [name, val] of Object.entries(parsed)) {
                    if (!SKILL_NAME.test(name) || !isRecord(val)) {
                        throw new FamilyCommandUsageError(`Invalid --skills map entry '${name}'.`);
                    }
                    if (val.sha256 !== undefined) {
                        if (typeof val.sha256 !== "string" || !SHA256_HEX_RE.test(val.sha256)) {
                            throw new FamilyCommandUsageError(
                                `Invalid sha256 digest for skill '${name}'; expected 64 lowercase hex characters.`,
                            );
                        }
                        map[name] = { sha256: val.sha256 };
                    } else {
                        map[name] = {};
                    }
                }
                return map;
            }
            throw new FamilyCommandUsageError("--skills JSON must be an array of skill names or an object map.");
        }
        const split = trimmed.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
        return parseMcpSkillsSelection([...skillTokens, ...split], undefined, false);
    }
    if (skillTokens.length === 0) return undefined;
    let hasDigest = false;
    const entries: Array<readonly [string, string | undefined]> = [];
    const seen = new Set<string>();
    for (const raw of skillTokens) {
        const trimmed = raw.trim();
        const atIdx = trimmed.indexOf("@");
        const name = atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed;
        const digest = atIdx >= 0 ? trimmed.slice(atIdx + 1) : undefined;
        if (!SKILL_NAME.test(name)) {
            throw new FamilyCommandUsageError(`Invalid --skill name '${name}'.`);
        }
        if (digest !== undefined) {
            if (!SHA256_HEX_RE.test(digest)) {
                throw new FamilyCommandUsageError(
                    `Invalid sha256 digest '${digest}' for skill '${name}'; expected 64 lowercase hex characters.`,
                );
            }
            hasDigest = true;
        }
        if (seen.has(name)) {
            throw new FamilyCommandUsageError(`Duplicate --skill '${name}'.`);
        }
        seen.add(name);
        entries.push([name, digest]);
    }
    if (!hasDigest) {
        return entries.map(([name]) => name);
    }
    const map: Record<string, { readonly sha256?: string }> = {};
    for (const [name, digest] of entries) {
        map[name] = digest !== undefined ? { sha256: digest } : {};
    }
    return map;
};

/** {§startup-admission} Formats an operator-triggered model catalog refresh result. */
export const formatServiceUpdateReport = (result: ApplicationServiceUpdateResult | Record<string, unknown>): string => {
    const cat = isRecord(result.catalog) ? result.catalog : {};
    const svc = isRecord(result.service) ? result.service : {};
    const addedModels = typeof cat.addedModels === "number" ? cat.addedModels : 0;
    const added = addedModels > 0 ? `, +${addedModels} new` : "";
    const status = typeof cat.status === "string" ? cat.status : "updated";
    const models = typeof cat.models === "number" ? cat.models : 0;
    const providers = typeof cat.providers === "number" ? cat.providers : 0;
    const catLine = `catalog: ${status} (${models} models across ${providers} providers${added})`;
    const suffix = svc.artifact === "source" ? " (source checkout)" : "";
    const pkg = typeof svc.package === "string" ? svc.package : "@plurnk/plurnk-service";
    const ver = typeof svc.version === "string" ? svc.version : "";
    const upgradeCmd = typeof svc.upgradeCommand === "string"
        ? svc.upgradeCommand
        : "npm install -g --ignore-scripts @plurnk/plurnk-service@latest @plurnk/plurnk@latest";
    const verLine = `version: ${pkg}@${ver}${suffix} — to update packages, stop the daemon and run: ${upgradeCmd}`;
    return `${catLine}\n${verLine}`;
};

export interface ParsedFamilyCommand {
    readonly scopePrefix: "service" | "workspace" | "session";
    readonly sub: string;
    readonly rest: readonly string[];
    readonly actionName: string;
    readonly params: Record<string, unknown>;
}

const SERVICE_SCOPED_FAMILIES: ReadonlySet<string> = new Set(["mcp", "skills", "personas", "env"]);
const SESSION_SCOPED_FAMILIES: ReadonlySet<string> = new Set(["env", "mcp", "skills"]);

/** {§acp-action-binding} {§client-family-commands} Parses a family command (`mcp`, `skills`, `personas`, `members`, `env`, `schedule`) into its action kind and parameters. */
export const parseFamilyCommand = (family: string, args: readonly string[]): ParsedFamilyCommand => {
    let scopePrefix: "service" | "workspace" | "session" = family === "env" ? "session" : "workspace";
    const parseScope = (raw: string): "service" | "workspace" | "session" => {
        if (raw === "service" && SERVICE_SCOPED_FAMILIES.has(family)) return "service";
        if (raw === "session" && SESSION_SCOPED_FAMILIES.has(family)) return "session";
        if (raw === "workspace") return "workspace";
        return family === "env" ? "session" : "workspace";
    };
    const filteredArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
        const tok = args[i] ?? "";
        if (tok === "--scope" && args[i + 1] !== undefined) {
            scopePrefix = parseScope(args[i + 1] ?? "");
            i += 1;
            continue;
        }
        if (tok.startsWith("--scope=")) {
            scopePrefix = parseScope(tok.slice("--scope=".length));
            continue;
        }
        filteredArgs.push(tok);
    }
    const headArg = filteredArgs[0];
    const isListOption = headArg !== undefined
        && /^--(query|state|posture|origin|offset|limit)(?:=|$)/u.test(headArg);
    const rawSub = isListOption ? "list" : (headArg !== undefined && headArg.length > 0 ? headArg : "list");
    const rest = isListOption ? filteredArgs : filteredArgs.slice(1);
    if (family === "schedule") {
        return parseScheduleFamilyArgs(rawSub, rest);
    }
    const sub = family === "env" && rawSub === "set"
        ? "replace"
        : family === "env" && rawSub === "unset"
          ? "remove"
          : rawSub;
    if (
        scopePrefix === "session"
        && (family === "skills" || family === "mcp")
        && sub !== "list"
        && sub !== "enable"
        && sub !== "disable"
        && sub !== "remove"
    ) {
        throw new FamilyCommandUsageError(
            `Session scope on '${family}' supports list, enable, disable, and remove; manage definitions at workspace or service scope.`,
        );
    }
    const actionName = `${scopePrefix}.${family}.${sub}`;

    if (sub === "list") {
        return { scopePrefix, sub, rest, actionName, params: parseFamilyListArgs(rest) };
    }
    if (sub === "discover") {
        return { scopePrefix, sub, rest, actionName, params: parseFamilyDiscoverArgs(family, rest) };
    }
    if (sub === "enable" || sub === "disable" || sub === "opt-in" || sub === "remove") {
        let disablePosture: "disabled" | "opt-in" | undefined = sub === "opt-in" ? "opt-in" : undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--opt-in" && sub === "disable") {
                disablePosture = mergeDisablePostureFlag(disablePosture, "opt-in");
            } else if ((tok === "--posture" || tok.startsWith("--posture=")) && sub === "disable") {
                const rawVal = tok === "--posture" ? rest[++i] : tok.slice("--posture=".length);
                if (rawVal === undefined) {
                    throw new FamilyCommandUsageError("--posture requires a value.");
                }
                disablePosture = mergeDisablePostureFlag(disablePosture, parseDisablePostureFlag(rawVal));
            } else {
                posArgs.push(tok);
            }
        }
        if (disablePosture !== undefined) {
            if (family === "members") {
                throw new FamilyCommandUsageError("Opt-in posture is not supported on 'members' mutations.");
            }
            if (scopePrefix === "session" && disablePosture === "opt-in") {
                throw new FamilyCommandUsageError(
                    "Opt-in posture applies at workspace or service scope, not session scope.",
                );
            }
        }
        const effectiveVerb = sub === "opt-in" ? "disable" : sub;
        const target = posArgs[0] ?? "";
        return {
            scopePrefix,
            sub: effectiveVerb,
            rest,
            actionName: `${scopePrefix}.${family}.${effectiveVerb}`,
            params: family === "members"
                ? { file: target }
                : disablePosture !== undefined && scopePrefix !== "session"
                  ? { alias: target, posture: disablePosture }
                  : { alias: target },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "mcp") {
        let urlFlag: string | undefined;
        let commandFlag: string | undefined;
        let cwdFlag: string | undefined;
        let authModeFlag: string | undefined;
        let bearerFlag: string | undefined;
        let apiKeyFlag: string | undefined;
        let apiKeyHeaderFlag: string | undefined;
        let oauthFlag = false;
        let wagFlag = false;
        let issuerFlag: string | undefined;
        let oauthScopeFlag: string | undefined;
        let clientIdFlag: string | undefined;
        let clientSecretFlag: string | undefined;
        let clientMetadataUrlFlag: string | undefined;
        let redirectUrlFlag: string | undefined;
        let audienceFlag: string | undefined;
        let rawSkillsFlag: string | undefined;
        let noSkillsFlag = false;
        let postureFlag: "active" | "opt-in" | undefined;
        const argFlags: string[] = [];
        const envObj: Record<string, string> = {};
        const headersObj: Record<string, string> = {};
        const secretsObj: Record<string, string> = {};
        const secretNames: string[] = [];
        const skillFlags: string[] = [];
        const posArgs: string[] = [];

        const takeOpt = (flag: string, next: string | undefined): string => {
            if (next === undefined) {
                throw new FamilyCommandUsageError(`${flag} requires a value.`);
            }
            return next;
        };

        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--url") {
                urlFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--url=")) {
                urlFlag = tok.slice("--url=".length);
            } else if (tok === "--command") {
                commandFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--command=")) {
                commandFlag = tok.slice("--command=".length);
            } else if (tok === "--cwd") {
                cwdFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--cwd=")) {
                cwdFlag = tok.slice("--cwd=".length);
            } else if (tok === "--arg") {
                argFlags.push(takeOpt(tok, rest[++i]));
            } else if (tok.startsWith("--arg=")) {
                argFlags.push(tok.slice("--arg=".length));
            } else if (tok === "--env") {
                const pair = takeOpt(tok, rest[++i]);
                const eq = pair.indexOf("=");
                if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
            } else if (tok.startsWith("--env=")) {
                const pair = tok.slice("--env=".length);
                const eq = pair.indexOf("=");
                if (eq > 0) envObj[pair.slice(0, eq)] = pair.slice(eq + 1);
            } else if (tok === "--header" || tok === "-H") {
                const [name, val] = parseHeaderPair(takeOpt(tok, rest[++i]));
                headersObj[name] = val;
            } else if (tok.startsWith("--header=")) {
                const [name, val] = parseHeaderPair(tok.slice("--header=".length));
                headersObj[name] = val;
            } else if (tok === "--secret") {
                const [key, val] = parseSecretPair(takeOpt(tok, rest[++i]));
                secretsObj[key] = val;
                if (!secretNames.includes(key)) secretNames.push(key);
            } else if (tok.startsWith("--secret=")) {
                const [key, val] = parseSecretPair(tok.slice("--secret=".length));
                secretsObj[key] = val;
                if (!secretNames.includes(key)) secretNames.push(key);
            } else if (tok === "--auth") {
                authModeFlag = takeOpt(tok, rest[++i]).toLowerCase();
            } else if (tok.startsWith("--auth=")) {
                authModeFlag = tok.slice("--auth=".length).toLowerCase();
            } else if (tok === "--bearer") {
                bearerFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--bearer=")) {
                bearerFlag = tok.slice("--bearer=".length);
            } else if (tok === "--api-key") {
                apiKeyFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--api-key=")) {
                apiKeyFlag = tok.slice("--api-key=".length);
            } else if (tok === "--api-key-header") {
                apiKeyHeaderFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--api-key-header=")) {
                apiKeyHeaderFlag = tok.slice("--api-key-header=".length);
            } else if (tok === "--oauth") {
                oauthFlag = true;
            } else if (tok === "--wag") {
                wagFlag = true;
            } else if (tok === "--issuer") {
                issuerFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--issuer=")) {
                issuerFlag = tok.slice("--issuer=".length);
            } else if (tok === "--oauth-scope") {
                oauthScopeFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--oauth-scope=")) {
                oauthScopeFlag = tok.slice("--oauth-scope=".length);
            } else if (tok === "--client-id") {
                clientIdFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--client-id=")) {
                clientIdFlag = tok.slice("--client-id=".length);
            } else if (tok === "--client-secret") {
                clientSecretFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--client-secret=")) {
                clientSecretFlag = tok.slice("--client-secret=".length);
            } else if (tok === "--client-metadata-url") {
                clientMetadataUrlFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--client-metadata-url=")) {
                clientMetadataUrlFlag = tok.slice("--client-metadata-url=".length);
            } else if (tok === "--redirect-url") {
                redirectUrlFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--redirect-url=")) {
                redirectUrlFlag = tok.slice("--redirect-url=".length);
            } else if (tok === "--audience") {
                audienceFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--audience=")) {
                audienceFlag = tok.slice("--audience=".length);
            } else if (tok === "--skill") {
                skillFlags.push(takeOpt(tok, rest[++i]));
            } else if (tok.startsWith("--skill=")) {
                skillFlags.push(tok.slice("--skill=".length));
            } else if (tok === "--skills") {
                rawSkillsFlag = takeOpt(tok, rest[++i]);
            } else if (tok.startsWith("--skills=")) {
                rawSkillsFlag = tok.slice("--skills=".length);
            } else if (tok === "--no-skills") {
                noSkillsFlag = true;
            } else if (tok === "--opt-in" || tok === "--active") {
                postureFlag = mergeAddPostureFlag(postureFlag, tok === "--opt-in" ? "opt-in" : "active");
            } else if (tok === "--posture") {
                postureFlag = mergeAddPostureFlag(postureFlag, parseAddPostureFlag(takeOpt(tok, rest[++i])));
            } else if (tok.startsWith("--posture=")) {
                postureFlag = mergeAddPostureFlag(postureFlag, parseAddPostureFlag(tok.slice("--posture=".length)));
            } else if (tok.startsWith("--")) {
                throw new FamilyCommandUsageError(`Unknown mcp ${sub} option '${tok}'.`);
            } else {
                posArgs.push(tok);
            }
        }

        const alias = posArgs[0] ?? "";
        const target = urlFlag ?? commandFlag ?? posArgs[1] ?? "";
        const isHttp = urlFlag !== undefined || /^https?:\/\//iu.test(target);
        const plurnkSkills = parseMcpSkillsSelection(skillFlags, rawSkillsFlag, noSkillsFlag);

        if (isHttp) {
            const effectiveAuth = authModeFlag
                ?? (bearerFlag !== undefined
                    ? "bearer"
                    : apiKeyFlag !== undefined
                      ? "api-key"
                      : oauthFlag
                        ? "oauth"
                        : wagFlag
                          ? "wag"
                          : clientIdFlag !== undefined && clientSecretFlag !== undefined
                            ? "client-credentials"
                            : "none");

            if (
                effectiveAuth !== "none"
                && effectiveAuth !== "bearer"
                && effectiveAuth !== "api-key"
                && effectiveAuth !== "oauth"
                && effectiveAuth !== "wag"
                && effectiveAuth !== "client-credentials"
            ) {
                throw new FamilyCommandUsageError(
                    `Invalid --auth '${effectiveAuth}'; expected none, bearer, api-key, oauth, wag, or client-credentials.`,
                );
            }

            const toEnvRef = (rawVal: string, fallbackVar: string): string => {
                const trimmed = rawVal.trim();
                if (MCP_ENV_REF_RE.test(trimmed)) return trimmed;
                secretsObj[fallbackVar] = trimmed;
                if (!secretNames.includes(fallbackVar)) secretNames.push(fallbackVar);
                return `\${${fallbackVar}}`;
            };

            let authorization: Record<string, unknown> | undefined;
            if (effectiveAuth === "bearer") {
                let tokenRef = "";
                if (bearerFlag !== undefined && bearerFlag.trim().length > 0) {
                    tokenRef = toEnvRef(bearerFlag, "MCP_BEARER_TOKEN");
                } else if (secretNames.length === 1) {
                    tokenRef = `\${${secretNames[0] ?? ""}}`;
                } else {
                    throw new FamilyCommandUsageError(
                        "Bearer authentication requires `--bearer <token|${ENV_VAR}>` (or a single `--secret KEY=VALUE`).",
                    );
                }
                authorization = { type: "bearer", token: tokenRef };
            } else if (effectiveAuth === "api-key") {
                const headerName = (apiKeyHeaderFlag ?? "X-API-Key").trim();
                if (!HTTP_HEADER_NAME_RE.test(headerName)) {
                    throw new FamilyCommandUsageError(`'${headerName}' is not a valid HTTP header name.`);
                }
                if (headerName.toLowerCase() === "authorization") {
                    throw new FamilyCommandUsageError(
                        "Use `--bearer` instead of `--api-key-header Authorization`.",
                    );
                }
                let keyRef = "";
                if (apiKeyFlag !== undefined && apiKeyFlag.trim().length > 0) {
                    keyRef = toEnvRef(apiKeyFlag, "MCP_API_KEY");
                } else if (secretNames.length === 1) {
                    keyRef = `\${${secretNames[0] ?? ""}}`;
                } else {
                    throw new FamilyCommandUsageError(
                        "API-key authentication requires `--api-key <key|${ENV_VAR}>` (or a single `--secret KEY=VALUE`).",
                    );
                }
                headersObj[headerName] = keyRef;
            } else if (effectiveAuth === "oauth") {
                const oauthObj: Record<string, unknown> = { type: "oauth" };
                if (redirectUrlFlag !== undefined && redirectUrlFlag.trim().length > 0) {
                    oauthObj.redirectUrl = redirectUrlFlag.trim();
                }
                if (clientMetadataUrlFlag !== undefined && clientMetadataUrlFlag.trim().length > 0) {
                    oauthObj.clientMetadataUrl = clientMetadataUrlFlag.trim();
                }
                if (clientIdFlag !== undefined && clientIdFlag.trim().length > 0) {
                    if (clientSecretFlag === undefined || clientSecretFlag.trim().length === 0) {
                        throw new FamilyCommandUsageError(
                            "OAuth `--client-id` requires `--client-secret <secret|${ENV_VAR}>`.",
                        );
                    }
                    oauthObj.clientId = clientIdFlag.trim();
                    oauthObj.clientSecret = toEnvRef(clientSecretFlag, "MCP_OAUTH_CLIENT_SECRET");
                }
                if (oauthScopeFlag !== undefined && oauthScopeFlag.trim().length > 0) {
                    oauthObj.scope = oauthScopeFlag.trim();
                }
                if (issuerFlag !== undefined && issuerFlag.trim().length > 0) {
                    oauthObj.issuer = issuerFlag.trim();
                }
                authorization = oauthObj;
            } else if (effectiveAuth === "wag") {
                authorization = {
                    type: "wag",
                    ...(oauthScopeFlag !== undefined && oauthScopeFlag.trim().length > 0
                        ? { scope: oauthScopeFlag.trim() }
                        : {}),
                    ...(issuerFlag !== undefined && issuerFlag.trim().length > 0
                        ? { issuer: issuerFlag.trim() }
                        : {}),
                    ...(audienceFlag !== undefined && audienceFlag.trim().length > 0
                        ? { audience: audienceFlag.trim() }
                        : {}),
                };
            } else if (effectiveAuth === "client-credentials") {
                if (!clientIdFlag?.trim() || !clientSecretFlag?.trim()) {
                    throw new FamilyCommandUsageError(
                        "`--auth client-credentials` requires both `--client-id` and `--client-secret`.",
                    );
                }
                authorization = {
                    type: "client-credentials",
                    clientId: clientIdFlag.trim(),
                    clientSecret: toEnvRef(clientSecretFlag, "MCP_CLIENT_SECRET"),
                    ...(oauthScopeFlag !== undefined && oauthScopeFlag.trim().length > 0
                        ? { scope: oauthScopeFlag.trim() }
                        : {}),
                    ...(issuerFlag !== undefined && issuerFlag.trim().length > 0
                        ? { issuer: issuerFlag.trim() }
                        : {}),
                };
            }

            if (
                authorization !== undefined
                && Object.keys(headersObj).some((name) => name.toLowerCase() === "authorization")
            ) {
                throw new FamilyCommandUsageError(
                    "Do not combine an `Authorization` `--header` with `--bearer`, `--oauth`, `--wag`, or `--auth`.",
                );
            }

            const params: Record<string, unknown> = {
                alias,
                type: "streamable-http",
                url: target,
                ...(Object.keys(headersObj).length > 0 ? { headers: headersObj } : {}),
                ...(authorization !== undefined ? { authorization } : {}),
                ...(plurnkSkills !== undefined ? { plurnkSkills } : {}),
                ...(Object.keys(secretsObj).length > 0 ? { secrets: secretsObj } : {}),
                ...(postureFlag !== undefined ? { posture: postureFlag } : {}),
            };
            return {
                scopePrefix,
                sub,
                rest,
                actionName: `${scopePrefix}.mcp.${sub}`,
                params,
            };
        }

        if (
            Object.keys(headersObj).length > 0
            || authModeFlag !== undefined
            || bearerFlag !== undefined
            || apiKeyFlag !== undefined
            || oauthFlag
            || wagFlag
        ) {
            throw new FamilyCommandUsageError(
                "HTTP headers and authentication flags (`--header`, `--bearer`, `--api-key`, `--oauth`, `--auth`) require an `http(s)://` Streamable HTTP MCP server URL.",
            );
        }

        const extraArgs = argFlags.length > 0 ? argFlags : posArgs.slice(2);
        const params: Record<string, unknown> = {
            alias,
            type: "stdio",
            command: target,
            ...(extraArgs.length > 0 ? { args: extraArgs } : {}),
            ...(Object.keys(envObj).length > 0 ? { env: envObj } : {}),
            ...(cwdFlag !== undefined && cwdFlag.trim().length > 0 ? { cwd: cwdFlag.trim() } : {}),
            ...(plurnkSkills !== undefined ? { plurnkSkills } : {}),
            ...(Object.keys(secretsObj).length > 0 ? { secrets: secretsObj } : {}),
            ...(postureFlag !== undefined ? { posture: postureFlag } : {}),
        };
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.mcp.${sub}`,
            params,
        };
    }
    if (sub === "skills" && family === "mcp") {
        let serverFlag: string | undefined;
        let skillFlag: string | undefined;
        let includeFiles: boolean | undefined;
        let verify: boolean | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if ((tok === "--server" || tok === "--alias") && rest[i + 1] !== undefined) {
                serverFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--server=")) {
                serverFlag = tok.slice("--server=".length);
            } else if (tok.startsWith("--alias=")) {
                serverFlag = tok.slice("--alias=".length);
            } else if (tok === "--skill" && rest[i + 1] !== undefined) {
                skillFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--skill=")) {
                skillFlag = tok.slice("--skill=".length);
            } else if (tok === "--include-files") {
                includeFiles = true;
            } else if (tok === "--verify") {
                verify = true;
            } else {
                posArgs.push(tok);
            }
        }
        const server = serverFlag ?? posArgs[0] ?? "";
        const skill = skillFlag ?? (serverFlag !== undefined ? posArgs[0] : posArgs[1]);
        return {
            scopePrefix,
            sub,
            rest,
            actionName: "workspace.mcp.skills",
            params: {
                server,
                ...(skill !== undefined && skill.length > 0 ? { skill } : {}),
                ...(includeFiles === true ? { includeFiles: true } : {}),
                ...(verify === true ? { verify: true } : {}),
            },
        };
    }
    if (sub === "oauth" && family === "mcp") {
        const alias = rest[0] ?? "";
        const callbackUrl = rest[1];
        const oauthPrefix = scopePrefix === "service" ? "service" : "workspace";
        if (callbackUrl !== undefined && callbackUrl.length > 0) {
            return {
                scopePrefix,
                sub,
                rest,
                actionName: `${oauthPrefix}.mcp.oauth.complete`,
                params: { alias, callbackUrl },
            };
        }
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${oauthPrefix}.mcp.oauth.begin`,
            params: { alias, redirectUrl: "http://127.0.0.1/callback" },
        };
    }
    if (sub === "secrets" && family === "mcp") {
        const secretsPrefix = scopePrefix === "service" ? "service" : "workspace";
        const secHead = rest[0];
        const secVerb = secHead === "set" || secHead === "unset" || secHead === "list" ? secHead : "list";
        const secArgs = secHead === "set" || secHead === "unset" || secHead === "list" ? rest.slice(1) : rest;
        if (secVerb === "set") {
            const alias = secArgs[0] ?? "";
            const secrets: Record<string, string> = {};
            for (const pair of secArgs.slice(1)) {
                const eq = pair.indexOf("=");
                if (eq > 0) secrets[pair.slice(0, eq)] = pair.slice(eq + 1);
            }
            return {
                scopePrefix: secretsPrefix,
                sub: "secrets.set",
                rest,
                actionName: `${secretsPrefix}.mcp.secrets.set`,
                params: { alias, secrets },
            };
        }
        if (secVerb === "unset") {
            const alias = secArgs[0] ?? "";
            const keys = secArgs.slice(1).filter((k) => k.length > 0);
            return {
                scopePrefix: secretsPrefix,
                sub: "secrets.unset",
                rest,
                actionName: `${secretsPrefix}.mcp.secrets.unset`,
                params: keys.length > 0 ? { alias, keys } : { alias },
            };
        }
        const alias = secArgs[0];
        return {
            scopePrefix: secretsPrefix,
            sub: "secrets.list",
            rest,
            actionName: `${secretsPrefix}.mcp.secrets.list`,
            params: alias !== undefined && alias.length > 0 ? { alias } : {},
        };
    }
    if (sub === "complete" && family === "mcp") {
        let serverFlag: string | undefined;
        let promptFlag: string | undefined;
        let uriFlag: string | undefined;
        let nameFlag: string | undefined;
        let valueFlag: string | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if ((tok === "--server" || tok === "--alias") && rest[i + 1] !== undefined) {
                serverFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--server=")) {
                serverFlag = tok.slice("--server=".length);
            } else if (tok.startsWith("--alias=")) {
                serverFlag = tok.slice("--alias=".length);
            } else if (tok === "--prompt" && rest[i + 1] !== undefined) {
                promptFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--prompt=")) {
                promptFlag = tok.slice("--prompt=".length);
            } else if (tok === "--uri" && rest[i + 1] !== undefined) {
                uriFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--uri=")) {
                uriFlag = tok.slice("--uri=".length);
            } else if (tok === "--name" && rest[i + 1] !== undefined) {
                nameFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--name=")) {
                nameFlag = tok.slice("--name=".length);
            } else if (tok === "--value" && rest[i + 1] !== undefined) {
                valueFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--value=")) {
                valueFlag = tok.slice("--value=".length);
            } else {
                posArgs.push(tok);
            }
        }
        if (promptFlag !== undefined || uriFlag !== undefined || nameFlag !== undefined || valueFlag !== undefined || serverFlag !== undefined) {
            const server = serverFlag ?? posArgs[0] ?? "";
            const remPos = serverFlag !== undefined ? posArgs : posArgs.slice(1);
            const ref = promptFlag !== undefined
                ? { type: "ref/prompt", name: promptFlag }
                : { type: "ref/resource", uri: uriFlag ?? "" };
            const argument = {
                name: nameFlag ?? remPos[0] ?? "",
                value: valueFlag ?? remPos[1] ?? "",
            };
            return {
                scopePrefix,
                sub,
                rest,
                actionName: "workspace.mcp.complete",
                params: { server, ref, argument },
            };
        }
        let server = "";
        let ref: Record<string, string> = { type: "ref/prompt", name: "" };
        let argTokens: readonly string[] = [];
        const uriMatch = /^([a-z0-9_-]+):\/\/\/(prompts|resources)\/(.+)$/iu.exec(rest[0] ?? "");
        if (uriMatch) {
            server = uriMatch[1] ?? "";
            const kind = (uriMatch[2] ?? "").toLowerCase();
            const target = decodeURIComponent(uriMatch[3] ?? "");
            ref = kind === "resources"
                ? { type: "ref/resource", uri: target }
                : { type: "ref/prompt", name: target };
            argTokens = rest.slice(1);
        } else {
            server = rest[0] ?? "";
            const rawKind = (rest[1] ?? "prompt").toLowerCase();
            const target = rest[2] ?? "";
            ref = rawKind === "resource" || rawKind === "ref/resource"
                ? { type: "ref/resource", uri: target }
                : { type: "ref/prompt", name: target };
            argTokens = rest.slice(3);
        }
        const firstArg = argTokens[0] ?? "";
        const eqIdx = firstArg.indexOf("=");
        const argument = eqIdx >= 0
            ? { name: firstArg.slice(0, eqIdx), value: firstArg.slice(eqIdx + 1) }
            : { name: firstArg, value: argTokens[1] ?? "" };
        const contextArgs: Record<string, string> = {};
        for (const extra of argTokens.slice(eqIdx >= 0 ? 1 : 2)) {
            const cEq = extra.indexOf("=");
            if (cEq > 0) {
                contextArgs[extra.slice(0, cEq)] = extra.slice(cEq + 1);
            }
        }
        return {
            scopePrefix,
            sub,
            rest,
            actionName: "workspace.mcp.complete",
            params: {
                server,
                ref,
                argument,
                ...(Object.keys(contextArgs).length > 0 ? { context: { arguments: contextArgs } } : {}),
            },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "skills") {
        let sourceFlag: string | undefined;
        let ref: string | undefined;
        let postureFlag: "active" | "opt-in" | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--source" && rest[i + 1] !== undefined) {
                sourceFlag = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--source=")) {
                sourceFlag = tok.slice("--source=".length);
            } else if (tok === "--ref" && rest[i + 1] !== undefined) {
                ref = rest[i + 1];
                i += 1;
            } else if (tok.startsWith("--ref=")) {
                ref = tok.slice("--ref=".length);
            } else if (tok === "--opt-in" || tok === "--active") {
                postureFlag = mergeAddPostureFlag(postureFlag, tok === "--opt-in" ? "opt-in" : "active");
            } else if (tok === "--posture") {
                const next = rest[++i];
                if (next === undefined) {
                    throw new FamilyCommandUsageError("--posture requires a value.");
                }
                postureFlag = mergeAddPostureFlag(postureFlag, parseAddPostureFlag(next));
            } else if (tok.startsWith("--posture=")) {
                postureFlag = mergeAddPostureFlag(postureFlag, parseAddPostureFlag(tok.slice("--posture=".length)));
            } else if (tok.startsWith("--")) {
                throw new FamilyCommandUsageError(`Unknown skills ${sub} option '${tok}'.`);
            } else {
                posArgs.push(tok);
            }
        }
        const alias = posArgs[0] ?? "";
        const source = sourceFlag ?? posArgs[1] ?? "";
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.skills.${sub}`,
            params: {
                alias,
                source,
                ...(ref !== undefined ? { ref } : {}),
                ...(postureFlag !== undefined ? { posture: postureFlag } : {}),
            },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "personas") {
        let source: string | undefined;
        let rawTitle: string | undefined;
        let model: string | undefined;
        let effort: string | undefined;
        let description: string | undefined;
        let body: string | undefined;
        let rawScopes: string | undefined;
        let rawSkills: string | undefined;
        let rawMcp: string | undefined;
        let rawVisibility: string | undefined;
        let rawOutputSchema: string | undefined;
        let rawMetadata: string | undefined;
        let postureFlag: "active" | "opt-in" | undefined;
        const posArgs: string[] = [];

        const takePersonaOpt = (flag: string, next: string | undefined): string => {
            if (next === undefined) {
                throw new FamilyCommandUsageError(`${flag} requires a value.`);
            }
            return next;
        };

        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--source") {
                source = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--source=")) {
                source = tok.slice("--source=".length);
            } else if (tok === "--title") {
                rawTitle = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--title=")) {
                rawTitle = tok.slice("--title=".length);
            } else if (tok === "--model") {
                model = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--model=")) {
                model = tok.slice("--model=".length);
            } else if (tok === "--effort") {
                effort = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--effort=")) {
                effort = tok.slice("--effort=".length);
            } else if (tok === "--description") {
                description = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--description=")) {
                description = tok.slice("--description=".length);
            } else if (tok === "--body") {
                body = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--body=")) {
                body = tok.slice("--body=".length);
            } else if (tok === "--scopes") {
                rawScopes = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--scopes=")) {
                rawScopes = tok.slice("--scopes=".length);
            } else if (tok === "--skills") {
                rawSkills = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--skills=")) {
                rawSkills = tok.slice("--skills=".length);
            } else if (tok === "--mcp") {
                rawMcp = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--mcp=")) {
                rawMcp = tok.slice("--mcp=".length);
            } else if (tok === "--visibility") {
                rawVisibility = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--visibility=")) {
                rawVisibility = tok.slice("--visibility=".length);
            } else if (tok === "--output-schema") {
                rawOutputSchema = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--output-schema=")) {
                rawOutputSchema = tok.slice("--output-schema=".length);
            } else if (tok === "--metadata") {
                rawMetadata = takePersonaOpt(tok, rest[++i]);
            } else if (tok.startsWith("--metadata=")) {
                rawMetadata = tok.slice("--metadata=".length);
            } else if (tok === "--opt-in" || tok === "--active") {
                postureFlag = mergeAddPostureFlag(postureFlag, tok === "--opt-in" ? "opt-in" : "active");
            } else if (tok === "--posture") {
                postureFlag = mergeAddPostureFlag(postureFlag, parseAddPostureFlag(takePersonaOpt(tok, rest[++i])));
            } else if (tok.startsWith("--posture=")) {
                postureFlag = mergeAddPostureFlag(postureFlag, parseAddPostureFlag(tok.slice("--posture=".length)));
            } else if (tok.startsWith("--")) {
                throw new FamilyCommandUsageError(`Unknown personas ${sub} option '${tok}'.`);
            } else {
                posArgs.push(tok);
            }
        }

        const parsedTitle = rawTitle !== undefined ? parsePersonaTitleFlag(rawTitle, sub) : undefined;
        const parsedScopes = rawScopes !== undefined ? parsePersonaScopesInput(rawScopes, sub) : undefined;
        const parsedSkills =
            rawSkills !== undefined ? parsePersonaFunctionalityTokens("--skills", rawSkills, sub) : undefined;
        const parsedMcp =
            rawMcp !== undefined ? parsePersonaFunctionalityTokens("--mcp", rawMcp, sub) : undefined;
        let parsedVisibility: SessionVisibility | undefined;
        if (rawVisibility !== undefined) {
            const trimmedVis = rawVisibility.trim();
            if (trimmedVis === "none") {
                if (sub !== "replace") {
                    throw new FamilyCommandUsageError("--visibility none is only valid on `personas replace`.");
                }
            } else if (isSessionVisibility(trimmedVis)) {
                parsedVisibility = trimmedVis;
            } else {
                throw new FamilyCommandUsageError(
                    `Invalid --visibility '${rawVisibility}'; expected 'workspace' or 'actor'.`,
                );
            }
        }
        const parsedSchema = rawOutputSchema !== undefined ? parsePersonaOutputSchemaFlag(rawOutputSchema, sub) : undefined;
        const parsedMetadata = rawMetadata !== undefined ? parsePersonaMetadataFlag(rawMetadata, sub) : undefined;

        const alias = posArgs[0] ?? "";
        const secondArg = posArgs[1];
        const looksLikePath = source === undefined
            && posArgs.length === 2
            && secondArg !== undefined
            && (secondArg.endsWith(".md") || secondArg.includes("/") || secondArg.includes("\\"));
        const resolvedSource = source ?? (looksLikePath ? secondArg : undefined);
        const resolvedDescription = description ?? (resolvedSource === undefined ? secondArg : undefined);
        const resolvedBody = body ?? (resolvedSource === undefined && posArgs.length > 2 ? posArgs.slice(2).join(" ") : undefined);
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.personas.${sub}`,
            params: {
                alias,
                ...(resolvedSource !== undefined ? { source: resolvedSource } : {}),
                ...(parsedTitle !== undefined ? { title: parsedTitle } : {}),
                ...(resolvedDescription !== undefined ? { description: resolvedDescription } : {}),
                ...(resolvedBody !== undefined ? { body: resolvedBody } : {}),
                ...(model !== undefined ? { model } : {}),
                ...(effort !== undefined ? { effort } : {}),
                ...(parsedScopes !== undefined && parsedScopes !== "none" ? { scopes: parsedScopes } : {}),
                ...(parsedSkills !== undefined && parsedSkills !== "none" ? { skills: parsedSkills } : {}),
                ...(parsedMcp !== undefined && parsedMcp !== "none" ? { mcp: parsedMcp } : {}),
                ...(parsedVisibility !== undefined ? { visibility: parsedVisibility } : {}),
                ...(parsedSchema !== undefined && parsedSchema !== "none" ? { outputSchema: parsedSchema } : {}),
                ...(parsedMetadata !== undefined && parsedMetadata !== "none" ? { metadata: parsedMetadata } : {}),
                ...(postureFlag !== undefined ? { posture: postureFlag } : {}),
            },
        };
    }
    if (sub === "add" && family === "members") {
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.members.add`,
            params: { files: rest },
        };
    }
    if ((sub === "add" || sub === "replace") && family === "env") {
        let postureFlag: "active" | "opt-in" | undefined;
        const posArgs: string[] = [];
        for (let i = 0; i < rest.length; i += 1) {
            const tok = rest[i] ?? "";
            if (tok === "--opt-in" || tok === "--active" || tok === "--posture" || tok.startsWith("--posture=")) {
                if (scopePrefix === "session") {
                    throw new FamilyCommandUsageError(
                        "Opt-in posture applies at workspace or service scope, not session scope.",
                    );
                }
                let nextPosture: "active" | "opt-in";
                if (tok === "--opt-in" || tok === "--active") {
                    nextPosture = tok === "--opt-in" ? "opt-in" : "active";
                } else {
                    const rawVal = tok === "--posture" ? rest[++i] : tok.slice("--posture=".length);
                    if (rawVal === undefined) {
                        throw new FamilyCommandUsageError("--posture requires a value.");
                    }
                    nextPosture = parseAddPostureFlag(rawVal);
                }
                postureFlag = mergeAddPostureFlag(postureFlag, nextPosture);
            } else {
                posArgs.push(tok);
            }
        }
        const first = posArgs[0] ?? "";
        const eqIdx = posArgs.length === 1 ? first.indexOf("=") : -1;
        const alias = eqIdx > 0 ? first.slice(0, eqIdx) : first;
        const value = eqIdx > 0 ? first.slice(eqIdx + 1) : posArgs.slice(1).join(" ");
        return {
            scopePrefix,
            sub,
            rest,
            actionName: `${scopePrefix}.env.${sub}`,
            params: {
                alias,
                value,
                ...(postureFlag !== undefined ? { posture: postureFlag } : {}),
            },
        };
    }
    if (family === "personas" && rest.some((tok) => /^--(title|scopes|skills|mcp|visibility|output-schema|metadata)(?:=|$)/u.test(tok))) {
        throw new FamilyCommandUsageError(
            "`--title`, `--scopes`, `--skills`, `--mcp`, `--visibility`, `--output-schema`, and `--metadata` are only supported on `personas add` and `personas replace`.",
        );
    }
    return {
        scopePrefix,
        sub,
        rest,
        actionName,
        params: rest.length > 0 ? { args: rest } : {},
    };
};

/** {§acp-action-binding} Formats definition rows for `list` and multi-definition `members` mutations across CLI, ACP, and Web. */
export const formatFamilyRows = (family: string, result: Readonly<Record<string, unknown>>): string => {
    if (family === "schedule") {
        return formatScheduleRows(result);
    }
    const definitions = Array.isArray(result.definitions) ? result.definitions : [];
    const footer = formatListPageFooter(result);
    if (definitions.length === 0) {
        return footer !== null ? `${family}: none\n${footer}\n` : `${family}: none\n`;
    }
    const lines: string[] = [];
    for (const item of definitions) {
        if (!isRecord(item)) {
            lines.push(String(item));
            continue;
        }
        const alias = typeof item.alias === "string" ? item.alias : "";
        const state = typeof item.state === "string" ? item.state : "active";
        const displayState = state === "disabled" && item.posture === "opt-in" ? "opt-in" : state;
        const def = isRecord(item.definition) ? item.definition : {};
        const detail = isRecord(item.detail) ? item.detail : {};
        const type = typeof def.type === "string" ? def.type : "";
        const target =
            typeof def.command === "string"
                ? def.command
                : typeof def.url === "string"
                  ? def.url
                  : typeof def.source === "string"
                    ? def.source
                    : typeof def.value === "string"
                      ? def.value
                      : family === "members"
                        ? [
                              typeof detail.effect === "string" ? detail.effect : "",
                              typeof detail.matched === "number" ? `matched=${String(detail.matched)}` : "",
                          ]
                              .filter((p) => p.length > 0)
                              .join("  ")
                        : typeof def.description === "string"
                          ? def.description
                          : typeof detail.description === "string"
                            ? detail.description
                            : "";
        const personaTitle = typeof def.title === "string" && def.title.length > 0
            ? def.title
            : typeof detail.title === "string" && detail.title.length > 0
              ? detail.title
              : "";
        const personaModel = typeof def.model === "string" && def.model.length > 0
            ? def.model
            : typeof detail.model === "string" && detail.model.length > 0
              ? detail.model
              : "";
        const personaEffort = typeof def.effort === "string" && def.effort.length > 0
            ? def.effort
            : typeof detail.effort === "string" && detail.effort.length > 0
              ? detail.effort
              : "";
        const personaVisibility = typeof def.visibility === "string" && def.visibility.length > 0
            ? def.visibility
            : typeof detail.visibility === "string" && detail.visibility.length > 0
              ? detail.visibility
              : "";
        const personaScopesRaw = Array.isArray(def.scopes)
            ? def.scopes
            : Array.isArray(detail.scopes)
              ? detail.scopes
              : null;
        const personaScopesTag = personaScopesRaw !== null
            ? (personaScopesRaw.length === 0
                ? "scopes=[]"
                : `scopes=${personaScopesRaw.filter((s): s is string => typeof s === "string").join(",")}`)
            : "";
        const personaSkillsRaw = Array.isArray(def.skills)
            ? def.skills
            : Array.isArray(detail.skills)
              ? detail.skills
              : null;
        const personaSkillsTag = personaSkillsRaw !== null
            ? (personaSkillsRaw.length === 0
                ? "skills=[]"
                : `skills=${personaSkillsRaw.filter((s): s is string => typeof s === "string").join(",")}`)
            : "";
        const personaMcpRaw = Array.isArray(def.mcp)
            ? def.mcp
            : Array.isArray(detail.mcp)
              ? detail.mcp
              : null;
        const personaMcpTag = personaMcpRaw !== null
            ? (personaMcpRaw.length === 0
                ? "mcp=[]"
                : `mcp=${personaMcpRaw.filter((s): s is string => typeof s === "string").join(",")}`)
            : "";
        const hasOutputSchema = isRecord(def.outputSchema) || isRecord(detail.outputSchema);
        const hasMetadata =
            (isRecord(def.metadata) && Object.keys(def.metadata).length > 0) ||
            (isRecord(detail.metadata) && Object.keys(detail.metadata).length > 0);
        const extra =
            family === "personas"
                ? [
                      personaTitle.length > 0 ? `title=${JSON.stringify(personaTitle)}` : "",
                      personaModel.length > 0 ? `model=${personaModel}` : "",
                      personaEffort.length > 0 ? `effort=${personaEffort}` : "",
                      personaVisibility.length > 0 ? `visibility=${personaVisibility}` : "",
                      personaScopesTag,
                      personaSkillsTag,
                      personaMcpTag,
                      hasOutputSchema ? "outputSchema" : "",
                      hasMetadata ? "metadata" : "",
                  ]
                      .filter((p) => p.length > 0)
                      .join("  ")
                : "";
        const rawProblem = state === "unavailable" && isRecord(item.problem) ? item.problem : null;
        const probHead = typeof rawProblem?.detail === "string" && rawProblem.detail.trim().length > 0
            ? rawProblem.detail.trim()
            : typeof rawProblem?.title === "string"
              ? rawProblem.title.trim()
              : "";
        const probDiag = typeof rawProblem?.diagnostic === "string" ? rawProblem.diagnostic.replace(/\s+/gu, " ").trim() : "";
        const distinctDiag = probDiag.length > 0
            && probDiag.toLowerCase() !== (typeof rawProblem?.title === "string" ? rawProblem.title.trim().toLowerCase() : "")
            && !probHead.toLowerCase().includes(probDiag.toLowerCase())
            ? ` (${probDiag})`
            : "";
        const problemNote = probHead.length > 0 ? `— ${probHead}${distinctDiag}` : "";
        const prov = isRecord(item.provenance) ? item.provenance : {};
        const source = typeof prov.source === "string" && prov.source.length > 0 ? `source=${prov.source}` : "";
        const rowParts = [alias, displayState, type, target, extra, problemNote, source].filter((p) => p.length > 0);
        lines.push(rowParts.join("  "));
    }
    if (footer !== null) {
        lines.push(footer);
    }
    return `${lines.join("\n")}\n`;
};

/** {§acp-action-binding} Formats any family action result (`list`, `discover`, `add`, `replace`, `remove`, `enable`, `disable`, `skills`, `complete`, `oauth`, `run`, `status`) into structured human-readable text. */
export const formatFamilyResult = (
    family: string,
    actionName: string,
    params: Readonly<Record<string, unknown>>,
    result: unknown,
): string => {
    if (!isRecord(result)) {
        return `Executed /${family}`;
    }
    if (
        actionName === "workspace.mcp.oauth.begin"
        || actionName === "workspace.mcp.oauth.complete"
        || actionName === "service.mcp.oauth.begin"
        || actionName === "service.mcp.oauth.complete"
    ) {
        const alias = typeof result.alias === "string"
            ? result.alias
            : typeof params.alias === "string"
              ? params.alias
              : "";
        if (isRecord(result.authorization) && typeof result.authorization.url === "string") {
            return `${alias}: authorization required: ${result.authorization.url}`;
        }
        if (result.status === 202) {
            return `${alias}: Sign-in accepted; tools awaiting activation.`;
        }
        if (result.status === 200) {
            return `${alias}  active`;
        }
    }
    if (
        actionName === "workspace.mcp.secrets.list"
        || actionName === "service.mcp.secrets.list"
        || actionName === "workspace.mcp.secrets.set"
        || actionName === "service.mcp.secrets.set"
        || actionName === "workspace.mcp.secrets.unset"
        || actionName === "service.mcp.secrets.unset"
    ) {
        if (actionName.endsWith(".list") && isRecord(result.byServer) && typeof params.alias !== "string") {
            const rows = Object.entries(result.byServer).flatMap(([srv, val]) => {
                if (Array.isArray(val)) {
                    const ks = val.filter((k): k is string => typeof k === "string");
                    return ks.length > 0 ? [`${srv}  ${ks.join(", ")}`] : [];
                }
                if (isRecord(val)) {
                    const ks = Array.isArray(val.keys) ? val.keys.filter((k): k is string => typeof k === "string") : [];
                    const inh = Array.isArray(val.inheritedKeys) ? val.inheritedKeys.filter((k): k is string => typeof k === "string") : [];
                    const parts = [
                        ...(ks.length > 0 ? [ks.join(", ")] : []),
                        ...(inh.length > 0 ? [`inherited: ${inh.join(", ")}`] : []),
                    ];
                    return parts.length > 0 ? [`${srv}  ${parts.join(" · ")}`] : [];
                }
                return [];
            });
            return rows.length > 0 ? rows.join("\n") : "mcp secrets: none";
        }
        const alias = typeof result.alias === "string"
            ? result.alias
            : typeof params.alias === "string"
              ? params.alias
              : "";
        const keys = Array.isArray(result.keys)
            ? result.keys.filter((k): k is string => typeof k === "string")
            : [];
        const inheritedKeys = Array.isArray(result.inheritedKeys)
            ? result.inheritedKeys.filter((k): k is string => typeof k === "string")
            : [];
        const segments = [
            keys.length > 0 ? `secrets: ${keys.join(", ")}` : "secrets: none",
            ...(inheritedKeys.length > 0 ? [`inherited: ${inheritedKeys.join(", ")}`] : []),
        ];
        return `${alias}  ${segments.join(" · ")}`;
    }
    if (isRecord(result.completion) && Array.isArray(result.completion.values)) {
        const values = result.completion.values.filter((v): v is string => typeof v === "string");
        return values.length === 0 ? `${family} complete: none` : values.join("\n");
    }
    if (actionName === "workspace.mcp.skills") {
        if (result.found === false) {
            return "mcp skills: none";
        }
        if (isRecord(result.skill) && typeof result.skill.name === "string") {
            return `${result.skill.name}  verified`;
        }
        if (Array.isArray(result.skills)) {
            if (result.skills.length === 0) return "mcp skills: none";
            return result.skills
                .map((item) => {
                    if (!isRecord(item)) return String(item);
                    const name = typeof item.name === "string" ? item.name : "";
                    const summary = typeof item.description === "string" && item.description.length > 0
                        ? `  ${item.description}`
                        : "";
                    return `${name}${summary}`;
                })
                .join("\n");
        }
    }
    if (Array.isArray(result.candidates)) {
        const footer = formatDiscoverPageFooter(result);
        if (result.candidates.length === 0) {
            return footer !== null ? `${family} discover: none\n${footer}` : `${family} discover: none`;
        }
        const lines = result.candidates.map((item) => {
            if (!isRecord(item)) return String(item);
            const alias = typeof item.alias === "string" && item.alias.length > 0 ? item.alias : "";
            const summary = typeof item.summary === "string" && item.summary.length > 0 ? item.summary : "";
            return alias.length > 0 && summary.length > 0
                ? `${alias}  ${summary}`
                : alias.length > 0
                  ? alias
                  : summary;
        });
        if (footer !== null) {
            lines.push(footer);
        }
        return lines.join("\n");
    }
    if (actionName === "workspace.schedule.run") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        return formatScheduleRunResult(alias, result);
    }
    if (actionName === "workspace.schedule.status") {
        const alias = typeof params.alias === "string" ? params.alias : "";
        return formatScheduleStatusResult(alias, result);
    }
    if (result.removed === true && typeof result.alias === "string") {
        return `${result.alias}  removed`;
    }
    if (isRecord(result.definition) && typeof result.definition.alias === "string") {
        return formatFamilyRows(family, { definitions: [result.definition] }).trimEnd();
    }
    if (Array.isArray(result.definitions)) {
        return formatFamilyRows(family, result).trimEnd();
    }
    return `Executed /${family}`;
};

export type LearnCommandScope = "project" | "plurnk";
export type LearnCommandExpansion =
    | { readonly ok: true; readonly scope: LearnCommandScope; readonly prompt: string }
    | { readonly ok: false; readonly error: string };

/** {§acp-action-binding} {§client-composer-sigils} Expands `/learn [--scope project|plurnk] [instructions]` with folder-aware skill target resolution. */
export const expandLearnCommand = (
    rawLine: string,
    options?: { readonly projectRoot?: string | null },
): LearnCommandExpansion | null => {
    const trimmed = rawLine.trim();
    if (trimmed !== "/learn" && !trimmed.startsWith("/learn ")) {
        return null;
    }
    const restText = trimmed.slice("/learn".length).trim();
    const tokens = restText.length > 0 ? restText.split(/\s+/u) : [];
    let explicitScope: string | undefined;
    const instructionTokens: string[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        if (tok === "--scope") {
            const next = tokens[i + 1];
            if (next === undefined || next.startsWith("--")) {
                return { ok: false, error: "Missing /learn --scope value: expected 'project' or 'plurnk'." };
            }
            explicitScope = next;
            i += 1;
        } else if (tok.startsWith("--scope=")) {
            explicitScope = tok.slice("--scope=".length);
        } else {
            instructionTokens.push(tok);
        }
    }
    if (explicitScope !== undefined && explicitScope !== "project" && explicitScope !== "plurnk") {
        return {
            ok: false,
            error: `Invalid /learn scope '${explicitScope}': expected 'project' or 'plurnk'.`,
        };
    }
    if (explicitScope === "project" && options?.projectRoot === null) {
        return {
            ok: false,
            error: "This workspace has no project folder; use `/learn --scope plurnk` to save under $XDG_CONFIG_HOME/plurnk/skills.",
        };
    }
    const scope: LearnCommandScope = explicitScope ?? (options?.projectRoot === null ? "plurnk" : "project");
    const targetPath = scope === "plurnk"
        ? "${XDG_CONFIG_HOME:-~/.config}/plurnk/skills/<name>/SKILL.md"
        : ".agents/skills/<name>/SKILL.md";
    const instructions = instructionTokens.join(" ");
    const basePrompt =
        `Distill reusable workflow, setup, or domain knowledge from this session into an Agent Skill at \`${targetPath}\` ` +
        "(read `mcp:///plurnk/skills.json` first, write a concise `SKILL.md` with YAML frontmatter `name` and `description`, and verify discovery with the `skills` tool).";
    return {
        ok: true,
        scope,
        prompt: instructions.length > 0 ? `${basePrompt}\n\nFocus: ${instructions}` : basePrompt,
    };
};
