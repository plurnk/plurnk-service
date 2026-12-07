# `@plurnk/plurnk-providers` Specification

Stable model-provider contract, capacity and monetary accounting authority, and transport adapter over `@earendil-works/pi-ai` (`@earendil-works/pi-ai/api/*` `stream`) and OpenAI-compatible HTTP endpoints.

## §provider-interface Provider and runtime-neutral contract

`@plurnk/plurnk-providers` exposes three package entrypoints:

| Subpath | Surface | Runtime boundary |
|---|---|---|
| `@plurnk/plurnk-providers` | Full `Provider` contract, `ModelProvider`, `Pool`, `Mock`, `instantiateProvider`, `loadActiveProvider`, `discover`, accounting/cost normalizers, `classifyProviderError`, `toProviderError`, `providerSource`, and configuration helpers | Node >= 26 |
| `@plurnk/plurnk-providers/accounting` | `aggregateProviderAccounting`, `estimateProviderCost`, and accounting/usage types | Runtime-neutral (browser-bundlable) |
| `@plurnk/plurnk-providers/errors` | `ProviderError`, `RETRYABLE_PROVIDER_KINDS`, and `ProviderErrorKind` | Runtime-neutral (browser-bundlable) |

Every `Provider` instance exposes:

| Member | Contract |
|---|---|
| Physical & policy getters | `model`, `servedModel`, `contextWindow`, `maxInputTokens`, `maxOutputTokens`, `outputBudget`, `outputFloor`, `reasoningBudget`, `inputCapacity`, `inputWall`, `supportedEfforts`, `inputModalities` (`ReadonlySet<"image" \| "audio" \| "video" \| "pdf">`), `temperature`, `seed`, and `requiresOutputBudget` |
| `countPromptTokens(messages, signal?)` | Measures or estimates prompt token weight (`PromptTokenMeasurement`) |
| `assessRequestCapacity(messages, maxOutputTokens?, signal?)` | Evaluates `inputCapacity`, `inputWall`, admission `decision` (`"admit" \| "defer" \| "reject"`), and flexed `responseMax` |
| `generate(args)` | Requires non-empty `sessionId` (used for KV-cache affinity), optional `callKind` (`"emission"` or `"bare"`), `maxOutputTokens`, `sampling`, `observeRequest`, and `observeReasoning`. `"emission"` requests declare the universal `mcp` wire tool (`MCP_WIRE_TOOL` from `@plurnk/plurnk-contracts`, {§mcp-expressions}) and project structured `assistant` `toolCalls` and `tool` receipts across every protocol; `"bare"` calls omit all tool declarations |
| `observeRequest` | Opens before each physical HTTP attempt and settles once with `(requestAccounting, forensicEvidence)`. When `PLURNK_PROVIDERS_RAWBODY=1`, `forensicEvidence.request` records `{ origin, method, body }` with credentials and URL path/query secrets stripped |
| `observeReasoning` | Streams reasoning deltas live from structured reasoning events (`thinking_delta`) or leading tagged reasoning envelopes (`<think>...</think>` when `PLURNK_PROVIDERS_REASONING_RESPONSE_STYLE=think-tags` and no structured reasoning channel was emitted), and rejoins unquoted split reasoning tails when an upstream parser prematurely exits native thinking before `</think>` while preserving literal `<think>` and `</think>` tags in prose and backtick code spans |
| `Pool` | Fronts $N \ge 1$ homogeneous backends sharing a `model` id: aggregates limits to conservative floors, pins each `sessionId` to one backend for KV-cache locality, and overflows to a healthy sibling on retryable availability failures (`network_failure`, `server_error`, `rate_limit`, `deadline_exceeded`) while never overflowing terminal errors or `resource_interrupted` attempts |

## §provider-capacity-admission Capacity and prompt measurement

`countPromptTokens` returns a `PromptTokenMeasurement` discriminated by `kind`:

| `kind` | Source & semantics |
|---|---|
| `"exact"` | Measured by the serving vocabulary (such as llama-server `/v1/chat/completions/input_tokens` or `Mock`) |
| `"upper_bound"` | Conservative maximum across a `Pool` of exact counters |
| `"estimate"` | Character heuristic (`ceil(codePoints / 2)`, `source: "heuristic:chars2"`) when no exact endpoint exists or when the endpoint degrades |
| `"unavailable"` | No measurement available |

`assessRequestCapacity` computes:

- `inputCapacity = min(maxInputTokens, contextWindow - outputBudget)` (the soft curation reservation line).
- `inputWall = min(maxInputTokens, contextWindow - outputFloor)` (the hard physical wall; when `outputBudget` is tightened below `outputFloor`, the floor tightens with it).
- `decision`: `"reject"` only when `prompt.kind === "exact"` and `prompt.tokens > inputWall`; `"defer"` when a non-exact measurement exceeds `inputWall` or measurement is unavailable; `"admit"` otherwise.
- `responseMax`: the flexed wire output allowance (`min(maxOutputTokens, contextWindow - prompt.tokens - 256)` bounded below by `outputFloor` for exact measurements, or bounded above by `outputBudget` for estimates).

## §provider-monetary-evidence Usage and monetary accounting

Every physical attempt settles a `ProviderRequestAccounting` record (`{ provider, model, outcome, status?, usage?, cost }` under {§provider-request-accounting}):

- `normalizeUsage` validates non-negative safe integers, recovers additive reasoning when `prompt + completion + reasoning === total`, derives a single missing input cache partition (`noCacheTokens`, `cacheReadTokens`, `cacheWriteTokens`) when the other two and total are known, and rejects contradictory counters (`UsageDetailError`) while preserving valid outer totals. On Google and Vertex `usageMetadata` (proto3 JSON default-value omission), omitted `cachedContentTokenCount` alongside reported `promptTokenCount` records `0` cached tokens (`cache_write_tokens: 0`), and omitted `thoughtsTokenCount` when `totalTokenCount === promptTokenCount + candidatesTokenCount` records `0` reasoning tokens; on Anthropic Messages (`message_start` / `message_delta`) and Bedrock Converse (`metadata.usage`), additive uncached `input_tokens` / `inputTokens` combine with `cache_read_input_tokens` / `cacheReadInputTokens` and `cache_creation_input_tokens` / `cacheWriteInputTokens` (defaulting omitted cache fields to `0` and recording `0` reasoning tokens when no thinking blocks were emitted on structured-thinking APIs); on `llama-server` (`metadata.timings`), omitted `cache_n` records `0` cached tokens (`cache_write_tokens: 0`); and on OpenAI Responses (`response.completed`), `response.usage` preserves reported cache and `0`-reasoning breakdowns.
- Cost precedence resolves in order:
  1. Direct provider charge evidence (`kind: "charged"`, e.g. OpenRouter `usage.cost` and BYOK `upstream_inference_cost`, or OpenAI-compatible gateway `usage.cost`).
  2. Direct provider response estimate (`kind: "estimated"`, e.g. DeepInfra or OpenAI-compatible gateway `usage.estimated_cost`).
  3. Operator rate override (`PLURNK_PROVIDERS_COST_INPUT`, `PLURNK_PROVIDERS_COST_OUTPUT`, `PLURNK_PROVIDERS_COST_REASONING`, `PLURNK_PROVIDERS_COST_CACHE_READ`, `PLURNK_PROVIDERS_COST_CACHE_WRITE`) over catalog rates (`kind: "estimated"`), or standalone rates on local/uncataloged routes when `INPUT` and `OUTPUT` are both set.
  4. Catalog rates (`kind: "estimated"`). When a model has a distinct rate for a token category (`reasoning`, `cacheRead`, `cacheWrite`) that the response omitted, cost resolves to `kind: "unknown"` rather than guessing.
- `aggregateProviderAccounting` sums `usage` and `costUsd` across requests, returning `null` for `usage` or `costUsd` when any request's usage or cost is unknown while preserving `knownUsage` and `knownCostUsd` subtotals.

## §provider-sdk-boundary SDK and transport boundary

`ModelProvider.ts` delegates streaming, protocol framing, vendor request assembly, per-provider model compatibility flags (`@earendil-works/pi-ai/providers/<slug>.models`), header normalization (`headersToRecord`), interruptible backoff (`sleep`), token estimation (`estimateMessageTokens`), and context-overflow pattern matching (`getOverflowPatterns`) to `@earendil-works/pi-ai` across all supported APIs (`anthropic-messages`, `openai-completions`, `openai-responses`, `google-generative-ai`, `google-vertex`, `bedrock-converse-stream`), lazy-loading the transport module and each vendor API stream only on the first outbound dispatch targeting that API so boot, readiness checks, and single-provider daemons never pull unused vendor SDKs into RAM:

- Prompt cache affinity (`PLURNK_PROVIDERS_CACHE_AFFINITY=1`) projects each provider's documented session key (`sessionId` -> `prompt_cache_key` / `x-session-id` / `x-session-affinity`).
- Explicit prompt-cache write policy (`PLURNK_PROVIDERS_CACHE_WRITE_POLICY`, default `conversation`: `conversation | stable-system | off`) governs explicit cache breakpoints (`cache_control: { type: "ephemeral" }` on Anthropic, MiniMax Anthropic, and OpenRouter Anthropic routes; `cachePoint: { type: "default" }` on Bedrock Claude prompt-caching routes; `prompt_cache_options: { mode: "explicit" }` with `prompt_cache_breakpoint: { mode: "explicit" }` on OpenAI GPT-5.6+ routes, including OpenRouter `openai/*`), suppressed on stateless `callKind: "bare"` calls:
  - `off` (and `callKind: "bare"`): zero explicit cache breakpoints; on OpenAI GPT-5.6+ routes `prompt_cache_options: { mode: "explicit" }` is still sent with zero breakpoints so implicit paid cache writes are disabled.
  - `stable-system`: one breakpoint on the final leading `system` instruction.
  - `conversation`: splits caller-delimited `userCachePrefixes` on historical `user` messages into separate content blocks (mapping source `ChatMessage` indices across coalesced `tool_result` + `user` wire blocks on Anthropic and Bedrock) so prior turns' cached durable log blocks retain their exact block boundaries. Ephemeral-breakpoint routes (`cache_control` / `cachePoint`) place breakpoints on the final leading `system` instruction, the penultimate conversation message, and the durable prefix boundary before any volatile per-turn status tail in the final `user` message (including on the preceding `tool_result` block when coalesced ahead of a zero-prefix status tail, or the full final `user` message when no volatile tail is delimited), staying within three breakpoints per request; OpenAI GPT-5.6+ explicit routes keep monotonic `prompt_cache_breakpoint` markers on the final leading `system` instruction and each durable `tool` / `user` prefix boundary across turns so prior segment boundaries remain stable while writing only new uncached prefixes.
- Output token allowance (`responseMax ?? outputBudget`) is enforced both in flight during streaming (aborting a runaway stream once mid-stream reported output tokens or conservative token lower-bound `floor(estimateMessageTokens(partial) / 2)` exceeds the granted allowance) and on final reported `usage.outputTokens`.

## §provider-effort Reasoning effort and readable trace

`PLURNK_PROVIDERS_EFFORT` selects one portable policy (`off`, `adaptive`, `low`, `medium`, `high`, `xhigh`, `max`, {§proposal-and-model-contracts}):

- `catalogEfforts(providerInfo, modelInfo, env)` intersects the model's cataloged effort vocabulary (extended by `PLURNK_PROVIDERS_PROVIDER_<ID>_REASONING_EFFORTS` for reasoning models) with what the provider adapter can preserve on the wire.
- On `adaptive`, routes with native adaptive reasoning (such as Anthropic adaptive thinking or Gemini thinking) request their native adaptive posture; graded effort routes use `PLURNK_PROVIDERS_EFFORT_FALLBACK` (default `high`) when supported by the model's effort set.
- When `PLURNK_PROVIDERS_REASONING_BUDGET` is set alongside `adaptive`, budget-capable routes send the token budget (`thinkingBudgets` / `thinking.budget_tokens` / `thinkingConfig.thinkingBudget` / `reasoning.max_tokens`); setting a fixed effort alongside `PLURNK_PROVIDERS_REASONING_BUDGET` is rejected at construction. On Google routes where `maxOutputTokens` is shared across `thoughtsTokenCount` and `candidatesTokenCount`, `thinkingConfig.thinkingBudget` is bounded by `maxOutputTokens - outputFloor` (or `maxOutputTokens - 1` when tightened below `outputFloor`) so visible output headroom is reserved.
- On detected llama-server routes, `off` and `adaptive` send `chat_template_kwargs: { enable_thinking: false | true }`, and fixed efforts declared in `PLURNK_PROVIDERS_REASONING_EFFORTS` add `reasoning_effort`.

## §provider-configuration Environment configuration and envelope

| Knob | Default / Form | Effect |
|---|---|---|
| `PLURNK_PROVIDERS_OUTPUT_BUDGET` | `35%` (`<pct>%` or positive integer tokens) | Soft output reservation subtracted from `contextWindow` to form `inputCapacity` |
| `PLURNK_PROVIDERS_OUTPUT_FLOOR` | `10%` (`<pct>%` of effective output ceiling or integer tokens) | Hard minimum output allowance subtracted from `contextWindow` to form `inputWall` |
| `PLURNK_PROVIDERS_REASONING_BUDGET` | empty (`<pct>%` or integer tokens, `< outputBudget`) | Explicit thinking token budget under `adaptive` effort |
| `PLURNK_PROVIDERS_EFFORT` / `EFFORT_FALLBACK` | `adaptive` / `high` | Portable reasoning effort selector and graded-route fallback |
| `PLURNK_PROVIDERS_FETCH_TIMEOUT_MS` / `OPERATION_TIMEOUT_MS` | `600000` / `2700000` ms | Discovery/tokenizer HTTP timeout and total operation wall-clock timeout |
| `PLURNK_PROVIDERS_PROBE_ATTEMPTS` / `PROBE_DELAY_MS` | `3` / `250` ms | Local endpoint `/models` probe attempts and initial backoff |
| `PLURNK_PROVIDERS_RETRY_ATTEMPTS` | `3` | Maximum automatic retry attempts for retryable transport failures |
| `PLURNK_PROVIDERS_MAX_CONCURRENCY` | `-1` (unbounded when unprobed, or positive integer) | Per-endpoint inference lane allowance, automatically bounded by probed physical endpoint slots ({§provider-inference-admission}) |
| `PLURNK_PROVIDERS_LANE_BURST_MS` | `300000` (`-1` run-to-completion, `0` strict FIFO, or `1..MAX_TIMER_MS` ms) | Active session affinity budget on a finite-lane endpoint before yielding to waiting peers ({§provider-inference-admission}) |
| `PLURNK_PROVIDERS_LANE_HANDOFF_MS` | `15000` (`0..MAX_TIMER_MS` ms) | Bounded inter-turn idle handoff reservation on a finite-lane endpoint while the same session executes tools ({§provider-inference-admission}) |
| `PLURNK_PROVIDERS_COST_<CATEGORY>` | empty (non-negative USD per 1M tokens for `INPUT`, `OUTPUT`, `REASONING`, `CACHE_READ`, `CACHE_WRITE`) | Per-category operator rate overrides merged over catalog rates ({§provider-monetary-evidence}) |
| `PLURNK_PROVIDERS_INPUT_MODALITIES` / `PLURNK_PROVIDERS_PROVIDER_<ID>_INPUT_MODALITIES` | unset/empty (`none` or comma-separated subset of `image`/`vision`, `audio`, `video`, `pdf`) | Explicit native input attachment modalities overriding cataloged or probed endpoint metadata ({§model-fact-resolution}) |
| `PLURNK_PROVIDERS_ATTRIBUTION_HEADERS` / `PLURNK_PROVIDERS_PROVIDER_<ID>_ATTRIBUTION_HEADERS` | unset/empty (`off` or comma-separated subset of `workspace`, `workspace-id`, `session`, `session-id`, `actor`, `loop`, `turn`, `call-kind`, `module`) | Explicit opt-in allowlist for outbound `X-Plurnk-*` call-attribution HTTP headers ({§provider-request-authority}); default emits none |
| `PLURNK_PROVIDERS_RAWBODY` | `0` (`0 \| 1`) | Retains redacted raw request/response forensic bodies in `forensicEvidence` |

- Every knob in `PROVIDERS_KNOBS` is documented in `plurnk-providers/.env.defaults` and supports case-insensitive per-alias suffix scoping (`<KNOB>_<ALIAS>`) via `scopeEnvToAlias(env, alias)`.
- Sampling knobs (`TEMPERATURE`, `TOP_P`, `TOP_K`, `PRESENCE_PENALTY`, `FREQUENCY_PENALTY`, `SEED`, `REPEAT_PENALTY`, `REPEAT_LAST_N`, `DRY_MULTIPLIER`, `DRY_BASE`, `DRY_ALLOWED_LENGTH`) validate at construction; caller `sampling` overrides configured defaults on a per-call basis, and `DRY_MULTIPLIER=0` suppresses all DRY fields.
- `instantiateProvider` resolves cataloged providers and `ollama` in-framework before scanning `node_modules` for first-party `@plurnk/*` provider extensions ({§extension-discovery}). `providerReadiness(provider, env)` and `routeReadiness(route, env)` report missing credentials or endpoint configuration without exposing secret values.

## §model-fact-resolution Route facts and local probes

| Route family | Fact authority |
|---|---|
| Cataloged cloud provider (`catalogProvider.ts`) | `resolveModel(provider, model)` from `@plurnk/plurnk-models` (with optional `PLURNK_PROVIDERS_INPUT_MODALITIES` / `PLURNK_PROVIDERS_PROVIDER_<ID>_INPUT_MODALITIES` override), capped by optional `PLURNK_PROVIDERS_CONTEXT_WINDOW`. Uncataloged models on a catalog provider (or static custom `openai-compatible` declarations setting `PLURNK_PROVIDERS_CONTEXT_WINDOW` without `LLAMA_SERVER=1`) require an explicit `PLURNK_PROVIDERS_CONTEXT_WINDOW`. Catalog credential names (`info.env`), `PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_ENV` (one exact variable name, never a comma list), or `PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_FILE` (mutually exclusive with `_API_KEY_ENV`; an absolute path to a non-empty regular UTF-8 file `<= 64 KiB` trimmed of one trailing `\r?\n`, validated offline and re-read on provider generation advance) supply authentication. |
| Local / compatible endpoint (`compatibleProvider.ts`) | Serves uncataloged `openai/*` routes and custom `PLURNK_PROVIDERS_PROVIDER_<ID>` declarations with `ADAPTER=llama-server` (or `ADAPTER=openai-compatible` when unpinned by static `PLURNK_PROVIDERS_CONTEXT_WINDOW` or with `LLAMA_SERVER=1`), resolving base URL (`PLURNK_BASEURL_<alias>` > `PLURNK_PROVIDERS_PROVIDER_<ID>_BASE_URL` > `<ID>_BASE_URL`) and isolated bearer authentication (`PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_ENV` or `PLURNK_PROVIDERS_PROVIDER_<ID>_API_KEY_FILE`, optional when unset, never reading `OPENAI_API_KEY` or `OPENAI_BASE_URL` on non-`openai` providers). Probes `GET <baseUrl>/models` for `n_ctx` / `max_model_len` / `context_length` and `input_modalities` / `architecture.input_modalities` / `modalities.input` (normalizing `vision` to `image`). When llama-server is detected (`meta.n_ctx`, `ADAPTER=llama-server`, or `LLAMA_SERVER=1`), probes `/props` for `total_slots` (bounding endpoint inference concurrency via {§provider-inference-admission} while omitting `id_slot` so llama-server's native prefix-similarity and idle-slot scheduler assigns slots), `eos_token`, and `modalities.{vision,audio}`, and measures prompts via `/v1/chat/completions/input_tokens`, forwarding the provider's configured `Authorization` header across every probe, tokenizer, and completion call; explicit `PLURNK_PROVIDERS_INPUT_MODALITIES` / `PLURNK_PROVIDERS_PROVIDER_<ID>_INPUT_MODALITIES` overrides probed modalities. |
| Built-in Ollama rail (`ollama.ts`) | Probes `POST <origin>/api/show` for `*.context_length`, capped by optional `PLURNK_PROVIDERS_CONTEXT_WINDOW`, and dispatches chat completions to `<origin>/v1/chat/completions`. |
| Operator probe scripts (`scripts/`) | `providers-ping.mjs` probes one cheapest declared route per keyed provider and writes redacted JSON evidence; `token-envelope-probe.mjs` probes explicit aliases across configured or physical output limits. |

## §provider-request-authority Request controls

- Caller `sampling` fields cannot override protocol-owned fields (`model`, `messages`, `stream`, `tools`, `tool_choice`, `toolConfig`, `response_format`, `logprobs`, `top_logprobs`).
- `"emission"` requests declare the single `mcp` wire tool (`MCP_WIRE_TOOL`), an empty `tools: []` array is never sent, and `"bare"` calls omit all tool fields (`tools`, `tool_choice`, `toolConfig`).
- Multimodal `file` parts (`image/*`, `application/pdf`, `audio/*`, `video/*`) project onto each API's native wire blocks across `user` and `tool` messages (`openai-completions` `image_url` / `file` / `input_audio`, `openai-responses` `input_image` / `input_file` / `input_audio`, `anthropic-messages` `image` / `document` in both `user` and `tool_result` content, `google-generative-ai` `inlineData` with media-accurate tool-result captions, and `bedrock-converse-stream` `image` / `document` / `audio` / `video` blocks).
- Provider-signed assistant replay metadata (`ChatMessage.replay` carrying `{ api, provider, model, thinking?, textSignature? }` and `WireToolCall.thoughtSignature`, extracted into `assistantRaw.wire` from signed `thinking` / `redacted` blocks, Gemini `thought: true` summaries, `textSignature`, and `thoughtSignature` while excluding raw OpenAI-completions reasoning field tags) rehydrates onto `pi-ai` `AssistantMessage` blocks so same-provider/same-model turns replay native reasoning continuity (Anthropic/Bedrock signed `thinking` / `redacted_thinking`, OpenAI Responses encrypted reasoning items, OpenRouter `reasoning_details`, and Google `thought` + `thoughtSignature`), while cross-model turns strip incompatible signatures automatically and Google `model` history turns whose first `functionCall` part lacks a valid `thoughtSignature` (such as synthetic initialization turns, cross-model switches, or curated turns where the leading call changed) fall back to `"skip_thought_signature_validator"` on the first `functionCall` part; consecutive `user` messages on Anthropic, Bedrock, and Google (such as `tool_result` / `functionResponse` followed by `user` log/status, folded into the final `functionResponse` on Google so `functionResponse` turns remain pure) merge in order.
- `PLURNK_PROVIDERS_SERVICE_TIER` and `PLURNK_PROVIDERS_TOP_LOGPROBS` project onto native SDK requests only when the route's SDK documents the control; unsupported controls emit a single `PLURNK_REQUEST_CONTROL_UNSUPPORTED` process warning and are omitted from the wire.
- OpenRouter requests attach `HTTP-Referer` and `X-OpenRouter-Title` from `PLURNK_PROVIDERS_PROVIDER_OPENROUTER_APP_URL` (validated as an absolute HTTP(S) URL) and `PLURNK_PROVIDERS_PROVIDER_OPENROUTER_APP_NAME`.
- Outbound call-attribution HTTP headers (`X-Plurnk-Workspace`, `X-Plurnk-Workspace-Id`, `X-Plurnk-Session`, `X-Plurnk-Session-Id`, `X-Plurnk-Actor`, `X-Plurnk-Loop-Id`, `X-Plurnk-Turn-Id`, `X-Plurnk-Call-Kind`, and module-contributed `X-Plurnk-Meta-<key>`) are strictly opt-in per provider or alias (`PLURNK_PROVIDERS_PROVIDER_<ID>_ATTRIBUTION_HEADERS` / `PLURNK_PROVIDERS_ATTRIBUTION_HEADERS[_<alias>]`, with `off` suppressing an inherited provider-wide setting). When unset or empty, zero `X-Plurnk-*` headers are emitted. Projected values strip ASCII control characters, UTF-8 percent-encode non-ASCII characters, and clamp to 256 characters; module metadata keys must match `^[a-z0-9][a-z0-9-]{0,63}$` (at most 16 entries per call), and static auth/routing headers always take precedence over projected attribution headers. Attribution headers apply only to model `generate()` requests, never to `/models`, `/props`, or `/tokenize` probes.

## §provider-failure-normalization Failure normalization and evidence

All transport and response failures normalize into `ProviderError` carrying an RFC 9457 Problem Details payload (`https://problems.plurnk.xyz/provider/<providerId>/<kind>`, {§diagnostic-observation}):

| `ProviderErrorKind` | HTTP / trigger | Problem status | `retryable` | Extensions |
|---|---|---|---|---|
| `unauthorized` | 401, 403, 511, or SSE authentication/permission error | 401 / 403 / 511 | `false` | `cause` |
| `quota_exceeded` | 402 or billing/credit/quota exhaustion on 200 SSE / 400 / 403 / 429 | 402 | `false` | `cause`, optional `providerStatus` |
| `rate_limit` | Transient 429 or SSE rate-limit error | 429 | `true` | `cause` |
| `capacity_exceeded` | Preflight exact wall overflow, 413, or upstream context-length error on 200 SSE / 400 / 422 / 500 / 502 | 413 | `false` | `cause`, optional `providerStatus` |
| `request_rejected` | Deterministic 4xx (including 409 without `x-should-retry: true`), 501 / 505 / 510, or 200 SSE / 500 / 502 template/validation/capability error | 400..510 | `false` | `cause` |
| `server_error` | Transient 5xx (`500`, `502`–`504`, `506`–`509`, `520`–`529`) or SSE `overloaded_error` / `server_error` (`title: "Provider server error"`) | 500..599 | `true` | `cause`, optional `attempt` |
| `network_failure` | Unsettled transport (`status === 0`), socket/TLS/proxy error, or mid-stream disconnect | 503 | `true` | `cause`, optional `attempt` |
| `deadline_exceeded` | 408, `TimeoutError`, `PLURNK_PROVIDERS_FETCH_TIMEOUT_MS`, or `PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS` | 408 / 504 | `true` | `cause`, optional `attempt` |
| `resource_interrupted` | `finishReason === "resource_interrupted"` | 503 | `true` | `attempt` |
| `generation_failed` | `finishReason === "error"` | 502 | `false` | `attempt` |
| `invalid_response` | Malformed 2xx payload, missing finish reason, local decode fault, invalid usage, or output exceeding granted allowance | 502 | `false` | `cause`, optional `attempt` |
| `model_refused` | Upstream safety/content refusal finish reason (`content_filter`) or prompt block | 422 | `false` | `cause` or `attempt` |

- Outbound HTTP requests honor `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, and `NO_PROXY`.
- Compound `<primary>.<native>` raw stop reasons (such as OpenRouter `native_finish_reason` pairs `tool_calls.STOP`, `tool_calls.completed`, `tool_calls.tool_use`, `stop.STOP`, `stop.end_turn`, `length.MAX_TOKENS`, `stop.MALFORMED_RESPONSE`, `stop.SAFETY`, and OpenAI Responses `incomplete.max_output_tokens` / `incomplete.content_filter`) retain the full `<primary>.<native>` string on `rawFinishReason` while honoring upstream `resource_interrupted`, `content_filter`, malformed/unknown `error`, and `length` suffixes and classifying clean native suffixes (`STOP`, `completed`, `end_turn`, `tool_use`) by `<primary>`.
- Transient HTTP failures, upstream malformed-decoder aborts (`MALFORMED_RESPONSE`, `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, including compound `<primary>.<malformed>` pairs), and reasoning-only `MAX_TOKENS` cutoffs with empty visible content and zero tool calls retry up to `PLURNK_PROVIDERS_RETRY_ATTEMPTS` inside the provider (stepping down Google thinking posture on retry when reasoning starved visible output); if a stream fails after emitting partial visible output and a retry succeeds, a `provider_retry` notice is attached.
- Problem `detail` and structured `cause.causeMessage` strings are bounded to `PLURNK_PROVIDERS_ERROR_DETAIL_LIMIT` characters without leaking raw payloads or headers.

## §provider-inference-admission Inference admission and lanesmanship

`InferenceAdmission.forEndpoint(endpoint, maxConcurrency, options?)` coordinates physical inference lanes across all `Provider` instances targeting the same canonical endpoint URL (`PLURNK_PROVIDERS_MAX_CONCURRENCY`, default `-1` unbounded, or a positive safe integer), exposed to schedulers via `Provider.acquireLane(options)` and `Provider.laneGate`:

- `effectiveMaxConcurrency(configuredLimit, physicalSlots)` reconciles operator policy with probed physical endpoint slot capacity (`GET /props` `total_slots` on llama-server routes, `null` when unprobed): `-1` adopts `physicalSlots` when probed (remaining `-1` when `null`), and a positive `configuredLimit` resolves to `min(configuredLimit, physicalSlots)` when probed.
- **Pre-packet lease & timeout exclusion**: A caller (such as Core's turn scheduler) may acquire an `InferenceLaneLease` before workspace materialization and packet assembly and pass it to `assessRequestCapacity` and `generate`; standalone `generate()`, `countPromptTokens()` (on local `/v1/chat/completions/input_tokens`), and `tokenize()` coordinate through the same endpoint gate automatically. `PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS` ticks only while executing actively after lane acquisition (including retry backoff delays), never while queued waiting for a physical lane, and `observeRequest` does not fire while queued.
- **KV-aware session burst & immediate yield**: On finite-lane endpoints (`limit > 0`), `lease.handoff()` releases the active lane into a bounded inter-turn reservation for `sessionId` (`PLURNK_PROVIDERS_LANE_HANDOFF_MS`, default `15000` ms) while the session remains within its active burst window (`PLURNK_PROVIDERS_LANE_BURST_MS`, default `300000` ms; `-1` = unlimited run-to-completion; `0` = strict turn-by-turn FIFO). Re-acquiring within the handoff window preserves the warm KV slot without evicting peers; calling `handoff.yield()` (on loop conclusion, `202` park, HITL gate, `BARE`, or exec hold), exhausting `LANE_BURST_MS` while a peer waits, or exceeding `LANE_HANDOFF_MS` of inter-turn idleness releases the slot immediately to the next queued FIFO waiter.
- **Queue visibility, cancellation, and shared `429` cooldown**: Queued waiters receive live `onQueueChange` position/depth transitions and are removed immediately in $O(1)$ on `AbortSignal` cancellation without consuming capacity or retaining signal listeners. Retry backoff relinquishes the physical lane via `lease.suspend()` before sleeping and re-acquires for the next attempt; HTTP `429` responses record a per-model cooldown (`noteRateLimit`) on the endpoint gate so queued sessions targeting the same rate-limited model do not stampede during `Retry-After` while other models remain unaffected.
- Within one configuration generation, conflicting effective allowances across aliases targeting the same canonical endpoint throw at construction; aliases that resolve to the same effective allowance (such as `-1` alongside explicit `1` on a 1-slot llama-server) share the gate.
- Advancing the configuration generation (`InferenceAdmission.advanceGeneration`) on operator `.env` reload or observing a changed physical `total_slots` under unchanged operator policy resizes the existing endpoint scheduler in place: growing immediately wakes queued FIFO waiters up to the new allowance, and shrinking evicts surplus idle reservations and lets surplus in-flight leases finish naturally before admitting queued work.
