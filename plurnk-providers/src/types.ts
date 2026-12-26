// Provider transport contract. Providers return raw wire-level output —
// content unparsed (consumer parses via @plurnk/plurnk-contracts), reasoning
// is the wire-reported CoT only.

import type { OpenAICompletionsCompat } from "@earendil-works/pi-ai";
import type { ProviderNotice } from "./notices.ts";
import type {
    ExtensionAttribution,
    ExtensionAttributionContext,
    ExtensionAttributionSource,
} from "@plurnk/plurnk-meta";
import type {
    ProviderCost,
    ProviderRequestAccounting,
    ProviderRequestObserver,
    Effort,
} from "@plurnk/plurnk-contracts";

export const PROVIDER_MODEL_APIS = [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
    "google-vertex",
    "bedrock-converse-stream",
] as const;

export type ProviderModelApi = (typeof PROVIDER_MODEL_APIS)[number];

export interface ProviderModel {
    readonly id: string;
    readonly api: ProviderModelApi;
    readonly provider: string;
    readonly baseUrl: string;
    readonly name?: string;
    readonly reasoning?: boolean;
    readonly input?: readonly ("text" | "image")[];
    readonly cost?: {
        readonly input: number;
        readonly output: number;
        readonly cacheRead: number;
        readonly cacheWrite: number;
    };
    readonly contextWindow?: number;
    readonly maxTokens?: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly compat?: OpenAICompletionsCompat;
    readonly apiKey?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly includeTopK?: boolean;
    readonly xaiPreferResponses?: boolean;
    readonly onPayload?: (payload: unknown, model: ProviderModel) => unknown;
}

export type {
    ProviderAccounting,
    ProviderCost,
    ProviderRequestAccounting,
    ProviderRequestIdentity,
    ProviderRequestObserver,
    ProviderRequestSettlement,
    ProviderUsage,
    Effort,
} from "@plurnk/plurnk-contracts";

export class UnsupportedEffortError extends Error {
    readonly policy: Effort;
    readonly supported: readonly Effort[];

    constructor(source: string, policy: Effort, supported: readonly Effort[], remedy?: string) {
        // A graded-effort refusal names the operator's declaration lever (#472):
        // the catalog is authoritative per model, and where a provider's API
        // accepts more than its catalog entry lists, the remedy is the
        // operator's, never a vendored fact in shipped defaults.
        const providerName = /^provider:(.+)$/.exec(source)?.[1];
        const lever = remedy !== undefined ? ` ${remedy}` : policy === "off" || policy === "adaptive"
            ? ""
            : ` If the provider's API documents this effort beyond its catalog entry, declare it: PLURNK_PROVIDERS_PROVIDER_${(providerName ?? "<NAME>").replaceAll(/[^a-zA-Z0-9<>]/g, "_").toUpperCase()}_REASONING_EFFORTS=${policy} (comma-separated).`;
        super(`${source}: effort '${policy}' is unsupported; supported efforts: ${supported.join(", ")}.${lever}`);
        this.name = "UnsupportedEffortError";
        this.policy = policy;
        this.supported = supported;
    }
}

// {§provider-interface} — the native non-text inputs a route's model accepts, in the
// catalog's vocabulary (Models.dev `modalities.input` minus `text`).
export type InputModality = "image" | "pdf" | "audio" | "video";
export const INPUT_MODALITIES: readonly InputModality[] = Object.freeze(["image", "pdf", "audio", "video"]);
// A user message may carry parts: text beside native files for a model that declares
// the matching modality. The media type distinguishes images, PDFs, and future kinds;
// system and assistant messages stay text.
export type ChatContentPart =
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "file"; readonly data: Uint8Array; readonly mediaType: string };

export interface AssistantThinkingBlock {
    readonly thinking: string;
    readonly thinkingSignature?: string;
    readonly redacted?: boolean;
}

export interface ProviderReplayIdentity {
    readonly api: ProviderModelApi;
    readonly provider: string;
    readonly model: string;
}

export interface AssistantMessageReplay extends ProviderReplayIdentity {
    readonly thinking?: readonly AssistantThinkingBlock[];
    readonly textSignature?: string;
}

export interface WireToolCall {
    readonly id: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
    readonly thoughtSignature?: string;
}

export interface ProviderToolCall {
    readonly index: number;
    readonly id: string;
    readonly type: string;
    readonly name: string;
    readonly arguments: string;
    readonly thoughtSignature?: string;
}

export interface ChatMessage {
    role: "system" | "user" | "assistant" | "tool";
    content: string | readonly ChatContentPart[];
    toolCalls?: readonly WireToolCall[];
    replay?: AssistantMessageReplay;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
}
// The text of a message, for counting and for transports that take only text.
export const chatMessageText = (message: Pick<ChatMessage, "content" | "toolCalls">): string => {
    const base = typeof message.content === "string"
        ? message.content
        : message.content.map((part) => part.type === "text" ? part.text : "").join("");
    if (base.length > 0 || !message.toolCalls || message.toolCalls.length === 0) return base;
    return JSON.stringify(message.toolCalls.map(({ id, name, arguments: args }) => ({ id, name, arguments: args })));
};

// {§provider-interface} The caller-owned semantic contract for one logical model call. Providers do
// not infer this from messages: an emission expects PLURNK
// output, while a bare call expects unconstrained response text.
export type ProviderCallKind = "emission" | "bare";

// {§provider-request-authority} Closed opt-in field vocabulary for outbound `X-Plurnk-*` attribution headers.
export const ATTRIBUTION_HEADER_FIELDS = [
    "workspace",
    "workspace-id",
    "session",
    "session-id",
    "actor",
    "loop",
    "turn",
    "call-kind",
    "module",
] as const;

export type AttributionHeaderField = (typeof ATTRIBUTION_HEADER_FIELDS)[number];

// {§provider-request-authority} Structured call attribution supplied by Core and projected onto
// outbound HTTP headers solely when the route explicitly opts in.
export interface ProviderCallAttribution {
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly sessionId?: number;
    readonly sessionName?: string;
    readonly actor?: string | null;
    readonly loopId?: number;
    readonly turnId?: number;
    readonly moduleMetadata?: Readonly<Record<string, string>>;
}

// {§provider-sdk-boundary} Optional caller-supplied durable prefix boundary inside a user
// message (`chars` when `content` is a string, `parts` when `content` is `ChatContentPart[]`),
// separating prior-turn durable log blocks from a trailing replayed-emission announcement row or
// trailing per-turn volatile status blocks.
export type UserCachePrefix =
    | { readonly kind: "chars"; readonly length: number }
    | { readonly kind: "parts"; readonly count: number };

// Preflight evidence for the complete provider request. An empirical estimate
// is useful telemetry but cannot authorize hard context-envelope admission.
export type PromptTokenMeasurement =
    | {
        readonly kind: "exact" | "upper_bound";
        readonly tokens: number;
        readonly source: string;
    }
    | {
        readonly kind: "estimate";
        readonly tokens: number;
        readonly source: string;
        readonly detail: string;
    }
    | {
        readonly kind: "unavailable";
        readonly source: string;
        readonly detail: string;
    };

export type ProviderRequestCapacityDecision = "admit" | "defer" | "reject";

// Complete pre-I/O evidence for one logical request. `defer` is intentional:
// an estimate or incomplete limit set cannot safely veto a request, so the
// upstream provider remains the capacity oracle.
export interface ProviderRequestCapacity {
    readonly decision: ProviderRequestCapacityDecision;
    readonly contextWindow: number | null;
    readonly maxInputTokens: number | null;
    readonly maxOutputTokens: number | null;
    readonly outputBudget: number | null;
    // {§provider-capacity-admission}: the least response room this request keeps; never above outputBudget.
    readonly outputFloor: number | null;
    readonly reasoningBudget: number | null;
    // {§provider-capacity-admission}: the curation reservation's line (maxInputTokens and
    // window − outputBudget) and the physical input wall (maxInputTokens and window − outputFloor)
    // the decision was taken against.
    readonly inputCapacity: number | null;
    readonly inputWall: number | null;
    // {§provider-capacity-admission}: the response allowance actually granted this
    // request — the window's remainder, between the floor and the model's limit.
    readonly responseMax: number | null;
    readonly prompt: PromptTokenMeasurement;
}

export type ChargedCost = Extract<ProviderCost, { kind: "charged" }>;

// Evidence exposed by the transport to the provider adapter that owns its
// vendor protocol. Core and downstream consumers receive only the normalized
// charge, never a requirement to understand provider metadata fields.
export interface ProviderChargeEvidence {
    readonly providerMetadata?: unknown;
    // A protocol-owned direct monetary field. It remains unknown until the
    // selected adapter explicitly validates and normalizes it.
    readonly charge?: unknown;
    // Provider-owned raw usage projection retained independently of optional
    // full-body capture. Accounting fields cannot disappear merely because
    // forensic raw-body capture is disabled.
    readonly usage?: unknown;
    readonly response: {
        readonly id?: string;
        readonly headers?: Readonly<Record<string, string>>;
    };
}

export type ProviderCostNormalizer = (
    evidence: ProviderChargeEvidence,
) => ProviderCost | undefined;

// {§provider-interface} Transient readable-reasoning observation. The completed ProviderResponse is
// still the sole authoritative value; this callback exposes exact, ordered,
// nonempty deltas early enough for an attached client to render them live.
export type ProviderReasoningObserver = (delta: string) => void;

// A successful exchange's closed finish set. ProviderAttemptFinishReason adds
// the failed disposition that may occur only on ProviderError attempt evidence.
export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | null;
export type ProviderAttemptFinishReason = FinishReason | "resource_interrupted" | "error";

// {§provider-failure-normalization} A per-token logprob. `logprob` is the backend's raw model
// log-probability of the emitted token — the sampling-transform-invariant
// confidence, chosen over Fireworks' post-mask `sampling_logprob` (the raw value is the honest
// model belief and the correct distillation target). `top` carries the top-N
// alternatives when top_logprobs was requested. The verbatim per-token record
// (sampling_logprob, token_id, bytes, mask fields) survives on
// ProviderResponse.rawBody — this structured view is the canonical signal only.
export interface TokenAlternative {
    readonly token: string;
    readonly logprob: number;
}
export interface TokenLogprob {
    readonly token: string;
    readonly logprob: number;
    readonly top?: readonly TokenAlternative[];
}

export interface ProviderAssistant<TFinish extends ProviderAttemptFinishReason = FinishReason> {
    readonly content: string;
    readonly reasoning: string | null;
    readonly finishReason: TFinish;
    readonly model: string;
    readonly toolCalls?: readonly ProviderToolCall[];
    // Per-token logprobs, present only when PLURNK_PROVIDERS_TOP_LOGPROBS is set
    // AND the backend returned them. Absent otherwise — NEVER synthesized. Opt-in,
    // per-alias: a scraping alias enables it; serving turns carry nothing.
    readonly logprobs?: readonly TokenLogprob[];
    // Convenience: mean of logprobs[].logprob (natural log). Absent when logprobs is.
    readonly meanLogprob?: number;
}

// {§provider-interface}: body bytes after SDK serialization and owned
// transforms. Origin deliberately excludes userinfo, path, query and fragment.
export interface ProviderRequestCapture {
    readonly method: string;
    readonly origin: string;
    readonly body: string;
}

export interface ProviderResponse<TFinish extends ProviderAttemptFinishReason = FinishReason> {
    readonly assistant: ProviderAssistant<TFinish>;
    readonly assistantRaw: unknown;
    // Ordered physical request evidence, including automatic retries and pool
    // failover that preceded this response. {§provider-request-accounting}
    readonly accounting: readonly ProviderRequestAccounting[];
    readonly capacity: ProviderRequestCapacity;
    // Per-turn provider→client metadata bag: the backend's non-standard top-level
    // response fields passed through verbatim. Monetary values carry their own
    // amount and currency; the provider does not reinterpret them. The consumer
    // (service) merges this into its Turn metadata and
    // filters what reaches the client; it reads `meta`, never mines `assistantRaw`.
    // Absent when the backend reported no extra fields.
    readonly meta?: Record<string, unknown>;
    // The verbatim backend response body ({§provider-failure-normalization}) — the full wire JSON for
    // a non-streamed turn, or the reassembled equivalent for a streamed one.
    // `assistantRaw` is a normalized DIGEST (it drops choices[]); this is the
    // capture-everything record for the endpoint's fine-tune corpus. Present ONLY
    // when PLURNK_PROVIDERS_RAWBODY is on — off by default so serving turns never
    // carry it. Absent otherwise.
    readonly rawBody?: unknown;
    // Notices attached to the represented attempt. Successful
    // returns may relay them; interrupted attempt notices remain forensic.
    readonly notices?: readonly ProviderNotice[];
}

export type ProviderAttempt = ProviderResponse<ProviderAttemptFinishReason>;

export interface InferenceLaneQueueState {
    readonly queuePosition: number;
    readonly queueDepth: number;
    readonly activeCount: number;
    readonly reservedCount: number;
    readonly laneLimit: number;
}

export interface InferenceLaneAcquireOptions {
    readonly sessionId?: string;
    readonly model?: string;
    readonly signal?: AbortSignal;
    readonly onQueueChange?: (state: InferenceLaneQueueState) => void;
}

export interface InferenceLaneHandoff {
    readonly gate: unknown;
    yield(): void;
}

export interface InferenceLaneLease {
    readonly gate: unknown;
    readonly active: boolean;
    release(): void;
    handoff(): InferenceLaneHandoff;
    suspend(
        during: () => Promise<void>,
        signal?: AbortSignal,
        onQueueChange?: (state: InferenceLaneQueueState) => void,
    ): Promise<void>;
}

export interface ProviderGenerateArgs {
    readonly messages: ChatMessage[];
    readonly sessionId: string;
    readonly signal?: AbortSignal;
    readonly maxOutputTokens?: number;
    // The workspace this call serves: ordinary call context for an adapter that
    // fronts more than one workspace. It is never transported to a backend and
    // never model-facing.
    readonly workspaceId?: string;
    readonly sampling?: Record<string, unknown>;
    readonly observeRequest?: ProviderRequestObserver;
    readonly observeReasoning?: ProviderReasoningObserver;
    readonly callKind?: ProviderCallKind;
    // {§provider-interface} {§provider-request-authority} Optional JSON Schema 2020-12 contract
    // constraining `callKind: "bare"` responses via each vendor API's native structured-output wire field.
    readonly outputSchema?: Readonly<Record<string, unknown>>;
    // Structured call attribution ({§provider-request-authority}); transmitted as `X-Plurnk-*`
    // HTTP headers only when explicitly enabled on the route.
    readonly attribution?: ProviderCallAttribution;
    readonly userCachePrefixes?: readonly (UserCachePrefix | undefined)[];
    readonly laneLease?: InferenceLaneLease;
    readonly capacity?: ProviderRequestCapacity;
}

export interface Provider {
    // Optional package-authored folksonomy evaluated by the consumer immediately
    // before a provider emission attempt ({§extension-discovery}).
    attributions?(context: ExtensionAttributionContext): ExtensionAttribution;
    // `maxOutputTokens` may tighten the provider's configured total output
    // budget for this call. It includes visible output and hidden reasoning;
    // the adapter owns projection into each backend's native wire semantics.
    //
    // `sessionId` is the REQUIRED, opaque, stable identity of the consumer's work
    // stream (loop/run). Providers MAY key backend affinity on it — e.g.
    // prompt-cache routing keys — and MUST NOT interpret
    // its content. The consumer never sees or chooses backend resources
    // (slots, connections); the mechanism is the provider's.
    //
    // `sampling` is an optional bag of standard OpenAI-compat sampling params
    // (temperature, top_p, top_k, min_p, penalties, stop, seed, …) forwarded into
    // the request body UNDER the provider's managed fields — model/messages/
    // reasoning/max_tokens always win, and transport/protocol keys (stream,
    // response_format, id_slot) are stripped, so it carries sampling intent
    // only ({§provider-request-authority}). A
    // proxy consumer fronting its own backends uses it to pass its caller's
    // sampling knobs through; a direct consumer typically leaves it unset.
    //
    // `callKind` is the caller's explicit output contract, never inferred from
    // the request shape. Generic callers may omit it; Core always supplies
    // `emission` or `bare`.
    generate(args: ProviderGenerateArgs): Promise<ProviderResponse>;
    // {§model-fact-resolution} — effective total context envelope in tokens,
    // including any stricter operator cap. `null` means unknown; under
    // llama-server parallelism the probed natural value is per slot.
    readonly contextWindow: number | null;
    readonly maxInputTokens: number | null;
    readonly maxOutputTokens: number | null;
    readonly outputBudget: number | null;
    // {§provider-capacity-admission}: the least response room any request keeps; never above outputBudget.
    readonly outputFloor: number | null;
    readonly reasoningBudget: number | null;
    // Exact durable policies this adapter can represent without coercion.
    readonly supportedEfforts: readonly Effort[];
    // {§provider-interface} — the native non-text parts the route's model accepts.
    readonly inputModalities: ReadonlySet<InputModality>;
    // {§provider-capacity-admission}: the reservation's line Core packs the room against, and the
    // physical input wall ({§provider-capacity-admission}) that ends a loop; null when the limits
    // cannot establish one.
    readonly inputCapacity: number | null;
    readonly inputWall: number | null;
    readonly model: string;
    readonly replayIdentity?: ProviderReplayIdentity;
    readonly temperature?: number | null;
    readonly seed?: number;
    // Optional: the backend's self-reported served model id, from a
    // /v1/models-shaped probe (llama-server today; any such backend). For a local
    // alias, `model` is the alias but this is the real served name (the .gguf) the
    // tokenizer seam maps exactly. Read-only, best-effort, no extra probing —
    // absent when no probe ran. Consumers resolve `servedModel ?? model`.
    readonly servedModel?: string;
    // Optional resolved capability: true when this backend decodes
    // UNBOUNDED absent a caller cap — llama-server honors n_predict to the
    // context wall (observed in a 30,736-junk-token wall run), so a consumer
    // MUST bring an output envelope ({§provider-configuration}). Cloud backends that silently
    // clamp an over-ask (fireworks/xai, verified live) never set this; undefined
    // = no claim. Introspectable so a consumer can refuse AT BOOT a local alias
    // with no declared envelope, instead of dying mid-turn in partition math.
    readonly requiresOutputBudget?: boolean;
    // Optional cataloged structured-output support (`false` when the catalog explicitly disables native schema decoding).
    readonly structuredOutput?: boolean;
    // Optional endpoint lane gate identity and pre-packet lane acquisition ({§provider-inference-admission}).
    readonly laneGate?: unknown;
    // Opt-in outbound call-attribution fields enabled on this provider instance ({§provider-request-authority}).
    readonly attributionHeaders?: ReadonlySet<AttributionHeaderField>;
    acquireLane?(options?: InferenceLaneAcquireOptions): Promise<InferenceLaneLease>;
    // The adapter owns request-specific physical admission. A proven fit may
    // admit and an exact overflow may reject before I/O. Incomplete limits,
    // estimates, bounds that do not prove fit, and unavailable measurements
    // defer to the upstream provider as the capacity oracle.
    assessRequestCapacity(
        messages: readonly ChatMessage[],
        maxOutputTokens?: number,
        signal?: AbortSignal,
        laneLease?: InferenceLaneLease,
    ): Promise<ProviderRequestCapacity>;
    // Provider-owned preflight measurement of the complete chat request,
    // including provider/template framing when the adapter can know it.
    // Estimates are explicit and MUST NOT authorize hard context-envelope admission.
    countPromptTokens(
        messages: readonly ChatMessage[],
        signal?: AbortSignal,
        laneLease?: InferenceLaneLease,
    ): Promise<PromptTokenMeasurement>;
    // OPTIONAL capability: exact tokenization served by the backend's own vocab
    // (llama-server /tokenize) — token ids in the model's real vocabulary.
    // Present ONLY when the backend exposes such an endpoint (probe-gated);
    // `tokenize === undefined` means the backend can't. Exact-counting
    // consumers (the tokenizer seam) prefer this over any client-side data.
    tokenize?(text: string): Promise<number[]>;
}

// ProviderAlias lives in @plurnk/plurnk-aliases (the zero-dependency parser);
// index.ts re-exports it so the "." surface is unchanged.

// Per-alias instantiation overrides, threaded from the alias cascade into the
// factory. `baseUrl` lets two aliases on the SAME provider name (openai, ollama)
// target DIFFERENT endpoints — the only way to run N self-hosted boxes, since the
// provider's own base-URL env var binds one URL per name. Absent → the provider
// resolves its base from its env var as before.
export interface ProviderOptions {
    readonly baseUrl?: string;
}

// A discovered provider extension default-exports a provider factory. PLURNK owns
// the adapter into Provider; the extension owns only its protocol binding.
export interface ProviderExtension extends ExtensionAttributionSource {
    model(model: string): ProviderModel;
}
