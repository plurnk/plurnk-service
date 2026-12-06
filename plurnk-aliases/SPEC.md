# `@plurnk/plurnk-aliases` Specification

Runtime-free parser for PLURNK model selectors and the model-alias environment cascade.

## §alias-declaration Alias declaration

Model aliases and active selectors are declared in the environment (`Record<string, string | undefined>`):

| Variable | Form | Contract |
|---|---|---|
| `PLURNK_MODEL_<alias>` | `<selector>[,<selector>...]` | Declares a reusable route or ordered failover chain under `<alias>`. Each `<selector>` is either a direct `<provider>/<model>` route (`<provider>` before the first `/`, `<model>` remainder which may itself contain `/` such as `openrouter/openai/gpt-5`) or another declared `<alias>`. Referenced alias chains flatten in order, deduplicate leaf routes while retaining each leaf alias's own endpoint and tuning scope, and reject cycles or unknown aliases. |
| `PLURNK_BASEURL_<alias>` | Absolute HTTP(S) URL | Optional per-alias endpoint override paired with a direct `<provider>/<model>` `PLURNK_MODEL_<alias>` declaration. |
| `PLURNK_MODEL` | `<selector>[,<selector>...]` | Selects the active root route or ordered failover chain. Empty values mean unset. |
| `PLURNK_MODEL_CHILD` | `<selector>[,<selector>...]` | Optional default child route or ordered failover chain; omitted means inherit from parent. |

Alias names match `/^[a-zA-Z0-9_-]+$/` and normalize to lowercase.

## §alias-parse Selector resolution

| Entry point | Input | Resolution |
|---|---|---|
| `parseAliasesFromEnv(env)` | Environment map | Validates all `PLURNK_MODEL_*` and `PLURNK_BASEURL_*` keys, rejecting case-folding collisions (`PLURNK_MODEL_fast` and `PLURNK_MODEL_FAST`), empty comma segments, malformed routes, undeclared alias references, alias cycles, composite-alias `PLURNK_BASEURL_<alias>` attachments, and dangling `PLURNK_BASEURL_<alias>` overrides with no matching `PLURNK_MODEL_<alias>`. |
| `resolveModelSelector(selector, aliases)` | Selector string | Resolves an exact `<provider>/<model>` route, a declared alias, or a comma-separated ordered chain (`candidates` attached when multi-route), returning `null` when malformed or unknown. |
| `resolveModelSelectorChain(selector, aliases)` | Selector string | Resolves `selector` into the flattened, deduplicated ordered leaf `readonly ProviderSpec[]` chain (`null` when malformed or unknown). |
| `resolveActiveRoute(env)` / `resolveActiveRouteChain(env)` | Environment map | Resolves `PLURNK_MODEL` into its `ProviderSpec` (and ordered leaf chain), or `null` when `PLURNK_MODEL` is unset. |
| `resolveChildRoute(env)` / `resolveChildRouteChain(env)` | Environment map | Resolves `PLURNK_MODEL_CHILD` into its `ProviderSpec` (and ordered leaf chain), or `null` when omitted. |

`ModelRoute` (`{ alias?, provider, model }`) is the wire-safe projection; `ProviderSpec` (`ModelRoute & { baseUrl?, candidates? }`) is the daemon-internal construction identity.
