// {§http-host-policy} — WebFetcher's initial byte target and every
// redirect hop must satisfy scheme policy (`HTTPS_ONLY`), operator host
// policy (`HOSTS`), and (when enabled) public-address SSRF checks with
// dial-time DNS lookup pinning.

import {
    GuardBlockedError,
    Knob,
    isPublicAddress,
    isPublicUrl,
    matchesHostPatterns,
    outboundFetch,
    parseHostPatterns,
} from "@plurnk/plurnk-meta";

export { GuardBlockedError };

export class HttpsOnlyBlockedError extends GuardBlockedError {
    constructor(url: string) {
        super(url);
        this.name = "HttpsOnlyBlockedError";
    }
}

// {§http-host-policy} — the operator may confine every web acquisition to named hosts. Unset (or
// empty) admits every host, as before; a JSON array admits exactly its members: `"example.com"`
// names that host, `"*.example.com"` any subdomain of it, and `[]` names none.
const HOSTS_ENV = "PLURNK_SCHEMES_HTTP_HOSTS";

export class HostPolicy {
    static patterns(env: NodeJS.ProcessEnv = process.env): readonly string[] | null {
        return parseHostPatterns(env[HOSTS_ENV], HOSTS_ENV);
    }

    static permits(raw: string, env: NodeJS.ProcessEnv = process.env): boolean {
        return matchesHostPatterns(raw, HostPolicy.patterns(env));
    }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = new Set(["content-encoding", "content-language", "content-location", "content-type"]);
const AUTHORIZATION_HEADERS = new Set(["authorization"]);

const withoutHeaders = (
    headers: ReadonlyArray<readonly [string, string]>,
    names: ReadonlySet<string>,
): Array<[string, string]> => headers
    .filter(([name]) => !names.has(name.toLowerCase()))
    .map(([name, value]) => [name, value]);

export interface GuardFetchOptions {
    readonly publicOnly?: boolean;
}

export default class Guard {
    static isPublicAddress(ip: string): boolean {
        return isPublicAddress(ip);
    }

    static isPublicUrl(raw: string): Promise<boolean> {
        return isPublicUrl(raw);
    }

    // Automatic and policy-enforced fetch: re-check every hop, follow up to PLURNK_SCHEMES_HTTP_REDIRECTS
    // manually (floor-set knob — unset crashes). Method, body, body headers, and
    // cross-origin Authorization follow WHATWG HTTP-redirect fetch.
    static async fetch(
        raw: string,
        init: { method: string; body: string | undefined; headers: ReadonlyArray<readonly [string, string]> },
        signal: AbortSignal,
        options?: GuardFetchOptions,
    ): Promise<Response> {
        let target = raw;
        let method = init.method;
        let body = init.body;
        let headers = init.headers.map(([name, value]): [string, string] => [name, value]);
        let hops = Knob.integer("PLURNK_SCHEMES_HTTP_REDIRECTS", 0);
        const publicOnly = options?.publicOnly ?? true;
        const httpsOnly = Knob.flag("PLURNK_SCHEMES_HTTP_HTTPS_ONLY");
        while (true) {
            let current: URL;
            try { current = new URL(target); } catch { throw new GuardBlockedError(target); }
            if (!["http:", "https:"].includes(current.protocol)) {
                throw new GuardBlockedError(current.href);
            }
            if (httpsOnly && current.protocol !== "https:") {
                throw new HttpsOnlyBlockedError(current.href);
            }
            if (!HostPolicy.permits(current.href)) {
                throw new GuardBlockedError(current.href);
            }
            if (publicOnly && !(await Guard.isPublicUrl(current.href))) {
                throw new GuardBlockedError(current.href);
            }
            const response = await outboundFetch(current.href, {
                method,
                body,
                headers,
                signal,
                redirect: "manual",
                ...(publicOnly ? { publicOnly: true } : {}),
            });
            if (!REDIRECT_STATUSES.has(response.status)) return response;
            const location = response.headers.get("location");
            if (location === null || hops <= 0) return response;
            await response.body?.cancel();
            hops -= 1;
            const next = new URL(location, current);
            if (((response.status === 301 || response.status === 302) && method === "POST")
                || (response.status === 303 && method !== "GET" && method !== "HEAD")) {
                method = "GET";
                body = undefined;
                headers = withoutHeaders(headers, BODY_HEADERS);
            }
            if (current.origin !== next.origin) headers = withoutHeaders(headers, AUTHORIZATION_HEADERS);
            target = next.href;
        }
    }
}
