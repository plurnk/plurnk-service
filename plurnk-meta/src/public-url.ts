// {§ambient-http-transport} — canonical public-address SSRF guard, dial-time DNS
// lookup pinning, and host-pattern matching shared across outbound HTTP,
// WebSocket, MCP, and Skills transports.

import dnsCb from "node:dns";
import dns from "node:dns/promises";
import net from "node:net";
import ConfigurationError from "./ConfigurationError.ts";

const BLOCKED = new net.BlockList();
for (const [network, prefix] of [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.88.99.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
] as const) BLOCKED.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [
    ["2001::", 23],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["3fff::", 20],
] as const) BLOCKED.addSubnet(network, prefix, "ipv6");

const IPV4_MAPPED = new net.BlockList();
IPV4_MAPPED.addSubnet("0.0.0.0", 0, "ipv4");
const GLOBAL_IPV6 = new net.BlockList();
GLOBAL_IPV6.addSubnet("2000::", 3, "ipv6");

const HTTP_PROTOCOLS: readonly string[] = ["http:", "https:"];

const safeUrl = (raw: string): string => {
    try {
        const url = new URL(raw);
        url.username = "";
        url.password = "";
        return url.href;
    } catch {
        return raw;
    }
};

export interface PublicUrlOptions {
    readonly protocols?: readonly string[];
}

// A target (or redirect hop) rejected by the public-address SSRF guard.
export class GuardBlockedError extends Error {
    readonly url: string;
    constructor(url: string) {
        const sanitized = safeUrl(url);
        super(`Public URL guard: ${sanitized} is not a public target`);
        this.name = "GuardBlockedError";
        this.url = sanitized;
    }
}

// Static protocol ranges, not operator policy. IPv4-mapped IPv6 is checked
// against the same v4 block list after WHATWG URL canonicalization.
export const isPublicAddress = (ip: string): boolean => {
    const family = net.isIP(ip);
    if (family === 0) return false;
    if (family === 4) return !BLOCKED.check(ip, "ipv4");
    if (IPV4_MAPPED.check(ip, "ipv6")) return !BLOCKED.check(ip, "ipv6");
    return GLOBAL_IPV6.check(ip, "ipv6") && !BLOCKED.check(ip, "ipv6");
};

// Credential-free permitted protocol, no localhost, and EVERY resolved address
// public. An IP literal skips DNS; a hostname resolves and every A/AAAA must be public.
export const isPublicUrl = async (raw: string, options: PublicUrlOptions = {}): Promise<boolean> => {
    let url: URL;
    try { url = new URL(raw); } catch { return false; }
    const protocols = options.protocols ?? HTTP_PROTOCOLS;
    if (!protocols.includes(url.protocol)) return false;
    if (url.username !== "" || url.password !== "") return false;
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost")) return false;
    if (net.isIP(host)) return isPublicAddress(host);
    try {
        const addrs = await dns.lookup(host, { all: true });
        return addrs.length > 0 && addrs.every(({ address }) => isPublicAddress(address));
    } catch {
        return false;
    }
};

export type DnsAllResolver = (
    hostname: string,
    options: dnsCb.LookupAllOptions,
    callback: (err: NodeJS.ErrnoException | null, addresses: dnsCb.LookupAddress[]) => void,
) => void;

const defaultDnsResolver: DnsAllResolver = (hostname, options, callback) => {
    dnsCb.lookup(hostname, options, callback);
};

// Dial-time net.LookupFunction that verifies every resolved IP with isPublicAddress
// immediately before TCP socket connect, closing DNS-rebinding TOCTOU windows.
export const createPublicLookup = (resolver: DnsAllResolver = defaultDnsResolver): net.LookupFunction => (
    hostname,
    options,
    callback,
) => {
    const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const targetHref = normalized.includes(":") ? `http://[${normalized}]/` : `http://${normalized}/`;
    const wantAll = typeof options === "object" && options !== null && options.all === true;
    const familyOpt = typeof options === "number"
        ? options
        : typeof options === "object" && options !== null && typeof options.family === "number"
            ? options.family
            : 0;
    const hintsOpt = typeof options === "object" && options !== null ? options.hints : undefined;

    const finishSingleOrAll = (entries: dnsCb.LookupAddress[]): void => {
        if (wantAll) {
            (callback as (err: NodeJS.ErrnoException | null, addresses: dnsCb.LookupAddress[]) => void)(null, entries);
            return;
        }
        const first = entries[0];
        callback(null, first.address, first.family);
    };

    if (normalized === "localhost" || normalized.endsWith(".localhost")) {
        callback(new GuardBlockedError(targetHref), "", 0);
        return;
    }
    const literalFamily = net.isIP(normalized);
    if (literalFamily !== 0) {
        if (!isPublicAddress(normalized)) {
            callback(new GuardBlockedError(targetHref), "", 0);
            return;
        }
        finishSingleOrAll([{ address: normalized, family: literalFamily }]);
        return;
    }

    resolver(
        normalized,
        { all: true, family: familyOpt, ...(hintsOpt === undefined ? {} : { hints: hintsOpt }) },
        (err, addresses) => {
            if (err !== null) {
                callback(err, "", 0);
                return;
            }
            if (!Array.isArray(addresses) || addresses.length === 0 || !addresses.every((item) => isPublicAddress(item.address))) {
                callback(new GuardBlockedError(targetHref), "", 0);
                return;
            }
            finishSingleOrAll(addresses);
        },
    );
};

// Shared JSON host-pattern parser (`null` when unset/empty = every host; JSON array of
// `"example.com"` or `"*.example.com"` or `[]` = none).
export const parseHostPatterns = (raw: string | undefined, envKey: string): readonly string[] | null => {
    if (raw === undefined || raw.trim() === "") return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        throw new ConfigurationError(envKey, `${envKey} must be a JSON array of host names`, { cause });
    }
    if (!Array.isArray(parsed) || !parsed.every((host) => typeof host === "string" && host.trim().length > 0)) {
        throw new ConfigurationError(envKey, `${envKey} must be a JSON array of host names`);
    }
    return parsed.map((host: string) => host.trim().toLowerCase());
};

export const matchesHostPatterns = (rawUrl: string, patterns: readonly string[] | null): boolean => {
    if (patterns === null) return true;
    let host: string;
    try {
        host = new URL(rawUrl).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    } catch {
        return false;
    }
    return patterns.some((pattern) => (pattern.startsWith("*.")
        ? host.endsWith(pattern.slice(1))
        : host === pattern));
};
