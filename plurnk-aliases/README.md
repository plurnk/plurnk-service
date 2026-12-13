# @plurnk/plurnk-aliases

Provider-free parser for `PLURNK_MODEL_<alias>` declarations, `PLURNK_BASEURL_<alias>` endpoint overrides, `PLURNK_MODEL` / `PLURNK_MODEL_CHILD` selectors, and comma-separated fallback route chains. Re-exported by `@plurnk/plurnk-providers`.

```ts
import {
    candidatesOfSpec,
    parseAliasesFromEnv,
    resolveActiveRoute,
    resolveActiveRouteChain,
    resolveChildRoute,
    resolveChildRouteChain,
    resolveModelSelector,
    resolveModelSelectorChain,
    selectorNeedsAliases,
    type ModelRoute,
    type ProviderAlias,
    type ProviderSpec,
} from "@plurnk/plurnk-aliases";

const aliases: ProviderAlias[] = parseAliasesFromEnv();
const active: ProviderSpec | null = resolveActiveRoute(); // PLURNK_MODEL
const child: ProviderSpec | null = resolveChildRoute();   // PLURNK_MODEL_CHILD (null = inherit)
const spec: ProviderSpec | null = resolveModelSelector("fast,openai/gpt-5", aliases);
```

- **Route syntax:** The first `/`-delimited segment is `provider`; the remainder is `model` (which may itself contain `/`). Comma-separated selectors expand declared aliases in order and deduplicate candidate leaves (`candidatesOfSpec`, `resolve*Chain`).
- **Case-folding & validation:** Alias suffixes fold to lowercase (`PLURNK_MODEL_CHILD` is reserved as the child-session selector). Case-folding collisions, alias cycles, `PLURNK_BASEURL_*` overrides without a direct single-route `PLURNK_MODEL_<alias>`, and invalid `PLURNK_MODEL` / `PLURNK_MODEL_CHILD` values throw `ConfigurationError`.

See [`SPEC.md`](SPEC.md).
