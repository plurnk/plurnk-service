// {§operator-config-precedence} {§operator-config-workspace-settings}
// Single authority for what configuration keys may cross into service or workspace tiers,
// how the client allowlist (`PLURNK_SERVICE_CLIENT_CONFIG`) gates writes, how values are
// validated on write, and how ceiling keys compose monotonically (most-restrictive-wins).

import {
    isClientConfigAllowlistWritable,
    isValidClientConfigSelector,
    matchesClientConfigAllowlist,
    parseClientConfigAllowlist,
} from "@plurnk/plurnk-client-kit";
import {
    EFFORTS,
    PROPOSAL_POLICIES,
    SESSION_VISIBILITIES,
    SKILL_NAME,
    isSessionVisibility,
    type ProposalPolicy,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import { providerCoordinateEnvNames } from "@plurnk/plurnk-models";
import { AGENT_ROOT_SCOPES, composeAgentRootsCeiling, parseAgentRootScopesCsv } from "./AgentRoots.ts";
import ExecEnv from "./exec-env.ts";
import FileCreationPolicy, { FILE_CREATE_SCOPES, type FileCreateScope } from "./file-creation-policy.ts";
import OperatorConfig from "./OperatorConfig.ts";
import Results, { OperationFailureError } from "../sql/results.ts";

export type ConfigScope = "service" | "workspace" | "session";
export type SessionConfigKey =
    | "PLURNK_MODEL"
    | "PLURNK_MODEL_CHILD"
    | "PLURNK_PERSONA"
    | "PLURNK_PROVIDERS_EFFORT"
    | "PLURNK_SERVICE_PROPOSALS"
    | "PLURNK_SESSION_VISIBILITY";

export type HostOnlyReason =
    | { readonly kind: "bind-time" }
    | { readonly kind: "confinement" }
    | { readonly kind: "family-managed"; readonly family: "mcp" | "skills" | "personas" | "schedule" | "members" };

export type ConfigEditDecision =
    | { readonly ok: true; readonly secret: boolean }
    | {
        readonly ok: false;
        readonly status: 400 | 403;
        readonly code:
            | "config-key-invalid"
            | "config-host-only"
            | "config-family-managed"
            | "config-not-allowed"
            | "config-scope-unsupported";
        readonly detail: string;
        readonly recovery?: string;
        readonly extensions?: Readonly<Record<string, unknown>>;
    };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

// Host confinement and infrastructure knobs that never move beneath the host tier,
// regardless of PLURNK_SERVICE_CLIENT_CONFIG.
const HOST_CONFINEMENT_EXACT = new Set<string>([
    "PLURNK_SERVICE_CLIENT_CONFIG",
    "PLURNK_SERVICE_PROJECT_ROOT_BASE",
    "PLURNK_SERVICE_STORAGE_QUOTA_BYTES",
    "PLURNK_SERVICE_STORAGE_QUOTA_SCOPE",
    "PLURNK_SERVICE_STORAGE_HEADROOM_BYTES",
    "PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES",
    "PLURNK_SERVICE_FILE_EDIT_MAX_BYTES",
    "PLURNK_SERVICE_EXEC_ENV_INHERIT",
    "PLURNK_SERVICE_EXEC_ENV_INCLUDE",
    "PLURNK_SERVICE_EXEC_ENV_EXCLUDE",
    "PLURNK_SERVICE_EXEC_SCRATCH",
    "PLURNK_SERVICE_EXEC_CONCURRENCY",
    "PLURNK_SERVICE_SHARE_FOLDER",
    "PLURNK_SERVICE_UPDATEABLE",
    "PLURNK_SERVICE_POLICY",
    "PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN",
    "PLURNK_SERVICE_IDLE_EXIT_SEC",
    "PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC",
    "PLURNK_SERVICE_IDLE_SCHEDULE_MODE",
    "PLURNK_SERVICE_IDLE_SCHEDULE_HORIZON_SEC",
    "PLURNK_SCHEDULE_MIN_INTERVAL_SEC",
    "PLURNK_SCHEDULE_MAX_PER_WORKSPACE",
    "PLURNK_SCHEDULE_MAX_TOTAL",
    "PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES",
    "PLURNK_PROVIDERS_PUBLIC_ONLY",
    "PLURNK_PROVIDERS_HTTPS_ONLY",
    "PLURNK_PROVIDERS_HOSTS",
]);

const HOST_CONFINEMENT_PREFIXES: readonly string[] = [
    "PLURNK_ACP_",
    "PLURNK_EXECS_",
    "PLURNK_EXTENSIONS_",
    "PLURNK_OTEL_",
    "OTEL_",
    "PLURNK_SCHEMES_HTTP_",
    "PLURNK_WEB_",
];

// Knobs that have workspace-aware readers in plurnk-core.
// Setting any other key at workspace scope would persist an unread row and is refused cleanly.
const WORKSPACE_KEYS = new Set<string>([
    "PLURNK_SERVICE_FILES_ITEMS",
    "PLURNK_SERVICE_MAX_COMMANDS",
    "PLURNK_SERVICE_MAX_TURNS",
    "PLURNK_SERVICE_READ_MAX_TOKENS",
    "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC",
    "PLURNK_SERVICE_NOTE_REASONING_TOKENS",
    "PLURNK_SERVICE_GIT_ALLOWED",
    "PLURNK_SERVICE_FILE_CREATE_SCOPE",
    "PLURNK_SERVICE_ROOTS",
    "PLURNK_SERVICE_PROPOSALS",
    "PLURNK_MODEL",
    "PLURNK_MODEL_CHILD",
    "PLURNK_PERSONA",
    "PLURNK_PROVIDERS_EFFORT",
    "PLURNK_SESSION_VISIBILITY",
    "PLURNK_ACTORS_POLICY",
]);

// Knobs persisted on the session ring (`sessions` cascade columns).
const SESSION_KEYS = new Set<SessionConfigKey>([
    "PLURNK_MODEL",
    "PLURNK_MODEL_CHILD",
    "PLURNK_PERSONA",
    "PLURNK_PROVIDERS_EFFORT",
    "PLURNK_SERVICE_PROPOSALS",
    "PLURNK_SESSION_VISIBILITY",
]);

// Monotonically narrowing ceilings: inner tiers may tighten, never widen.
const CEILING_KEYS = new Set<string>([
    "PLURNK_SERVICE_GIT_ALLOWED",
    "PLURNK_MEMBERS_AUTO_ADD",
    "PLURNK_SERVICE_FILE_CREATE_SCOPE",
    "PLURNK_SERVICE_ROOTS",
    "PLURNK_SERVICE_MAX_COMMANDS",
    "PLURNK_SERVICE_MAX_TURNS",
    "PLURNK_SERVICE_READ_MAX_TOKENS",
    "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX",
]);

const BOOLEAN_FLAG_KEYS = new Set<string>([
    "PLURNK_SERVICE_GIT_ALLOWED",
    "PLURNK_MEMBERS_AUTO_ADD",
]);

const SCOPE_KEYS = new Set<string>([
    "PLURNK_SERVICE_FILE_CREATE_SCOPE",
]);

const INTEGER_MIN_MINUS_ONE_KEYS = new Set<string>([
    "PLURNK_SERVICE_FILES_ITEMS",
    "PLURNK_SERVICE_MAX_COMMANDS",
    "PLURNK_SERVICE_MAX_TURNS",
    "PLURNK_SERVICE_RETAIN_PACKET_TURNS",
    "PLURNK_SERVICE_RETAIN_PACKET_MS",
    "PLURNK_SERVICE_RETAIN_RESPONSE_TURNS",
    "PLURNK_SERVICE_RETAIN_RESPONSE_MS",
    "PLURNK_SERVICE_RETAIN_PRESSURE_TURNS",
    "PLURNK_SERVICE_RETAIN_STREAM_MS",
]);

const INTEGER_MIN_ZERO_KEYS = new Set<string>([
    "PLURNK_SERVICE_OPTIMISTIC_WAIT_MS",
    "PLURNK_SERVICE_BUDGET_LARGEST_ITEMS",
    "PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS",
    "PLURNK_SERVICE_NOTE_REASONING_TOKENS",
    "PLURNK_SERVICE_TOOL_PARAM_CHARS",
    "PLURNK_SERVICE_MATCHING_TARGETS_MAX",
    "PLURNK_SERVICE_STORAGE_LARGEST_ITEMS",
    "PLURNK_SERVICE_LINE_ANCHOR_CONTEXT_LINES",
    "PLURNK_SERVICE_EDIT_RECEIPT_CONTEXT_LINES",
    "PLURNK_SERVICE_EDIT_RECEIPT_REMOVED_LINES",
]);

const INTEGER_MIN_ONE_KEYS = new Set<string>([
    "PLURNK_SERVICE_PREVIEW_LINES",
    "PLURNK_SERVICE_PREVIEW_CHARS",
    "PLURNK_SERVICE_WAIT_SEC",
    "PLURNK_SERVICE_LOOP_TIMEOUT_MS",
    "PLURNK_SERVICE_MAX_STRIKES",
    "PLURNK_SERVICE_MIN_CYCLES",
    "PLURNK_SERVICE_MAX_CYCLE_PERIOD",
    "PLURNK_SERVICE_EMISSION_ATTEMPTS",
    "PLURNK_SERVICE_EXEC_HOLD_MS",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_WINDOW_SEC",
    "PLURNK_SERVICE_HOST_EFFECT_BURST_RESET_SEC",
    "PLURNK_SERVICE_STREAM_SEGMENT_BYTES",
]);

const EMISSION_HISTORY_MODES = ["none", "latest", "all"] as const;

const parseStrictInteger = (raw: string): number | null => {
    if (!/^-?\d+$/u.test(raw)) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
};

const isFileCreateScope = (value: string): value is FileCreateScope =>
    (FILE_CREATE_SCOPES as readonly string[]).includes(value);

const parseSessionKey = (key: string): SessionConfigKey | null => {
    switch (key) {
        case "PLURNK_MODEL":
        case "PLURNK_MODEL_CHILD":
        case "PLURNK_PERSONA":
        case "PLURNK_PROVIDERS_EFFORT":
        case "PLURNK_SERVICE_PROPOSALS":
        case "PLURNK_SESSION_VISIBILITY":
            return key;
        default:
            return null;
    }
};

const parseProposalPolicy = (value: string): ProposalPolicy | null => {
    switch (value) {
        case "review":
        case "accept":
        case "reject":
            return value;
        default:
            return null;
    }
};

const failConfig = (
    status: 400 | 403,
    code: string,
    detail: string,
    extensions: Readonly<Record<string, unknown>> = {},
): OperationFailureError => new OperationFailureError(
    Results.failure("daemon:config", code, status, detail, {}, { retryable: false, ...extensions }),
);

let cachedProviderCoordinates: ReadonlySet<string> | null = null;
const getProviderCoordinates = (): ReadonlySet<string> => {
    cachedProviderCoordinates ??= new Set(providerCoordinateEnvNames());
    return cachedProviderCoordinates;
};

const isExplicitSecretEligible = (key: string): boolean =>
    !key.startsWith("PLURNK_SERVICE_") && !CEILING_KEYS.has(key);

export default class ConfigPolicy {
    static readonly WORKSPACE_CONFIG_KEYS: ReadonlySet<string> = WORKSPACE_KEYS;
    static readonly SESSION_CONFIG_KEYS: ReadonlySet<SessionConfigKey> = SESSION_KEYS;
    static readonly CEILING_CONFIG_KEYS: ReadonlySet<string> = CEILING_KEYS;

    static isValidKey(key: string): boolean {
        return ENV_NAME.test(key);
    }

    static isWorkspaceKey(
        key: string,
        hostEnv: NodeJS.ProcessEnv = process.env,
        options?: { readonly secret?: boolean },
    ): boolean {
        if (ConfigPolicy.isHostOnly(key)) return false;
        if (WORKSPACE_KEYS.has(key)) return true;
        if (key.startsWith("PLURNK_MODEL_")) return true;
        if (key.startsWith("PLURNK_BASEURL_")) return true;
        if (key.startsWith("PLURNK_PROVIDERS_")) return true;
        if (
            key === "OPENAI_BASE_URL"
            || key === "OPENAI_API_BASE"
            || key === "OLLAMA_BASE_URL"
            || key === "OLLAMA_HOST"
            || (!key.startsWith("PLURNK_") && key.endsWith("_BASE_URL"))
        ) {
            return true;
        }
        if (getProviderCoordinates().has(key)) return true;
        if (OperatorConfig.isSecretKey(key, hostEnv)) return true;
        if (options?.secret === true && isExplicitSecretEligible(key)) return true;
        return false;
    }

    static isSessionKey(key: string): key is SessionConfigKey {
        return (SESSION_KEYS as ReadonlySet<string>).has(key);
    }

    static isCeilingKey(key: string): boolean {
        return CEILING_KEYS.has(key);
    }

    // {§operator-config-precedence} Unconditional hard floor: keys that belong strictly to the host
    // environment or to a Functionality family.
    static classifyHostOnly(key: string): HostOnlyReason | null {
        if (OperatorConfig.isBindTimeKey(key)) return { kind: "bind-time" };
        if (HOST_CONFINEMENT_EXACT.has(key)) return { kind: "confinement" };
        if (
            key.startsWith("PLURNK_PROVIDERS_PUBLIC_ONLY_")
            || key.startsWith("PLURNK_PROVIDERS_HTTPS_ONLY_")
            || key.startsWith("PLURNK_PROVIDERS_HOSTS_")
        ) {
            return { kind: "confinement" };
        }
        if (key.startsWith("PLURNK_PROVIDERS_PROVIDER_") && key.endsWith("_API_KEY_FILE")) {
            return { kind: "confinement" };
        }
        for (const prefix of HOST_CONFINEMENT_PREFIXES) {
            if (key.startsWith(prefix)) return { kind: "confinement" };
        }
        if (key.startsWith("PLURNK_MCP_")) return { kind: "family-managed", family: "mcp" };
        if (key.startsWith("PLURNK_SKILLS_")) return { kind: "family-managed", family: "skills" };
        if (key.startsWith("PLURNK_PERSONAS_")) return { kind: "family-managed", family: "personas" };
        if (key.startsWith("PLURNK_SCHEDULE_")) return { kind: "family-managed", family: "schedule" };
        if (key.startsWith("PLURNK_MEMBERS_") && key !== "PLURNK_MEMBERS_AUTO_ADD") {
            return { kind: "family-managed", family: "members" };
        }
        return null;
    }

    static isHostOnly(key: string): boolean {
        return ConfigPolicy.classifyHostOnly(key) !== null;
    }

    // {§operator-config-precedence} Fail-safe client allowlist parsed from the host baseline's
    // PLURNK_SERVICE_CLIENT_CONFIG. Empty or `none` disables all client config mutations;
    // `!`-prefixed selectors (`!KEY`, `!PREFIX_*`, `!credentials`) deny matching keys regardless of order.
    static isValidAllowlistToken(token: string): boolean {
        return isValidClientConfigSelector(token);
    }

    static parseAllowlist(hostEnv: NodeJS.ProcessEnv = process.env): readonly string[] {
        return parseClientConfigAllowlist(hostEnv.PLURNK_SERVICE_CLIENT_CONFIG);
    }

    static validateAllowlist(hostEnv: NodeJS.ProcessEnv = process.env): void {
        const tokens = ConfigPolicy.parseAllowlist(hostEnv);
        for (const token of tokens) {
            if (!ConfigPolicy.isValidAllowlistToken(token)) {
                throw new ConfigurationError(
                    "PLURNK_SERVICE_CLIENT_CONFIG",
                    `PLURNK_SERVICE_CLIENT_CONFIG contains invalid selector ${JSON.stringify(token)}; expected an environment variable name, trailing-* prefix glob, 'credentials', optional leading '!' exclusion, or 'none'.`,
                );
            }
        }
    }

    static isAllowlistWritable(allowlist: readonly string[]): boolean {
        return isClientConfigAllowlistWritable(allowlist);
    }

    static matchesAllowlist(
        key: string,
        allowlist: readonly string[],
        hostEnv: NodeJS.ProcessEnv = process.env,
        options?: { readonly secret?: boolean },
    ): boolean {
        let credentials: ReadonlySet<string> | null = null;
        return matchesClientConfigAllowlist(key, allowlist, () => {
            if (credentials === null) {
                const next = new Set(ExecEnv.providerCredentialNames(hostEnv));
                if (
                    OperatorConfig.isSecretKey(key, hostEnv)
                    || (options?.secret === true && isExplicitSecretEligible(key))
                ) {
                    next.add(key);
                }
                credentials = next;
            }
            return credentials;
        });
    }

    static #checkBaseEditable(
        key: string,
        scope: ConfigScope,
        hostEnv: NodeJS.ProcessEnv,
        options: { readonly enforceAllowlist?: boolean; readonly secret?: boolean },
    ): ConfigEditDecision {
        if (!ConfigPolicy.isValidKey(key)) {
            return {
                ok: false,
                status: 400,
                code: "config-key-invalid",
                detail: `${JSON.stringify(key)} is not a valid configuration key name.`,
                recovery: "Use an ASCII environment variable identifier (e.g. PLURNK_MODEL).",
                extensions: { key, scope },
            };
        }
        const hostOnly = ConfigPolicy.classifyHostOnly(key);
        if (hostOnly !== null) {
            if (hostOnly.kind === "family-managed") {
                return {
                    ok: false,
                    status: 403,
                    code: "config-family-managed",
                    detail: `${key} belongs to the '${hostOnly.family}' Functionality family and cannot be edited through config.`,
                    recovery: `Manage this definition through service-scope or workspace-scope ${hostOnly.family} settings.`,
                    extensions: { key, scope, family: hostOnly.family },
                };
            }
            return {
                ok: false,
                status: 403,
                code: "config-host-only",
                detail: `${key} is host-only (${hostOnly.kind}) and cannot be changed at ${scope} scope.`,
                recovery: "Configure this key in the host environment or operator .env file.",
                extensions: { key, scope, reason: hostOnly.kind },
            };
        }
        const secret = OperatorConfig.isSecretKey(key, hostEnv)
            || (options.secret === true && isExplicitSecretEligible(key));
        if (scope === "session" && (secret || parseSessionKey(key) === null)) {
            const enforceAllowlist = options.enforceAllowlist ?? true;
            if (enforceAllowlist) {
                const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
                if (!ConfigPolicy.matchesAllowlist(key, allowlist, hostEnv, { secret })) {
                    return {
                        ok: false,
                        status: 403,
                        code: "config-not-allowed",
                        detail: `${key} is not admitted by PLURNK_SERVICE_CLIENT_CONFIG.`,
                        recovery: "Add this key or prefix to PLURNK_SERVICE_CLIENT_CONFIG in the host configuration, or edit it on the host.",
                        extensions: { key, scope },
                    };
                }
            }
            return ConfigPolicy.#sessionScopeUnsupported(key, hostEnv, secret);
        }
        const enforceAllowlist = options.enforceAllowlist ?? true;
        if (enforceAllowlist) {
            const allowlist = ConfigPolicy.parseAllowlist(hostEnv);
            if (!ConfigPolicy.matchesAllowlist(key, allowlist, hostEnv, { secret })) {
                return {
                    ok: false,
                    status: 403,
                    code: "config-not-allowed",
                    detail: `${key} is not admitted by PLURNK_SERVICE_CLIENT_CONFIG.`,
                    recovery: "Add this key or prefix to PLURNK_SERVICE_CLIENT_CONFIG in the host configuration, or edit it on the host.",
                    extensions: { key, scope },
                };
            }
        }
        return { ok: true, secret };
    }

    static #sessionScopeUnsupported(
        key: string,
        hostEnv: NodeJS.ProcessEnv,
        secret = false,
    ): Extract<ConfigEditDecision, { readonly ok: false }> {
        return {
            ok: false,
            status: 400,
            code: "config-scope-unsupported",
            detail: `${key} has no session scope.`,
            recovery: ConfigPolicy.isWorkspaceKey(key, hostEnv, { secret })
                ? "Set this key at workspace or service scope."
                : "Set this key at service scope.",
            extensions: { key, scope: "session", sessionKeys: [...SESSION_KEYS] },
        };
    }

    static checkEditable(
        key: string,
        scope: ConfigScope,
        hostEnv: NodeJS.ProcessEnv = process.env,
        options: { readonly enforceAllowlist?: boolean; readonly secret?: boolean } = {},
    ): ConfigEditDecision {
        const base = ConfigPolicy.#checkBaseEditable(key, scope, hostEnv, options);
        if (!base.ok) return base;
        if (scope === "workspace" && !ConfigPolicy.isWorkspaceKey(key, hostEnv, { secret: base.secret })) {
            return {
                ok: false,
                status: 400,
                code: "config-scope-unsupported",
                detail: `${key} is a daemon-wide configuration key and has no workspace scope.`,
                recovery: "Set this key at service scope.",
                extensions: { key, scope, workspaceKeys: [...WORKSPACE_KEYS] },
            };
        }
        if (scope === "session" && parseSessionKey(key) === null) {
            return ConfigPolicy.#sessionScopeUnsupported(key, hostEnv, base.secret);
        }
        return base;
    }

    static assertEditable(
        key: string,
        scope: ConfigScope,
        hostEnv: NodeJS.ProcessEnv = process.env,
        options: { readonly enforceAllowlist?: boolean; readonly secret?: boolean } = {},
    ): { readonly secret: boolean } {
        const decision = ConfigPolicy.checkEditable(key, scope, hostEnv, options);
        if (!decision.ok) {
            throw failConfig(decision.status, decision.code, decision.detail, {
                ...(decision.recovery === undefined ? {} : { recovery: decision.recovery }),
                ...decision.extensions,
            });
        }
        return { secret: decision.secret };
    }

    static assertSessionEditable(
        key: string,
        hostEnv: NodeJS.ProcessEnv = process.env,
        options: { readonly enforceAllowlist?: boolean } = {},
    ): SessionConfigKey {
        const base = ConfigPolicy.#checkBaseEditable(key, "session", hostEnv, options);
        if (!base.ok) {
            throw failConfig(base.status, base.code, base.detail, {
                ...(base.recovery === undefined ? {} : { recovery: base.recovery }),
                ...base.extensions,
            });
        }
        const sessionKey = parseSessionKey(key);
        if (sessionKey === null) {
            const refused = ConfigPolicy.#sessionScopeUnsupported(key, hostEnv);
            throw failConfig(refused.status, refused.code, refused.detail, {
                ...(refused.recovery === undefined ? {} : { recovery: refused.recovery }),
                ...refused.extensions,
            });
        }
        return sessionKey;
    }

    static validateProposalPolicy(value: string): ProposalPolicy {
        const policy = parseProposalPolicy(value);
        if (policy === null) {
            throw failConfig(
                400,
                "config-value-invalid",
                `PLURNK_SERVICE_PROPOSALS must be one of ${PROPOSAL_POLICIES.join(", ")}; got ${JSON.stringify(value)}.`,
                { key: "PLURNK_SERVICE_PROPOSALS", allowedValues: [...PROPOSAL_POLICIES] },
            );
        }
        return policy;
    }

    static validateSessionVisibility(value: string): SessionVisibility {
        if (!isSessionVisibility(value)) {
            throw failConfig(
                400,
                "config-value-invalid",
                `PLURNK_SESSION_VISIBILITY must be one of ${SESSION_VISIBILITIES.join(", ")}; got ${JSON.stringify(value)}.`,
                { key: "PLURNK_SESSION_VISIBILITY", allowedValues: [...SESSION_VISIBILITIES] },
            );
        }
        return value;
    }

    // {§operator-config-precedence} Validate typed knob values at write time so invalid settings are
    // refused immediately rather than deferred to the next turn.
    static validateValue(key: string, value: unknown): string {
        if (typeof value !== "string") {
            throw failConfig(400, "config-value-invalid", `${key} value must be a string.`, { key });
        }
        if (value.includes("\0") || !value.isWellFormed()) {
            throw failConfig(400, "config-value-invalid", `${key} contains invalid control or unpaired surrogate characters.`, { key });
        }
        if (BOOLEAN_FLAG_KEYS.has(key)) {
            if (value !== "0" && value !== "1") {
                throw failConfig(400, "config-value-invalid", `${key} must be '0' or '1'; got ${JSON.stringify(value)}.`, { key });
            }
            return value;
        }
        if (SCOPE_KEYS.has(key)) {
            if (!isFileCreateScope(value)) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be one of ${FILE_CREATE_SCOPES.join(", ")}; got ${JSON.stringify(value)}.`,
                    { key, allowedValues: [...FILE_CREATE_SCOPES] },
                );
            }
            return value;
        }
        if (key === "PLURNK_SERVICE_PROPOSALS") {
            return ConfigPolicy.validateProposalPolicy(value);
        }
        if (key === "PLURNK_SERVICE_ROOTS") {
            try {
                const parsed = parseAgentRootScopesCsv(value);
                return AGENT_ROOT_SCOPES.filter((scope) => parsed.has(scope)).join(",");
            } catch (cause) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    cause instanceof Error ? cause.message : `PLURNK_SERVICE_ROOTS must be a comma-separated subset of ${AGENT_ROOT_SCOPES.join(", ")}.`,
                    { key: "PLURNK_SERVICE_ROOTS", allowedValues: [...AGENT_ROOT_SCOPES] },
                );
            }
        }
        if (key === "PLURNK_SESSION_VISIBILITY") {
            return ConfigPolicy.validateSessionVisibility(value);
        }
        if (key === "PLURNK_ACTORS_POLICY") {
            if (value !== "" && value !== "open" && value !== "closed") {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `PLURNK_ACTORS_POLICY must be empty, 'open', or 'closed'; got ${JSON.stringify(value)}.`,
                    { key: "PLURNK_ACTORS_POLICY", allowedValues: ["", "open", "closed"] },
                );
            }
            return value;
        }
        if (key === "PLURNK_PERSONA") {
            if (value.length === 0) return value;
            if (!SKILL_NAME.test(value)) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be empty or a valid persona name (lowercase alphanumeric and single hyphens, 1..64 chars); got ${JSON.stringify(value)}.`,
                    { key },
                );
            }
            return value;
        }
        if (key === "PLURNK_PROVIDERS_EFFORT") {
            if (!(EFFORTS as readonly string[]).includes(value)) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be one of ${EFFORTS.join(", ")}; got ${JSON.stringify(value)}.`,
                    { key, allowedValues: [...EFFORTS] },
                );
            }
            return value;
        }
        if (key === "PLURNK_SERVICE_EMISSION_HISTORY") {
            if (!(EMISSION_HISTORY_MODES as readonly string[]).includes(value)) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be one of ${EMISSION_HISTORY_MODES.join(", ")}; got ${JSON.stringify(value)}.`,
                    { key, allowedValues: [...EMISSION_HISTORY_MODES] },
                );
            }
            return value;
        }
        if (INTEGER_MIN_MINUS_ONE_KEYS.has(key)) {
            const parsed = parseStrictInteger(value);
            if (parsed === null || parsed < -1) {
                throw failConfig(400, "config-value-invalid", `${key} must be an integer >= -1; got ${JSON.stringify(value)}.`, { key });
            }
            return String(parsed);
        }
        if (INTEGER_MIN_ZERO_KEYS.has(key)) {
            const parsed = parseStrictInteger(value);
            if (parsed === null || parsed < 0) {
                throw failConfig(400, "config-value-invalid", `${key} must be a non-negative integer; got ${JSON.stringify(value)}.`, { key });
            }
            return String(parsed);
        }
        if (INTEGER_MIN_ONE_KEYS.has(key)) {
            const parsed = parseStrictInteger(value);
            if (parsed === null || parsed < 1) {
                throw failConfig(400, "config-value-invalid", `${key} must be a positive integer; got ${JSON.stringify(value)}.`, { key });
            }
            return String(parsed);
        }
        if (key === "PLURNK_SERVICE_PROPOSAL_TIMEOUT_MS") {
            if (value.length === 0) return value;
            const parsed = Number(value);
            if (!Number.isFinite(parsed) || parsed <= 0) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be empty or a positive finite number of milliseconds; got ${JSON.stringify(value)}.`,
                    { key },
                );
            }
            return value;
        }
        if (
            key === "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES"
            || key === "PLURNK_SERVICE_FILE_MATERIALIZE_MAX_BYTES"
            || key === "PLURNK_SERVICE_FILE_UPLOAD_MAX_BYTES"
            || key === "PLURNK_SERVICE_FILE_EDIT_MAX_BYTES"
            || key === "PLURNK_SERVICE_RETAIN_STREAM_BYTES"
        ) {
            const parsed = parseStrictInteger(value);
            if (parsed === null || (parsed !== -1 && parsed < 1)) {
                throw failConfig(400, "config-value-invalid", `${key} must be -1 or a positive integer byte count; got ${JSON.stringify(value)}.`, { key });
            }
            return String(parsed);
        }
        if (key === "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX" || key === "PLURNK_SERVICE_READ_MAX_TOKENS") {
            const parsed = parseStrictInteger(value);
            if (parsed === null || (parsed !== -1 && parsed < 1)) {
                throw failConfig(400, "config-value-invalid", `${key} must be -1 or a positive integer; got ${JSON.stringify(value)}.`, { key });
            }
            return String(parsed);
        }
        if (key === "PLURNK_SERVICE_BUDGET_PRESSURE" || key === "PLURNK_SERVICE_STORAGE_PRESSURE") {
            if (!/^(?:100|[1-9]?\d)%$/u.test(value)) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be a percentage between 0% and 100%; got ${JSON.stringify(value)}.`,
                    { key },
                );
            }
            return value;
        }
        if (key === "PLURNK_SERVICE_USAGE_DAYS") {
            const parsed = parseStrictInteger(value);
            if (parsed === null || parsed < 1 || parsed > 366) {
                throw failConfig(
                    400,
                    "config-value-invalid",
                    `${key} must be an integer between 1 and 366; got ${JSON.stringify(value)}.`,
                    { key },
                );
            }
            return String(parsed);
        }
        return value;
    }

    // {§operator-config-precedence} {§operator-config-workspace-settings}
    // Compose outer and inner values for one key. Ceiling keys strictly narrow (most-restrictive-wins);
    // ordinary choice/definition keys let the inner tier override.
    static composeCeiling(key: string, outerValue: string | undefined, innerValue: string): string {
        if (outerValue === undefined) return innerValue;
        switch (key) {
            case "PLURNK_SERVICE_GIT_ALLOWED":
            case "PLURNK_MEMBERS_AUTO_ADD":
                return outerValue === "0" || innerValue === "0" ? "0" : innerValue;
            case "PLURNK_SERVICE_FILE_CREATE_SCOPE":
                return isFileCreateScope(outerValue) && isFileCreateScope(innerValue)
                    ? FileCreationPolicy.effective(outerValue, innerValue)
                    : outerValue;
            case "PLURNK_SERVICE_ROOTS":
                return composeAgentRootsCeiling(outerValue, innerValue);
            case "PLURNK_SERVICE_MAX_COMMANDS":
            case "PLURNK_SERVICE_MAX_TURNS":
            case "PLURNK_SERVICE_READ_MAX_TOKENS":
            case "PLURNK_SERVICE_WORKSPACE_QUOTA_BYTES":
            case "PLURNK_SERVICE_HOST_EFFECT_BURST_MAX": {
                const outer = parseStrictInteger(outerValue);
                const inner = parseStrictInteger(innerValue);
                if (outer === null) return innerValue;
                if (inner === null) return outerValue;
                const outerCap = outer < 0 ? Number.POSITIVE_INFINITY : outer;
                const innerCap = inner < 0 ? Number.POSITIVE_INFINITY : inner;
                const effective = Math.min(outerCap, innerCap);
                return Number.isFinite(effective) ? String(effective) : "-1";
            }
            default:
                return innerValue;
        }
    }
}
