// {§contract-representations} {§operator-config-precedence}
// Pure client configuration allowlist grammar (`PLURNK_SERVICE_CLIENT_CONFIG`) shared by daemon and hosts.

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const ALLOWLIST_PREFIX_PATTERN = /^(?:[A-Za-z_][A-Za-z0-9_]*)?\*$/u;

const isValidSelectorPattern = (pattern: string): boolean => {
    if (pattern.length === 0) return false;
    if (pattern.toLowerCase() === "credentials") return true;
    if (ALLOWLIST_PREFIX_PATTERN.test(pattern)) return true;
    return ENV_NAME.test(pattern) && pattern.toLowerCase() !== "none";
};

const matchesSelectorPattern = (
    key: string,
    pattern: string,
    getCredentials: () => ReadonlySet<string>,
    caseInsensitive = false,
): boolean => {
    if (!isValidSelectorPattern(pattern)) return false;
    if (pattern.toLowerCase() === "credentials") {
        if (!caseInsensitive) return getCredentials().has(key);
        const upperKey = key.toUpperCase();
        for (const cred of getCredentials()) {
            if (cred.toUpperCase() === upperKey) return true;
        }
        return false;
    }
    const lhs = caseInsensitive ? key.toUpperCase() : key;
    const rhs = caseInsensitive ? pattern.toUpperCase() : pattern;
    if (rhs.endsWith("*")) {
        return lhs.startsWith(rhs.slice(0, -1));
    }
    return lhs === rhs;
};

export const isValidClientConfigSelector = (token: string): boolean => {
    const trimmed = token.trim();
    if (trimmed.length === 0) return false;
    const pattern = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
    return isValidSelectorPattern(pattern);
};

export const parseClientConfigAllowlist = (raw: string | undefined): readonly string[] => {
    if (raw === undefined) return [];
    const tokens = raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    if (tokens.length === 0) return [];
    if (tokens.length === 1 && tokens[0]?.toLowerCase() === "none") return [];
    return tokens;
};

export const isClientConfigAllowlistWritable = (allowlist: readonly string[]): boolean => {
    if (allowlist.length === 0) return false;
    if (allowlist.some((token) => !isValidClientConfigSelector(token))) return false;
    if (allowlist.some((token) => token.trim() === "!*")) return false;
    return allowlist.some((token) => !token.trim().startsWith("!"));
};

export const matchesClientConfigAllowlist = (
    key: string,
    allowlist: readonly string[],
    credentialKeys: ReadonlySet<string> | (() => ReadonlySet<string>) = new Set(),
): boolean => {
    if (allowlist.length === 0) return false;
    if (allowlist.some((token) => !isValidClientConfigSelector(token))) return false;
    const getCredentials = typeof credentialKeys === "function" ? credentialKeys : () => credentialKeys;
    let matchedPositive = false;
    for (const rawSelector of allowlist) {
        const selector = rawSelector.trim();
        if (selector.startsWith("!")) {
            if (matchesSelectorPattern(key, selector.slice(1), getCredentials, true)) {
                return false;
            }
            continue;
        }
        if (!matchedPositive && matchesSelectorPattern(key, selector, getCredentials)) {
            matchedPositive = true;
        }
    }
    return matchedPositive;
};
