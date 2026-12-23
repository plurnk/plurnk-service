import { getOverflowPatterns } from "@earendil-works/pi-ai/utils/overflow";
import { isRecord } from "@plurnk/plurnk-contracts";
import { GuardBlockedError } from "@plurnk/plurnk-meta";
import { ProviderError, RETRYABLE_PROVIDER_KINDS } from "./providerError.ts";
import type { ProviderErrorKind } from "./providerError.ts";
import type { ProviderRequestCapacity } from "./types.ts";

export { ProviderError, RETRYABLE_PROVIDER_KINDS } from "./providerError.ts";
export type { ProviderErrorKind } from "./providerError.ts";

const headerEntry = (headers: Readonly<Record<string, string>> | undefined, name: string): string | undefined => {
    if (headers === undefined) return undefined;
    const lower = name.toLowerCase();
    return Object.entries(headers).find(([key]) => key.toLowerCase() === lower)?.[1];
};

const wireError = (body: string): { type: string | null; code: string | null; message: string | null; blockReason: string | null } => {
    try {
        const parsed: unknown = JSON.parse(body);
        const record = isRecord(parsed) && isRecord(parsed.error)
            ? parsed.error
            : isRecord(parsed)
                ? parsed
                : undefined;
        const promptFeedback = isRecord(parsed) && isRecord(parsed.promptFeedback) ? parsed.promptFeedback : undefined;
        return {
            type: typeof record?.type === "string"
                ? record.type
                : typeof record?.status === "string"
                    ? record.status
                    : null,
            code: typeof record?.code === "string" || typeof record?.code === "number" ? String(record.code) : null,
            message: typeof record?.message === "string"
                ? record.message
                : isRecord(parsed) && typeof parsed.error === "string"
                    ? parsed.error
                    : null,
            blockReason: typeof promptFeedback?.blockReason === "string" ? promptFeedback.blockReason : null,
        };
    } catch {
        return { type: null, code: null, message: null, blockReason: null };
    }
};

const CAPACITY_CODE = /^(?:context_length_exceeded|context_window_exceeded|input_too_long|prompt_too_long|request_too_large|token_limit_exceeded|max_tokens_exceeded)$/i;
const CAPACITY_MESSAGE = /(?:maximum context length|context (?:length|window|size).*(?:exceed|too (?:large|long)|maximum)|exceeds the available context size|ContextWindowExceededError|(?:input|prompt|request).*(?:token|length|size).*(?:exceed|too (?:large|long)|maximum))/i;
const OVERFLOW_PATTERNS: readonly RegExp[] = getOverflowPatterns();
const matchesCapacityMessage = (text: string): boolean =>
    CAPACITY_MESSAGE.test(text) || OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));

const QUOTA_CODE = /^(?:insufficient_quota|billing_hard_limit_reached|billing_not_active|billing_error|credit_balance_too_low|quota_exceeded|out_of_credits|account_deactivated)$/i;
const QUOTA_MESSAGE = /(?:exceeded your current quota|billing hard limit|credit balance is too low|insufficient[_ ]+(?:quota|credits?|balance|funds)|out of credits|quota exceeded.*billing|GenerateRequestsPerDayPerProject.*\blimit:\s*0\b)/i;

const REFUSAL_CODE = /^(?:content_policy_violation|content_filter|safety|blocked|prohibited_content|prompt_blocked)$/i;
const REFUSAL_MESSAGE = /^Prompt blocked:\s*[A-Z_]+/i;

const AUTH_CODE = /^(?:authentication_error|permission_error|permission_denied|unauthenticated|invalid_api_key)$/i;

const REQUEST_REJECTED_CODE = /^(?:invalid_request_error|invalid_argument|validation_error|bad_request|invalid_prompt|unsupported_parameter|model_not_found|not_found_error)$/i;
const REQUEST_REJECTED_MESSAGE = /(?:\bJinja Exception:|\braise_exception\s*\(|While executing CallExpression at line \d+|\b(?:TemplateSyntaxError|TemplateError|UndefinedError)\b|Error rendering prompt with jinja template|\btemplate:\s*\S+:\d+:|\bdoes not support (?:tools|thinking|vision|images|audio)\b)/i;

const STREAM_RATE_LIMIT_CODE = /^(?:rate_limit_error|rate_limit_exceeded|too_many_requests)$/i;
const STREAM_SERVER_ERROR_CODE = /^(?:overloaded_error|server_error|api_error|internal_error)$/i;
const STRUCTURED_OUTPUT_REJECTION_PATTERN =
    /\b(?:response_format|json_schema|output_config|outputConfig|responseJsonSchema|response_json_schema|text\.format|textFormat|structured[_ ]outputs?)\b/iu;

export const isStructuredOutputRejection = (err: unknown): boolean => {
    const underlying = err instanceof ProviderRetryError ? err.lastError : err;
    if (!(underlying instanceof ProviderHttpError)) return false;
    if (underlying.statusCode !== 400 && underlying.statusCode !== 422) return false;
    const wire = wireError(underlying.responseBody ?? "");
    const combined = [wire.code, wire.type, wire.message, underlying.responseBody, underlying.message]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n");
    return STRUCTURED_OUTPUT_REJECTION_PATTERN.test(combined);
};

const peerTerminated = (err: unknown): boolean => {
    const seen = new Set<unknown>();
    let cur: unknown = err;
    while (typeof cur === "object" && cur !== null && !seen.has(cur)) {
        seen.add(cur);
        if (cur instanceof TypeError && cur.message.trim().toLowerCase() === "terminated") return true;
        cur = (cur as { cause?: unknown }).cause;
    }
    return false;
};

const classifyHttpSemantics = (args: {
    readonly status: number;
    readonly body: string;
    readonly message: string;
    readonly cause?: unknown;
}): { readonly kind: ProviderErrorKind; readonly extensions?: Readonly<Record<string, unknown>> } => {
    const { status, body, message, cause } = args;
    if (peerTerminated(cause)) {
        return { kind: "network_failure" };
    }
    const wire = wireError(body);
    const combinedText = wire.message !== null && wire.message.length > 0 ? `${wire.message}\n${message}` : message;

    const matchesCodeOrType = (pattern: RegExp): boolean =>
        (wire.code !== null && pattern.test(wire.code))
        || (wire.type !== null && pattern.test(wire.type));

    if (
        status === 402
        || ((status === 200 || status === 400 || status === 403 || status === 429)
            && (matchesCodeOrType(QUOTA_CODE) || QUOTA_MESSAGE.test(combinedText)))
    ) {
        return { kind: "quota_exceeded" };
    }

    if (status === 401 || status === 403 || status === 511 || (status === 200 && matchesCodeOrType(AUTH_CODE))) {
        return { kind: "unauthorized" };
    }

    if (
        wire.blockReason !== null
        || ((status === 200 || status === 400 || status === 422)
            && (matchesCodeOrType(REFUSAL_CODE) || REFUSAL_MESSAGE.test(combinedText)))
    ) {
        return { kind: "model_refused" };
    }

    if (
        status === 413
        || ((status === 200 || status === 400 || status === 422 || status === 500 || status === 502)
            && (matchesCodeOrType(CAPACITY_CODE) || matchesCapacityMessage(combinedText)))
    ) {
        return {
            kind: "capacity_exceeded",
            extensions: status === 413 || status < 400 ? undefined : { providerStatus: status },
        };
    }

    if (
        status === 501
        || status === 505
        || status === 510
        || ((status === 200 || status === 500 || status === 502)
            && (matchesCodeOrType(REQUEST_REJECTED_CODE) || REQUEST_REJECTED_MESSAGE.test(combinedText)))
    ) {
        return { kind: "request_rejected" };
    }

    if (status === 429 || (status === 200 && matchesCodeOrType(STREAM_RATE_LIMIT_CODE))) {
        return { kind: "rate_limit" };
    }

    if (status === 408) {
        return { kind: "deadline_exceeded" };
    }

    if (status === 0) {
        return { kind: "network_failure" };
    }

    if (status >= 500 || (status === 200 && matchesCodeOrType(STREAM_SERVER_ERROR_CODE))) {
        return { kind: "server_error" };
    }

    if (status >= 400 && status < 500) {
        return { kind: "request_rejected" };
    }

    return { kind: "invalid_response" };
};

const defaultIsRetryable = (
    statusCode: number | undefined,
    responseHeaders: Readonly<Record<string, string>> | undefined,
    responseBody?: string,
    message = "",
    cause?: unknown,
): boolean => {
    const directive = headerEntry(responseHeaders, "x-should-retry")?.trim().toLowerCase();
    if (directive === "true") return true;
    if (directive === "false") return false;
    if (statusCode === undefined) return false;
    const { kind } = classifyHttpSemantics({
        status: statusCode,
        body: responseBody ?? "",
        message,
        cause,
    });
    return RETRYABLE_PROVIDER_KINDS.has(kind);
};

export class ProviderHttpError extends Error {
    readonly url: string;
    readonly statusCode?: number;
    readonly responseHeaders?: Record<string, string>;
    readonly responseBody?: string;
    readonly isRetryable: boolean;

    constructor({
        message,
        url,
        statusCode,
        responseHeaders,
        responseBody,
        cause,
        isRetryable = defaultIsRetryable(statusCode, responseHeaders, responseBody, message, cause),
    }: {
        message: string;
        url: string;
        statusCode?: number;
        responseHeaders?: Record<string, string>;
        responseBody?: string;
        cause?: unknown;
        isRetryable?: boolean;
    }) {
        super(message, cause === undefined ? undefined : { cause });
        this.name = "ProviderHttpError";
        this.url = url;
        this.statusCode = statusCode;
        this.responseHeaders = responseHeaders;
        this.responseBody = responseBody;
        this.isRetryable = isRetryable;
    }
}

export class ProviderRetryError extends Error {
    readonly reason: "maxRetriesExceeded" | "errorNotRetryable";
    readonly errors: readonly unknown[];
    readonly lastError: unknown;

    constructor({
        message,
        reason,
        errors,
    }: {
        message: string;
        reason: "maxRetriesExceeded" | "errorNotRetryable";
        errors: readonly unknown[];
    }) {
        super(message);
        this.name = "ProviderRetryError";
        this.reason = reason;
        this.errors = errors;
        this.lastError = errors.at(-1);
    }
}

export interface ClassifiedProviderError {
    kind: ProviderErrorKind;
    message: string;
    attempts?: number;
    retryExhausted?: boolean;
    extensions?: Readonly<Record<string, unknown>>;
}

export class ProviderTimeoutError extends Error {
    readonly phase = "operation";
    readonly timeoutMs: number;

    constructor(timeoutMs: number, cause?: unknown) {
        super("Provider request timed out.", cause === undefined ? undefined : { cause });
        this.name = "ProviderTimeoutError";
        this.timeoutMs = timeoutMs;
    }
}

const preview = (value: unknown, limit: number | undefined): string => {
    const text = value instanceof Error ? value.message : String(value);
    return limit !== undefined && text.length > limit
        ? `${text.slice(0, limit)}...`
        : text;
};

type ProviderFailureCauseKind = "transport_terminated" | "invalid_json" | "internal";

interface ProviderFailureCause {
    readonly causeKind: ProviderFailureCauseKind;
    readonly causeName: string;
    readonly causeMessage: string;
}

const firstLine = (text: string): string => text.split("\n")[0]?.trim() ?? "";

// {§provider-failure-normalization} Bounded classification of an underlying failure cause without
// leaking raw payload snippets (such as V8's SyntaxError input preview) or headers into Problem Details.
const failureCause = (err: ProviderHttpError, detailLimit: number | undefined): ProviderFailureCause | null => {
    const cause = err.cause;
    if (!(cause instanceof Error)) return null;
    if (peerTerminated(cause)) {
        return {
            causeKind: "transport_terminated",
            causeName: cause.name,
            causeMessage: preview(firstLine(cause.message), detailLimit),
        };
    }
    if (cause instanceof SyntaxError) {
        return {
            causeKind: "invalid_json",
            causeName: cause.name,
            causeMessage: "JSON parsing failed",
        };
    }
    return {
        causeKind: "internal",
        causeName: cause.name,
        causeMessage: preview(firstLine(cause.message), detailLimit),
    };
};

const isTimeoutLike = (err: unknown): boolean =>
    err instanceof ProviderTimeoutError
    || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortTimeoutError"));

const isProgrammingFault = (err: unknown): boolean =>
    err instanceof SyntaxError
    || err instanceof RangeError
    || err instanceof ReferenceError
    || err instanceof URIError;

const findGuardBlocked = (err: unknown): GuardBlockedError | null => {
    const seen = new Set<unknown>();
    let cur: unknown = err;
    while (typeof cur === "object" && cur !== null && !seen.has(cur)) {
        seen.add(cur);
        if (cur instanceof GuardBlockedError) return cur;
        cur = (cur as { cause?: unknown }).cause;
    }
    return null;
};

export const classifyProviderError = (
    err: unknown,
    detailLimit?: number,
): ClassifiedProviderError => {
    if (err instanceof ProviderRetryError) {
        return {
            ...classifyProviderError(err.lastError, detailLimit),
            attempts: err.errors.length,
            retryExhausted: err.reason === "maxRetriesExceeded",
        };
    }
    const guardBlocked = findGuardBlocked(err);
    if (guardBlocked !== null) {
        return {
            kind: "unauthorized",
            message: preview(guardBlocked.message, detailLimit),
        };
    }
    if (err instanceof ProviderHttpError) {
        const classified = classifyHttpError(err, detailLimit);
        const cause = failureCause(err, detailLimit);
        return cause === null ? classified : { ...classified, extensions: { ...classified.extensions, cause } };
    }
    const wire = isRecord(err) ? err : undefined;
    const message = preview(
        (typeof wire?.message === "string" ? wire.message : String(err)) || "The provider request failed.",
        detailLimit,
    );
    if (isTimeoutLike(err)) {
        return { kind: "deadline_exceeded", message };
    }
    if (isProgrammingFault(err)) {
        return { kind: "invalid_response", message };
    }
    return {
        kind: "network_failure",
        message,
    };
};

const classifyHttpError = (err: ProviderHttpError, detailLimit: number | undefined): ClassifiedProviderError => {
    const status = err.statusCode ?? 0;
    const message = err.message.trim().length > 0
        ? preview(err.message, detailLimit)
        : "The provider request failed without a diagnostic message.";
    const { kind, extensions } = classifyHttpSemantics({
        status,
        body: err.responseBody ?? "",
        message: err.message,
        cause: err,
    });
    return extensions === undefined ? { kind, message } : { kind, message, extensions };
};

export const toProviderError = (
    err: unknown,
    source: string,
    detailLimit?: number,
    capacity?: ProviderRequestCapacity,
): ProviderError => {
    if (err instanceof ProviderError) return err;
    const underlying = err instanceof ProviderRetryError ? err.lastError : err;
    const classified = classifyProviderError(err, detailLimit);
    const { kind, message } = classified;
    const upstreamStatus = underlying instanceof ProviderHttpError ? underlying.statusCode ?? null : null;
    const guardStatus = findGuardBlocked(underlying) !== null ? 403 : null;
    const status = kind === "capacity_exceeded"
        ? 413
        : kind === "quota_exceeded"
            ? 402
            : kind === "model_refused"
                ? 422
                : (guardStatus ?? upstreamStatus);
    const extraProviderStatus = upstreamStatus !== null
        && upstreamStatus >= 400
        && upstreamStatus !== status
        && classified.extensions?.providerStatus === undefined
        ? { providerStatus: upstreamStatus }
        : {};
    return new ProviderError(source, kind, message, {
        status,
        cause: err,
        extensions: {
            ...extraProviderStatus,
            ...classified.extensions,
            ...(kind === "capacity_exceeded" ? { capacityStage: "upstream" } : {}),
            ...(capacity === undefined ? {} : { capacity }),
            ...(classified.attempts === undefined ? {} : { attempts: classified.attempts }),
            ...(classified.retryExhausted === undefined
                ? {}
                : { retryExhausted: classified.retryExhausted }),
        },
        capacity,
    });
};
