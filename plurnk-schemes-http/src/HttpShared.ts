import { createParser, type ParseError } from "eventsource-parser";
import {
    ConfigurationError,
    ErrorDetail,
    Knob,
    ResponseTooLargeError,
    type GuardBlockedError,
} from "@plurnk/plurnk-meta";
import {
    NetworkAddress,
    ProjectionInputLimitError,
    Results,
    type ChannelProducerResult,
    type EntryData,
    type PassthroughResult,
    type SchemeResult,
    type StreamSubscription,
    type UrlPath,
    type WebMaterializationError,
} from "@plurnk/plurnk-schemes";
import { MIMEType } from "node:util";
import { HostPolicy, HttpsOnlyBlockedError } from "./Guard.ts";

export const BODY = "body";
export const HEADER = "header";
export const FETCHED_AT = "x-plurnk-fetched-at";
export const REQUEST_METHOD = "x-plurnk-request-method";
export const PROJECTION_ID_HEADER = "x-plurnk-projection-id";
export const CACHE_VARIANT_HEADER = "x-plurnk-cache-variant";
export const OUTBOUND_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "DELETE"]);

export const HTTP_CHANNELS: Readonly<Record<string, string>> = {
    [BODY]: "application/octet-stream",
    [HEADER]: "text/plain",
    readable: "text/markdown",
};

// {§env-knob} — the panel states the value; an unset key is a broken floor. A text knob this
// scheme reads is never blank: a blank user agent or origin is a misconfiguration, not a value.
const requireTextEnv = (key: string): string => {
    const raw = Knob.text(key);
    if (raw.trim().length === 0) throw new Error(`${key} must not be blank; got ${JSON.stringify(raw)}.`);
    return raw;
};

export const requireFlagEnv = (key: string): boolean => Knob.flag(key);

export const requireNonNegativeIntegerEnv = (key: string): number => Knob.integer(key, 0);

export const requirePositiveIntegerEnv = (key: string): number => Knob.integer(key, 1);

const requireUnboundedOrPositiveIntegerEnv = (
    key: string,
    env: NodeJS.ProcessEnv = process.env,
): number => {
    const value = Knob.integer(key, -1, env);
    if (value === 0) {
        throw new ConfigurationError(key, `${key} must be -1 (unbounded) or a positive integer; got 0.`);
    }
    return value;
};

export const httpSchemesEnabled = (env: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_SCHEMES_HTTP_ENABLED", env);

export const httpPublicOnly = (env: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_SCHEMES_HTTP_PUBLIC_ONLY", env);

export const httpHttpsOnly = (env: NodeJS.ProcessEnv = process.env): boolean =>
    Knob.flag("PLURNK_SCHEMES_HTTP_HTTPS_ONLY", env);

export const httpMaxResponseBytes = (env: NodeJS.ProcessEnv = process.env): number =>
    requireUnboundedOrPositiveIntegerEnv("PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES", env);

export const httpMaxConcurrent = (env: NodeJS.ProcessEnv = process.env): number =>
    requireUnboundedOrPositiveIntegerEnv("PLURNK_SCHEMES_HTTP_MAX_CONCURRENT", env);

export const webUserAgent = (): string => requireTextEnv("PLURNK_SCHEMES_HTTP_USER_AGENT");

// Abort-aware FIFO concurrency gate shared across finite outbound HTTP acquisitions.
export class OutboundConcurrencyGate {
    #active = 0;
    readonly #waiters: Array<{ grant: () => void; cancel: (reason: unknown) => void }> = [];

    async acquire(signal?: AbortSignal): Promise<() => void> {
        signal?.throwIfAborted();
        const limit = httpMaxConcurrent();
        if (limit < 0 || this.#active < limit) {
            this.#active += 1;
            return this.#makeRelease();
        }
        await new Promise<void>((resolve, reject) => {
            const waiter = {
                grant: () => {
                    signal?.removeEventListener("abort", onAbort);
                    resolve();
                },
                cancel: (reason: unknown) => {
                    reject(reason);
                },
            };
            const onAbort = (): void => {
                const idx = this.#waiters.indexOf(waiter);
                if (idx !== -1) this.#waiters.splice(idx, 1);
                waiter.cancel(signal?.reason ?? new DOMException("Aborted", "AbortError"));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            this.#waiters.push(waiter);
        });
        return this.#makeRelease();
    }

    #makeRelease(): () => void {
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const limit = httpMaxConcurrent();
            if (this.#waiters.length > 0 && (limit < 0 || this.#active <= limit)) {
                const next = this.#waiters.shift();
                next?.grant();
                return;
            }
            this.#active = Math.max(0, this.#active - 1);
        };
    }
}

export const httpOutboundGate = new OutboundConcurrencyGate();

export type CacheVariant = "default" | "bypass";

export const classifyCacheVariant = (
    requestHeaders: ReadonlyArray<readonly [string, string]>,
    responseHeaders: ReadonlyArray<readonly [string, string]>,
): CacheVariant => requestHeaders.length === 0
    && !responseHeaders.some(([name]) => name.toLowerCase() === "vary")
    ? "default"
    : "bypass";

export const cacheVariantEvidence = (variant: CacheVariant): string =>
    `${CACHE_VARIANT_HEADER}: ${variant}`;

const UNKNOWN_RESPONSE_MIMETYPE = "application/octet-stream";

export const responseMimetype = (contentType: string | null): string => {
    if (contentType === null) return UNKNOWN_RESPONSE_MIMETYPE;
    try {
        return new MIMEType(contentType).essence;
    } catch {
        return UNKNOWN_RESPONSE_MIMETYPE;
    }
};

const responseCharset = (contentType: string | null): string | undefined => {
    if (contentType === null) return undefined;
    try {
        const charset = new MIMEType(contentType).params.get("charset")?.trim();
        return charset === undefined || charset.length === 0 ? undefined : charset;
    } catch {
        return undefined;
    }
};

// {§http-lifecycle} Decode HTTP text bodies using the WHATWG encoding declared
// by Content-Type charset (replacement mode), falling back to UTF-8 when absent
// or unrecognized.
export const responseTextDecoder = (contentType: string | null): TextDecoder => {
    const charset = responseCharset(contentType);
    if (charset === undefined) return new TextDecoder();
    try {
        return new TextDecoder(charset);
    } catch {
        return new TextDecoder();
    }
};

export const decodeResponseText = async (response: Response): Promise<string> => {
    const bytes = await response.bytes();
    return responseTextDecoder(response.headers.get("content-type")).decode(bytes);
};

const ERROR_DETAIL_LIMIT = "PLURNK_SCHEMES_HTTP_ERROR_DETAIL_LIMIT";

export const errorDetail = new ErrorDetail(ERROR_DETAIL_LIMIT);

// {§revalidation} Addressed cancellation reaches every local acquisition of the resource.
export class LiveAcquisitions {
    readonly #controllers = new Map<string, Set<AbortController>>();

    static key(workspaceId: number, url: string): string {
        return `${workspaceId}:${url}`;
    }

    static composed(outer: AbortSignal | undefined, local: AbortSignal): AbortSignal {
        return outer === undefined ? local : AbortSignal.any([outer, local]);
    }

    track(key: string, controller: AbortController): () => void {
        const controllers = this.#controllers.get(key) ?? new Set<AbortController>();
        controllers.add(controller);
        this.#controllers.set(key, controllers);
        return () => {
            controllers.delete(controller);
            if (controllers.size === 0 && this.#controllers.get(key) === controllers) this.#controllers.delete(key);
        };
    }

    cancel(key: string): boolean {
        const controllers = this.#controllers.get(key);
        if (controllers === undefined) return false;
        this.#controllers.delete(key);
        for (const controller of controllers) controller.abort();
        return true;
    }
}

export const httpBad = (
    status: number,
    scheme: string,
    kind: string,
    message: string,
    extensions: Readonly<Record<string, unknown>> = {},
): PassthroughResult & ChannelProducerResult => Results.failure(
    `scheme:${scheme}`,
    kind,
    status,
    message,
    { shape: "passthrough" },
    extensions,
);

export const httpPassthrough = (result: SchemeResult): PassthroughResult & ChannelProducerResult =>
    Results.assertChannelProducerResult({ ...result, shape: "passthrough" });

export const httpCancelled = (url: string, method: string): PassthroughResult & ChannelProducerResult =>
    httpBad(
        499,
        "http",
        "cancelled",
        `HTTP ${method} ${url} was cancelled.`,
        {
            target: url,
            method,
            stage: "acquisition",
            retryable: false,
        },
    );

export const httpMaterializationFailure = (
    url: string,
    method: string,
    error: WebMaterializationError,
): PassthroughResult & ChannelProducerResult => {
    if (error.cause instanceof ResponseTooLargeError) {
        return httpResponseTooLarge(url, method, error.cause);
    }
    if (error.stage === "projection" && error.cause instanceof ProjectionInputLimitError) {
        return httpBad(
            413,
            "http",
            "projection-input-limit",
            `HTTP ${method} ${url} exceeded the ${error.cause.maximumBytes}-byte binary input limit.`,
            {
                target: url,
                method,
                mimetype: error.cause.mimetype,
                maximumBytes: error.cause.maximumBytes,
                observedBytes: error.cause.observedBytes,
                stage: "projection",
                retryable: false,
            },
        );
    }
    console.error("HTTP materialization failed", { method, url, error });
    return httpBad(
        500,
        "http",
        "projection-failed",
        `HTTP ${method} ${url} response materialization failed.`,
        {
            target: url,
            method,
            mimetype: error.mimetype,
            stage: "projection",
            retryable: false,
        },
    );
};

export const httpResponseTooLarge = (
    url: string,
    method: string,
    error: ResponseTooLargeError,
): PassthroughResult & ChannelProducerResult =>
    httpBad(
        413,
        "http",
        "response-too-large",
        `HTTP ${method} ${url} exceeded the ${error.maximumBytes}-byte response limit.`,
        {
            target: url,
            method,
            maximumBytes: error.maximumBytes,
            observedBytes: error.observedBytes,
            stage: "acquisition",
            retryable: false,
        },
    );

export const httpGuardFailure = (
    url: string,
    error: GuardBlockedError,
): PassthroughResult & ChannelProducerResult => {
    if (error instanceof HttpsOnlyBlockedError) {
        return httpBad(
            403,
            "http",
            "scheme-not-permitted",
            `Plain HTTP target ${error.url} is disabled by operator policy.`,
            {
                target: url,
                blockedUrl: error.url,
                stage: "acquisition",
                retryable: false,
            },
        );
    }
    const blockedHost = (() => {
        try { return new URL(error.url).hostname; } catch { return error.url; }
    })();
    if (!HostPolicy.permits(error.url)) {
        return httpBad(403, "http", "host-not-permitted", `${blockedHost} is outside the operator's web host policy.`, {
            target: url,
            stage: "acquisition",
            retryable: false,
        });
    }
    return httpBad(403, "http", "url-not-public", `${blockedHost} resolves to a non-public address outside operator policy.`, {
        target: url,
        stage: "acquisition",
        retryable: false,
    });
};

export const httpAddress = (target: UrlPath): NetworkAddress | PassthroughResult => {
    let address: NetworkAddress;
    try {
        address = NetworkAddress.from(target);
    } catch {
        return httpBad(400, "http", "bad-target", "HTTP operations require an http(s):// URL with an authority.", {
            stage: "target-validation",
            retryable: false,
        });
    }
    if (address.scheme !== "http" && address.scheme !== "https") {
        return httpBad(400, "http", "bad-target", "HTTP operations require an http(s):// URL target.", {
            stage: "target-validation",
            retryable: false,
        });
    }
    if (httpHttpsOnly() && address.scheme !== "https") {
        return httpBad(403, "http", "scheme-not-permitted", "Plain HTTP is disabled by operator policy.", {
            target: address.url,
            stage: "target-validation",
            retryable: false,
        });
    }
    if (address.hasCredentials) {
        return httpBad(400, "http", "userinfo-not-allowed", "HTTP URL userinfo is not allowed.", {
            target: address.url,
            stage: "target-validation",
            retryable: false,
        });
    }
    if (!HostPolicy.permits(address.url)) {
        return httpBad(403, "http", "host-not-permitted", `${new URL(address.url).hostname} is outside the operator's web host policy.`, {
            target: address.url,
            stage: "target-validation",
            retryable: false,
        });
    }
    return address;
};

export const parseRequestHeaders = (
    headers: Readonly<Record<string, string>> | null,
): Array<[string, string]> | (PassthroughResult & ChannelProducerResult) => {
    const out: Array<[string, string]> = [];
    for (const [name, value] of Object.entries(headers ?? {})) {
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u.test(name)) {
            return httpBad(400, "http", "invalid-header-name", `HTTP header '${name}' is not a valid header name.`, { retryable: false });
        }
        if (typeof value !== "string") {
            return httpBad(400, "http", "invalid-header-value", `HTTP header '${name}' requires a string value.`, { retryable: false });
        }
        out.push([name, value.trim()]);
    }
    return out;
};

export const seedEntry = (): EntryData => {
    const channels = Object.fromEntries(
        Object.entries(HTTP_CHANNELS).map(([name, mimetype]) => [name, {
            content: "",
            mimetype,
            state: "active" as const,
        }]),
    );
    return { channels };
};

export const responseHeader = (
    method: string,
    status: number,
    statusText: string,
    responseHeaders: ReadonlyArray<readonly [string, string]>,
    requestHeaders: ReadonlyArray<readonly [string, string]>,
): string => {
    const lines = [`HTTP ${status} ${statusText}`];
    for (const [k, v] of responseHeaders) lines.push(`${k}: ${v}`);
    lines.push(`${REQUEST_METHOD}: ${method}`);
    lines.push(`${FETCHED_AT}: ${new Date().toISOString()}`);
    lines.push(cacheVariantEvidence(classifyCacheVariant(requestHeaders, responseHeaders)));
    return lines.join("\n");
};

export const writeProjectionIdentity = async (
    subscription: StreamSubscription,
    identity: string,
): Promise<void> => {
    await subscription.notifyChunk(
        HEADER,
        `\n${PROJECTION_ID_HEADER}: ${identity}`,
        "text/plain",
    );
};

const streamEvents = async (subscription: StreamSubscription, response: Response): Promise<number> => {
    if (response.body === null) return 0;
    const decoder = new TextDecoder();
    const pending: string[] = [];
    let fatal: ParseError | null = null;
    let events = 0;
    const parser = createParser({
        maxBufferSize: requireNonNegativeIntegerEnv("PLURNK_SCHEMES_HTTP_SSE_MAX_BUFFER_CHARS"),
        onEvent: ({ data }) => pending.push(data),
        onError: (error) => {
            if (error.type === "max-buffer-size-exceeded") fatal = error;
        },
    });
    const publish = async () => {
        for (const data of pending.splice(0)) {
            events += 1;
            await subscription.notifyChunk(BODY, `${data}\n`, "text/plain");
        }
    };
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        parser.feed(decoder.decode(chunk, { stream: true }));
        if (fatal !== null) throw fatal;
        await publish();
    }
    const tail = decoder.decode();
    if (tail.length > 0) parser.feed(tail);
    parser.reset({ consume: true });
    if (fatal !== null) throw fatal;
    await publish();
    return events;
};

export const settleEventStream = async (
    subscription: StreamSubscription,
    response: Response,
    options: { url: string; method: string; signal: AbortSignal },
): Promise<void> => {
    try {
        const events = await streamEvents(subscription, response);
        if (options.signal.aborted) {
            const result = httpCancelled(options.url, options.method);
            await subscription.close(result, result.problem?.detail);
            return;
        }
        await subscription.close({ status: 200 }, `SSE stream; ${events} events`);
    } catch (error) {
        if (options.signal.aborted) {
            const result = httpCancelled(options.url, options.method);
            await subscription.close(result, result.problem?.detail);
            return;
        }
        console.error("HTTP SSE stream failed", { method: options.method, url: options.url, error });
        const cause = errorDetail.preview(error);
        const reason = `HTTP ${options.method} ${options.url} failed: ${cause}`;
        const result = httpBad(
            502,
            "http",
            "fetch-failed",
            reason,
            {
                target: options.url,
                method: options.method,
                stage: "transfer",
                retryable: false,
            },
        );
        await subscription.close(result, reason);
    }
};
