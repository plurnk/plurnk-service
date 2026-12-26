// {§ambient-http-transport} — outbound HTTP and TLS honor the OS system certificate store
// (`tls.getCACertificates("system")`, opt-out via `NODE_USE_SYSTEM_CA=0`), `NODE_EXTRA_CA_CERTS`,
// standard ambient proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, both cases),
// dial-time SSRF DNS-pinning (`publicOnly`), and streaming response byte bounds.

import { readFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import tls from "node:tls";
import { Agent } from "undici";
import { GuardBlockedError, createPublicLookup } from "./public-url.ts";

type LooseRequestInit = Omit<RequestInit, "dispatcher"> & { dispatcher?: unknown };

const PEM_CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/gu;

const deduplicatePems = (certs: readonly string[]): readonly string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const cert of certs) {
        const key = cert.replace(/\s+/gu, "");
        if (!seen.has(key)) {
            seen.add(key);
            out.push(cert);
        }
    }
    return out;
};

let bundledCerts: readonly string[] | null = null;
let systemCombinedCerts: readonly string[] | null = null;

const getBaseCerts = (useSystemCa: boolean): readonly string[] => {
    bundledCerts ??= deduplicatePems(tls.getCACertificates("bundled"));
    if (!useSystemCa) return bundledCerts;
    systemCombinedCerts ??= deduplicatePems([...bundledCerts, ...tls.getCACertificates("system")]);
    return systemCombinedCerts;
};

let lastCaKey = "";
let lastProxyKey = "";
let restoreProxy: (() => void) | null = null;

export const syncAmbientHttp = (env: Record<string, string | undefined> = process.env): void => {
    const useSystemCa = (env.NODE_USE_SYSTEM_CA ?? "").trim() !== "0";
    const caPath = (env.NODE_EXTRA_CA_CERTS ?? "").trim();
    const caKey = `${useSystemCa ? "1" : "0"}\0${caPath}`;
    if (caKey !== lastCaKey) {
        const base = getBaseCerts(useSystemCa);
        if (caPath === "") {
            tls.setDefaultCACertificates(base);
        } else {
            const pem = readFileSync(caPath, "utf8");
            const extra = pem.match(PEM_CERTIFICATE) ?? [];
            tls.setDefaultCACertificates(deduplicatePems([...base, ...extra]));
        }
        lastCaKey = caKey;
    }
    const httpProxyUrl = (env.http_proxy ?? env.HTTP_PROXY ?? "").trim();
    const httpsProxyUrl = (env.https_proxy ?? env.HTTPS_PROXY ?? "").trim();
    const noProxyList = (env.no_proxy ?? env.NO_PROXY ?? "").trim();
    const proxyKey = httpProxyUrl === "" && httpsProxyUrl === ""
        ? ""
        : `${caKey}\0${httpProxyUrl}\0${httpsProxyUrl}\0${noProxyList}`;
    if (proxyKey !== lastProxyKey) {
        restoreProxy?.();
        restoreProxy = proxyKey === "" ? null : http.setGlobalProxyFromEnv(env);
        lastProxyKey = proxyKey;
    }
};

const defaultPortForProtocol = (protocol: string): number => {
    if (protocol === "https:" || protocol === "wss:") return 443;
    if (protocol === "http:" || protocol === "ws:") return 80;
    return 0;
};

// Matches Undici EnvHttpProxyAgent's proxy selection (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`)
// so proxied requests continue dialing the operator's proxy while direct connections pin DNS locally.
export const shouldUseAmbientProxy = (
    rawUrl: string,
    env: Record<string, string | undefined> = process.env,
): boolean => {
    let url: URL;
    try {
        url = new URL(rawUrl);
    } catch {
        return false;
    }
    const httpProxy = (env.http_proxy ?? env.HTTP_PROXY ?? "").trim();
    const httpsProxy = (env.https_proxy ?? env.HTTPS_PROXY ?? "").trim();
    const isSecure = url.protocol === "https:" || url.protocol === "wss:";
    const activeProxy = isSecure ? (httpsProxy || httpProxy) : httpProxy;
    if (activeProxy === "") return false;

    const noProxyRaw = (env.no_proxy ?? env.NO_PROXY ?? "").trim();
    if (noProxyRaw === "") return true;
    if (noProxyRaw === "*") return false;

    const hostname = url.host.replace(/:\d*$/u, "").toLowerCase();
    const port = Number.parseInt(url.port, 10) || defaultPortForProtocol(url.protocol);
    for (const token of noProxyRaw.split(/[,\s]+/u)) {
        if (token === "") continue;
        const parsed = /^(.+):(\d+)$/u.exec(token);
        const entryHost = (parsed !== null ? parsed[1] : token).replace(/^\*?\./u, "").toLowerCase();
        const entryPort = parsed !== null ? Number.parseInt(parsed[2], 10) : 0;
        if (entryPort !== 0 && entryPort !== port) continue;
        if (hostname === entryHost || hostname.endsWith(`.${entryHost}`)) {
            return false;
        }
    }
    return true;
};

let sharedPublicDispatcher: Agent | null = null;

const getPublicOnlyAgent = (): Agent => {
    sharedPublicDispatcher ??= new Agent({
        connect: {
            lookup: createPublicLookup(),
        },
    });
    return sharedPublicDispatcher;
};

const findGuardBlockedCause = (error: unknown): GuardBlockedError | null => {
    let current: unknown = error;
    const seen = new Set<unknown>();
    while (current !== null && typeof current === "object" && !seen.has(current)) {
        seen.add(current);
        if (current instanceof GuardBlockedError) return current;
        current = (current as { cause?: unknown }).cause;
    }
    return null;
};

const resolveInputHref = (input: string | URL | Request): string => {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
};

export interface OutboundRequestInit extends RequestInit {
    readonly publicOnly?: boolean;
    readonly lookup?: net.LookupFunction;
}

export const outboundFetch = async (
    input: string | URL | Request,
    init?: OutboundRequestInit,
): Promise<Response> => {
    syncAmbientHttp();
    if (init === undefined) {
        return await globalThis.fetch(input);
    }
    const { publicOnly, lookup, ...rest } = init;
    const targetHref = resolveInputHref(input);
    let customAgent: Agent | null = null;
    let fetchInit: LooseRequestInit = rest;

    if (lookup !== undefined) {
        customAgent = new Agent({ connect: { lookup } });
        fetchInit = { ...rest, dispatcher: customAgent };
    } else if (publicOnly === true && !shouldUseAmbientProxy(targetHref)) {
        fetchInit = { ...rest, dispatcher: getPublicOnlyAgent() };
    }

    try {
        return await Reflect.apply(globalThis.fetch, globalThis, [input, fetchInit]);
    } catch (error) {
        const guardBlocked = findGuardBlockedCause(error);
        if (guardBlocked !== null) throw guardBlocked;
        throw error;
    } finally {
        if (customAgent !== null) {
            await customAgent.close().catch(() => undefined);
        }
    }
};

const isHeaderTupleList = (
    headers: ReadonlyArray<readonly [string, string]> | Readonly<Record<string, string>>,
): headers is ReadonlyArray<readonly [string, string]> => Array.isArray(headers);

const normalizeWebSocketHeaders = (
    headers: ReadonlyArray<readonly [string, string]> | Readonly<Record<string, string>>,
): Record<string, string> => {
    if (!isHeaderTupleList(headers)) return { ...headers };
    const merged: Record<string, string> = {};
    const canonicalKey = new Map<string, string>();
    for (const [name, value] of headers) {
        const lower = name.toLowerCase();
        const existingKey = canonicalKey.get(lower);
        if (existingKey === undefined) {
            canonicalKey.set(lower, name);
            merged[name] = value;
        } else {
            merged[existingKey] = `${merged[existingKey]}, ${value}`;
        }
    }
    return merged;
};

export const outboundWebSocket = (
    url: string | URL,
    options?: {
        readonly publicOnly?: boolean;
        readonly headers?: ReadonlyArray<readonly [string, string]> | Readonly<Record<string, string>>;
    },
): WebSocket => {
    syncAmbientHttp();
    const href = typeof url === "string" ? url : url.href;
    const usePublicAgent = options?.publicOnly === true && !shouldUseAmbientProxy(href);
    const wsOptions: Record<string, unknown> = {};
    if (usePublicAgent) {
        wsOptions.dispatcher = getPublicOnlyAgent();
    }
    if (options?.headers !== undefined) {
        const normalized = normalizeWebSocketHeaders(options.headers);
        if (Object.keys(normalized).length > 0) {
            wsOptions.headers = normalized;
        }
    }
    if (Object.keys(wsOptions).length > 0) {
        const args: readonly unknown[] = [url, wsOptions];
        const constructed: unknown = Reflect.construct(globalThis.WebSocket, args);
        if (!(constructed instanceof globalThis.WebSocket)) {
            throw new TypeError("WebSocket construction failed.");
        }
        return constructed;
    }
    return new globalThis.WebSocket(url);
};

export class ResponseTooLargeError extends Error {
    readonly url: string;
    readonly maximumBytes: number;
    readonly observedBytes: number;

    constructor(url: string, maximumBytes: number, observedBytes: number) {
        super(`Response from ${url} exceeded the ${maximumBytes}-byte limit (${observedBytes} bytes observed).`);
        this.name = "ResponseTooLargeError";
        this.url = url;
        this.maximumBytes = maximumBytes;
        this.observedBytes = observedBytes;
    }
}

export const limitResponseBytes = (
    response: Response,
    maximumBytes: number,
    fallbackUrl = "",
): Response => {
    if (maximumBytes < 0 || response.body === null) return response;
    const targetUrl = response.url !== "" ? response.url : fallbackUrl;
    let observedBytes = 0;
    const limiter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            observedBytes += chunk.byteLength;
            if (observedBytes > maximumBytes) {
                controller.error(new ResponseTooLargeError(targetUrl, maximumBytes, observedBytes));
                return;
            }
            controller.enqueue(chunk);
        },
    });
    const boundedBody = response.body.pipeThrough(limiter);
    const wrapped = new Response(boundedBody, {
        headers: response.headers,
    });
    Object.defineProperties(wrapped, {
        status: { value: response.status, configurable: true, enumerable: true },
        statusText: { value: response.statusText, configurable: true, enumerable: true },
        ok: { value: response.ok, configurable: true, enumerable: true },
        redirected: { value: response.redirected, configurable: true, enumerable: true },
        type: { value: response.type, configurable: true, enumerable: true },
        url: { value: response.url, configurable: true, enumerable: true },
    });
    return wrapped;
};
