# @plurnk/plurnk-providers

Model-provider contract, capacity/cost accounting, and transport adapters over `@earendil-works/pi-ai` and OpenAI-compatible / `llama-server` / `ollama` HTTP endpoints. Emission requests declare the single structured `MCP_WIRE_TOOL`; `"bare"` calls omit tools.

## Entry points

| Subpath | Surface |
| --- | --- |
| `@plurnk/plurnk-providers` | Node provider registry (`loadActiveProvider`, `instantiateProvider`, `discover`), `ModelProvider`, `Pool`, `InferenceAdmission`, `Mock`, readiness/capacity helpers, and `@plurnk/plurnk-aliases` re-exports. |
| `@plurnk/plurnk-providers/openai` | Standalone OpenAI-compatible `ModelProvider` adapter and core types (`ModelProviderConfig`, `Provider`, `ChatMessage`, `ProviderResponse`) without catalog discovery. |
| `@plurnk/plurnk-providers/accounting` | Runtime-neutral usage and USD cost aggregation (`aggregateProviderAccounting`, `estimateProviderCost`). |
| `@plurnk/plurnk-providers/errors` | Runtime-neutral `ProviderError` and retryable error classification. |

## Configuration

Store provider API keys in the encrypted daemon store (`plurnk-service config set <KEY>`) or login shell, and declare model routes in `~/.config/plurnk/.env`:

```dotenv
PLURNK_MODEL_fast=deepinfra/zai-org/GLM-5.3-Flash
PLURNK_MODEL=deepseek/deepseek-v4-flash,fast
PLURNK_MODEL_CHILD=fast
```

| Variable | Purpose |
| --- | --- |
| `PLURNK_MODEL` | Active model selector: `<alias>`, `<provider>/<model>`, or comma-separated fallback chain. |
| `PLURNK_MODEL_CHILD` | Default selector for delegated child sessions (unset inherits the parent session's route). |
| `PLURNK_MODEL_<alias>`, `PLURNK_BASEURL_<alias>` | Named route or chain declaration (case-folded) and per-alias endpoint URL override. |
| `PLURNK_PROVIDERS_<KNOB>[_<alias>]` | Capacity (`OUTPUT_BUDGET` `35%`, `OUTPUT_FLOOR` `10%`, `CONTEXT_WINDOW`, `MAX_CONCURRENCY`, `LANE_BURST_MS`, `LANE_HANDOFF_MS`), reasoning (`EFFORT` `adaptive`, `EFFORT_FALLBACK` `high`, `REASONING_BUDGET`, `REASONING_RESPONSE_STYLE`), sampling, caching (`CACHE_AFFINITY`, `CACHE_WRITE_POLICY`), cost overrides, `RAWBODY`, and `ERROR_DETAIL_LIMIT`. |
| `PLURNK_PROVIDERS_PROVIDER_<name>_*` | Declare or override provider `ADAPTER` (defaults to `openai-compatible` when `BASE_URL` is declared alone), `SHAPE` (`responses` \| `completions`), `BASE_URL`, mutually exclusive `API_KEY_ENV` or `API_KEY_FILE` (defaulting to `<NAME>_API_KEY` / `<CRED>_FILE`), `COST_<CATEGORY>`, `REASONING_EFFORTS`, `INPUT_MODALITIES`, and `ATTRIBUTION_HEADERS`. |

First-party `@plurnk/*` provider extensions declare `plurnk: { "kind": "provider", "name": "<id>" }` and default-export `ProviderExtension`. See [`SPEC.md`](SPEC.md), [`.env.defaults`](.env.defaults), and [`docs/models.md`](docs/models.md).
