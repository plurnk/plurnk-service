import {
    MimetypeClassifier,
    Results,
    type ChannelProducerResult,
    type EntryData,
    type ProjectedText,
    type ProjectedBinary,
    type ProjectionCaps,
    type WebChannelOutcome,
    type WebFetchResult,
    type WebMaterializationSource,
    type WebMaterializedResult,
    type WebMaterializer,
    type WebResponseBody,
    WebMaterializationError,
} from "@plurnk/plurnk-schemes";
import { formatJsonDocument } from "@plurnk/plurnk-contracts";
import { ResponseTooLargeError, limitResponseBytes, outboundFetch } from "@plurnk/plurnk-meta";
import Guard, { GuardBlockedError, HostPolicy } from "./Guard.ts";
import {
    CACHE_VARIANT_HEADER,
    PROJECTION_ID_HEADER,
    cacheVariantEvidence,
    classifyCacheVariant,
    decodeResponseText,
    errorDetail,
    httpHttpsOnly,
    httpMaxConcurrent,
    httpMaxResponseBytes,
    httpOutboundGate,
    httpPublicOnly,
    httpSchemesEnabled,
    requirePositiveIntegerEnv,
    responseMimetype,
    webUserAgent,
} from "./HttpShared.ts";

export {
    CACHE_VARIANT_HEADER,
};

export const MARKDOWN_ACCEPT = "text/markdown, text/html;q=0.9, */*;q=0.1";

const rewriteAcquisitionTarget = (url: string): string => {
    const gh = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(url);
    return gh === null
        ? url
        : `https://raw.githubusercontent.com/${gh[1]}/${gh[2]}/${gh[3]}`;
};

// {§scheme-operation-dispatch} — the shapes are the framework's; this leaf implements them.
export { WebMaterializationError };
export type { WebChannelOutcome, WebFetchResult, WebMaterializedResult, WebResponseBody };

const success = (status = 200): WebChannelOutcome => ({ status });
const failure = (
    status: number,
    code: string,
    detail: string,
    retryable: boolean,
    facts?: Readonly<Record<string, unknown>>,
): WebChannelOutcome => ({
    status,
    failure: { status, code, detail, retryable, ...(facts === undefined ? {} : { facts }) },
});

const safeEvidence = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();

const hasHeader = (headers: ReadonlyArray<readonly [string, string]>, name: string): boolean => headers.some(
    ([candidate]) => candidate.toLowerCase() === name,
);

export default class WebFetcher implements WebMaterializer {
    materialize(fetched: WebMaterializationSource, projection: ProjectionCaps, signal?: AbortSignal): Promise<WebMaterializedResult> {
        return WebFetcher.materialize(fetched, projection, signal);
    }

    materializedChannels(materialized: WebMaterializedResult, source?: { readonly url: string; readonly method: string }): EntryData["channels"] {
        return WebFetcher.materializedChannels(materialized, source);
    }

    static validateConfiguration(): void {
        httpSchemesEnabled();
        httpPublicOnly();
        httpHttpsOnly();
        httpMaxResponseBytes();
        httpMaxConcurrent();
        HostPolicy.patterns();
        requirePositiveIntegerEnv("PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS");
    }

    static unavailable(url: string, cause: unknown): WebFetchResult {
        const detail = errorDetail.preview(cause);
        const originFailure = {
            status: 502,
            code: "fetch-failed",
            detail: `HTTP GET ${url} failed: ${detail}`,
            retryable: true,
        } as const;
        return {
            url,
            body: "",
            mimetype: "application/octet-stream",
            header: [
                "Origin unavailable",
                "x-plurnk-request-method: GET",
                `x-plurnk-fetched-at: ${new Date().toISOString()}`,
                cacheVariantEvidence("default"),
                `x-plurnk-origin-error: ${safeEvidence(detail)}`,
            ].join("\n"),
            requestHeaders: [],
            originUnavailable: true,
            originFailure,
        };
    }

    // {§channel-selection}/{§http-lifecycle} — source and projection have the same channel
    // identities here as in the durable entry, regardless of the source format.
    static materializedChannels(
        materialized: WebMaterializedResult,
        source?: { readonly url: string; readonly method: string },
    ): EntryData["channels"] {
        const channels: EntryData["channels"] = { body: materialized.body };
        if (materialized.readable !== undefined) channels.readable = materialized.readable;
        if (materialized.header !== undefined) {
            channels.header = { content: materialized.header, mimetype: "text/plain" };
        }
        const headerOutcome = materialized.header === undefined
            ? failure(502, "header-unavailable", `Acquisition evidence for ${source?.url ?? "the response"} was unavailable.`, true)
            : success();
        const outcomes: Readonly<Record<string, WebChannelOutcome>> = {
            body: materialized.bodyOutcome,
            ...(source === undefined ? {} : { header: headerOutcome }),
            ...(materialized.readableOutcome === undefined ? {} : { readable: materialized.readableOutcome }),
        };
        const defaults: Readonly<Record<string, string>> = {
            body: "application/octet-stream",
            header: "text/plain",
            readable: "text/markdown",
        };
        for (const [channel, outcome] of Object.entries(outcomes)) {
            const existing = channels[channel] ?? {
                content: "",
                mimetype: defaults[channel],
            };
            const producerResult = source === undefined ? undefined : WebFetcher.#producerResult(source, outcome);
            channels[channel] = {
                ...existing,
                ...(outcome.failure === undefined ? {} : { state: "errored" as const }),
                ...(producerResult === undefined ? {} : { producerResult }),
            };
        }
        return channels;
    }

    static #producerResult(
        source: { readonly url: string; readonly method: string },
        outcome: WebChannelOutcome,
    ): ChannelProducerResult | undefined {
        if (outcome.failure === undefined) {
            return outcome.status === 200
                ? undefined
                : Results.assertChannelProducerResult({ status: outcome.status });
        }
        const { status, code, detail, retryable, facts } = outcome.failure;
        return Results.assertChannelProducerResult(Results.failure(
            "scheme:http",
            code,
            status,
            detail,
            {},
            {
                target: source.url,
                method: source.method,
                stage: "materialization",
                retryable,
                ...facts,
            },
        ));
    }

    static async materialize(
        fetched: WebMaterializationSource,
        projection: ProjectionCaps,
        _signal?: AbortSignal,
    ): Promise<WebMaterializedResult> {
        // One materializer owns page-body production and independent channel
        // outcomes {§http-lifecycle}.
        if (fetched.originUnavailable === true) {
            return WebFetcher.#materializeHtml(fetched, projection);
        }
        const originOutcome = WebFetcher.#originOutcome(fetched);
        if (typeof fetched.body !== "string") {
            const binary = await WebFetcher.classifyBinary(
                fetched.body,
                fetched.mimetype,
                projection,
            );
            if (binary) {
                const projected = await WebFetcher.projectBytes(
                    fetched.body,
                    fetched.mimetype,
                    projection,
                );
                return WebFetcher.#materialized(projected.readable, {
                    source: { content: "", bytes: projected.bytes, mimetype: fetched.mimetype },
                    projectionIdentity: projected.projectionIdentity,
                    header: fetched.header,
                    bodyOutcome: originOutcome,
                    readableOutcome: originOutcome,
                });
            }
            const content = WebFetcher.readableText(await fetched.body.text(), fetched.mimetype);
            return {
                body: { content, mimetype: fetched.mimetype },
                ...(fetched.header === undefined ? {} : { header: fetched.header }),
                bodyOutcome: originOutcome,
            };
        }
        if (fetched.mimetype === "text/markdown") {
            // {§channel-selection} — an origin that negotiates Markdown has sent the readable source
            // itself: it is the body, and no projection or HTML variant rides beside it.
            return {
                body: { content: fetched.body, mimetype: "text/markdown" },
                ...(fetched.header === undefined ? {} : { header: fetched.header }),
                bodyOutcome: originOutcome,
            };
        }
        if (!MimetypeClassifier.isHtml(fetched.mimetype)) {
            return {
                body: { content: WebFetcher.readableText(fetched.body, fetched.mimetype), mimetype: fetched.mimetype },
                ...(fetched.header === undefined ? {} : { header: fetched.header }),
                bodyOutcome: originOutcome,
            };
        }
        return WebFetcher.#materializeHtml(fetched, projection);
    }

    static readableText(content: string, mimetype: string): string {
        return MimetypeClassifier.isJson(mimetype) ? formatJsonDocument(content) ?? content : content;
    }

    static async #materializeHtml(
        fetched: WebMaterializationSource,
        projection: ProjectionCaps,
    ): Promise<WebMaterializedResult> {
        const html = fetched.originUnavailable === true || typeof fetched.body !== "string"
            ? undefined
            : { content: fetched.body, mimetype: fetched.mimetype };
        const originOutcome = WebFetcher.#originOutcome(fetched);
        if (html === undefined) {
            // {§channel-selection} — no source, nothing to project: both channels carry the origin's
            // own failure, the source first.
            const unavailable = WebFetcher.#sourceUnavailable(fetched);
            return {
                body: { content: "", mimetype: "text/html" },
                ...(fetched.header === undefined ? {} : { header: fetched.header }),
                bodyOutcome: unavailable,
                readableOutcome: unavailable,
            };
        }
        const projected = await WebFetcher.#project(html, projection);
        if (projected === null) {
            return {
                body: html,
                ...(fetched.header === undefined ? {} : { header: fetched.header }),
                readableOutcome: failure(
                    422,
                    "no-readable-projection",
                    `The HTML representation of ${fetched.url} produced no readable body.`,
                    false,
                ),
                bodyOutcome: originOutcome,
            };
        }
        return WebFetcher.#materialized(
            projected,
            {
                source: html,
                header: fetched.header,
                bodyOutcome: originOutcome,
                readableOutcome: originOutcome,
            },
        );
    }

    // The source channel's outcome when the origin supplied nothing: its own recorded failure,
    // or the generic unavailability when the transport left none.
    static #sourceUnavailable(fetched: Pick<WebFetchResult, "url" | "originFailure">): WebChannelOutcome {
        return fetched.originFailure === undefined
            ? failure(502, "origin-unavailable", `The origin ${fetched.url} was unavailable.`, true)
            : { status: fetched.originFailure.status, failure: fetched.originFailure };
    }

    static #originOutcome(
        fetched: Pick<WebFetchResult, "url" | "status" | "statusText">,
    ): WebChannelOutcome {
        const status = fetched.status ?? 200;
        if (status >= 200 && status < 400) return success();
        const statusText = fetched.statusText?.trim() ?? "";
        const invalidStatus = status < 200 || status > 599;
        return failure(
            invalidStatus ? 502 : status,
            invalidStatus ? "invalid-response-status" : "http-response-status",
            `HTTP GET ${fetched.url} returned ${status}${statusText === "" ? "" : ` ${statusText}`}.`,
            status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501 && status !== 505 && (status < 506 || status > 511)),
            {
                originStatus: status,
                ...(statusText === "" ? {} : { originStatusText: statusText }),
            },
        );
    }

    static async classifyBinary(
        body: Pick<WebResponseBody, "chunks" | "cancel">,
        mimetype: string,
        projection: ProjectionCaps,
    ): Promise<boolean> {
        try {
            return await projection.isBinary(mimetype);
        } catch (cause) {
            return await WebFetcher.#projectionFailure(body, mimetype, cause);
        }
    }

    static async projectBytes(
        body: Pick<WebResponseBody, "chunks" | "cancel">,
        mimetype: string,
        projection: ProjectionCaps,
    ): Promise<ProjectedBinary> {
        let projected: ProjectedBinary;
        try {
            projected = await projection.binary(body.chunks, mimetype);
        } catch (cause) {
            return await WebFetcher.#projectionFailure(body, mimetype, cause);
        }
        try {
            await body.cancel();
        } catch (cause) {
            throw new WebMaterializationError(mimetype, cause);
        }
        return projected;
    }

    static async #projectionFailure(
        body: Pick<WebResponseBody, "cancel">,
        mimetype: string,
        cause: unknown,
    ): Promise<never> {
        let failureCause = cause;
        try {
            await body.cancel();
        } catch (cleanupCause) {
            // A cancelled/errored ReadableStream rejects cancel() with its existing error.
            if (cleanupCause !== cause) {
                failureCause = new AggregateError(
                    [cause, cleanupCause],
                    `Projection and response-body cleanup both failed for ${mimetype}.`,
                );
            }
        }
        throw new WebMaterializationError(mimetype, failureCause);
    }

    static async #project(
        html: { content: string; mimetype: string },
        projection: ProjectionCaps,
    ): Promise<ProjectedText | null> {
        try {
            return await projection.readable(html.content, html.mimetype);
        } catch (cause) {
            throw new WebMaterializationError(html.mimetype, cause);
        }
    }

    static #materialized(projected: ProjectedText | null, options: {
        readonly source: EntryData["channels"][string];
        readonly projectionIdentity?: string;
        readonly header?: string;
        readonly bodyOutcome?: WebChannelOutcome;
        readonly readableOutcome?: WebChannelOutcome;
    }): WebMaterializedResult {
        const {
            source,
            projectionIdentity = projected?.projectionIdentity,
            header,
            bodyOutcome = success(),
            readableOutcome = success(),
        } = options;
        const evidence = projectionIdentity === undefined
            ? []
            : [WebFetcher.projectionEvidence(projectionIdentity)];
        const materializedHeader = WebFetcher.#appendEvidence(header, evidence);
        return {
            body: source,
            ...(projected === null ? {} : { readable: { content: projected.content, mimetype: projected.mimetype }, readableOutcome }),
            ...(materializedHeader === undefined
                ? {}
                : { header: materializedHeader }),
            bodyOutcome,
            ...(projected === null ? {} : { projection: {
                sourceMimetype: projected.sourceMimetype,
                identity: projected.projectionIdentity,
            } }),
        };
    }

    static #appendEvidence(header: string | undefined, evidence: ReadonlyArray<string>): string | undefined {
        const lines = [header, ...evidence].filter((line): line is string => line !== undefined && line.length > 0);
        return lines.length === 0 ? undefined : lines.join("\n");
    }

    static projectionEvidence(identity: string): string {
        return `${PROJECTION_ID_HEADER}: ${identity}`;
    }

    async fetch(url: string, opts?: {
        signal?: AbortSignal;
        headers?: ReadonlyArray<readonly [string, string]>;
        conditionalHeaders?: ReadonlyArray<readonly [string, string]>;
        guarded?: boolean;
        throwOnGuardBlocked?: boolean;
        acceptHttpErrors?: boolean;
        preserveUnavailable?: boolean;
    }): Promise<WebFetchResult | null> {
        opts?.signal?.throwIfAborted();
        const target = rewriteAcquisitionTarget(url);
        // {§http-host-policy} — the entry check and, after unguarded redirects, the final URL.
        if (!HostPolicy.permits(target)) {
            if (opts?.throwOnGuardBlocked === true) throw new GuardBlockedError(target);
            return null;
        }
        const requestHeaders = opts?.headers ?? [];
        const conditionalHeaders = opts?.conditionalHeaders ?? [];
        let transportHeaders: Array<[string, string]> = requestHeaders.map(
            ([name, value]): [string, string] => [name, value],
        );
        if (!hasHeader(transportHeaders, "accept")) {
            transportHeaders = [["Accept", MARKDOWN_ACCEPT], ...transportHeaders];
        }
        if (!hasHeader(transportHeaders, "user-agent")) {
            transportHeaders = [["User-Agent", webUserAgent()], ...transportHeaders];
        }
        transportHeaders.push(...conditionalHeaders.map(
            ([name, value]): [string, string] => [name, value],
        ));

        const fetchTimeout = requirePositiveIntegerEnv("PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS");
        const timeoutController = new AbortController();
        const timeoutTimer = setTimeout(() => {
            timeoutController.abort(new DOMException(`The operation timed out after ${fetchTimeout}ms`, "TimeoutError"));
        }, fetchTimeout);
        timeoutTimer.unref();
        const disarmTimeout = (): void => {
            clearTimeout(timeoutTimer);
        };
        const signal = opts?.signal === undefined
            ? timeoutController.signal
            : AbortSignal.any([opts.signal, timeoutController.signal]);
        const guarded = opts?.guarded !== false;
        const httpsOnly = httpHttpsOnly();
        const request = async (requestUrl: string, headers: ReadonlyArray<readonly [string, string]>): Promise<Response> =>
            guarded || httpsOnly
                ? Guard.fetch(requestUrl, { method: "GET", body: undefined, headers }, signal, { publicOnly: guarded })
                : outboundFetch(requestUrl, {
                    method: "GET",
                    headers: headers.map(([name, value]): [string, string] => [name, value]),
                    signal,
                    redirect: "follow",
                });

        let releaseSlot: (() => void) | null = null;
        const finishAcquisition = (): void => {
            disarmTimeout();
            releaseSlot?.();
        };
        try {
            releaseSlot = await httpOutboundGate.acquire(signal);
        } catch (cause) {
            finishAcquisition();
            if (opts?.signal?.aborted === true) throw opts.signal.reason;
            return opts?.preserveUnavailable === true
                ? WebFetcher.unavailable(url, cause)
                : null;
        }

        let response: Response;
        try {
            response = await request(target, transportHeaders);
        } catch (cause) {
            finishAcquisition();
            if (opts?.signal?.aborted === true) throw opts.signal.reason;
            if (cause instanceof GuardBlockedError) {
                if (opts?.throwOnGuardBlocked === true) throw cause;
                return null;
            }
            return opts?.preserveUnavailable === true
                ? WebFetcher.unavailable(url, cause)
                : null;
        }

        if (response.url !== "" && !HostPolicy.permits(response.url)) {
            await response.body?.cancel();
            finishAcquisition();
            if (opts?.throwOnGuardBlocked === true) throw new GuardBlockedError(response.url);
            return null;
        }
        if (opts?.acceptHttpErrors !== true && !response.ok) {
            await response.body?.cancel();
            finishAcquisition();
            return null;
        }
        const mimetype = responseMimetype(response.headers.get("content-type"));
        if (mimetype !== "text/event-stream") {
            response = limitResponseBytes(response, httpMaxResponseBytes(), url);
        }
        const responseHeaders = [...response.headers];
        const header = WebFetcher.#header(response, requestHeaders, url);
        const common = {
            url,
            mimetype,
            status: response.status,
            statusText: response.statusText,
            responseHeaders,
            response,
            header,
            requestHeaders,
        };
        const unavailableAfterResponse = (cause: unknown): WebFetchResult | null => {
            finishAcquisition();
            if (opts?.signal?.aborted === true) throw opts.signal.reason;
            if (cause instanceof ResponseTooLargeError) {
                if (opts?.acceptHttpErrors === true) throw cause;
                return null;
            }
            if (opts?.preserveUnavailable !== true) return null;
            const unavailable = WebFetcher.unavailable(url, cause);
            const detail = unavailable.originFailure?.detail ?? `HTTP GET ${url} failed.`;
            return {
                ...common,
                body: "",
                header: WebFetcher.#appendEvidence(common.header, [
                    `x-plurnk-origin-error: ${safeEvidence(detail)}`,
                ]),
                originUnavailable: true,
                originFailure: unavailable.originFailure,
            };
        };

        let pageBody: string | undefined;
        if (MimetypeClassifier.isHtml(mimetype) || mimetype === "text/markdown") {
            try {
                pageBody = await decodeResponseText(response);
            } catch (cause) {
                return unavailableAfterResponse(cause);
            }
            finishAcquisition();
        }

        if (MimetypeClassifier.isHtml(mimetype)) {
            return { ...common, body: pageBody! };
        }
        if (mimetype === "text/markdown") return { ...common, body: pageBody! };
        if (response.body === null) {
            finishAcquisition();
            return { ...common, body: "" };
        }
        if (mimetype === "text/event-stream") {
            finishAcquisition();
        }
        const responseBody = response.body;
        const releaseOnFinish = finishAcquisition;
        const guardedChunks = async function* (): AsyncGenerator<Uint8Array, void, undefined> {
            try {
                for await (const chunk of responseBody as AsyncIterable<Uint8Array>) {
                    yield chunk;
                }
            } finally {
                releaseOnFinish();
            }
        };
        return {
            ...common,
            body: {
                chunks: guardedChunks(),
                text: async () => {
                    try {
                        return await decodeResponseText(response);
                    } finally {
                        releaseOnFinish();
                    }
                },
                cancel: async () => {
                    try {
                        await responseBody.cancel();
                    } finally {
                        releaseOnFinish();
                    }
                },
            },
        };
    }

    static #header(
        response: Response,
        requestHeaders: ReadonlyArray<readonly [string, string]>,
        addressedUrl: string,
    ): string {
        const responseHeaders = [...response.headers];
        return [
            `HTTP ${response.status} ${response.statusText}`,
            ...responseHeaders.map(([key, value]) => `${key}: ${value}`),
            "x-plurnk-request-method: GET",
            `x-plurnk-fetched-at: ${new Date().toISOString()}`,
            `x-plurnk-response-url: ${safeEvidence(response.url || addressedUrl)}`,
            cacheVariantEvidence(classifyCacheVariant(requestHeaders, responseHeaders)),
        ].join("\n");
    }
}
