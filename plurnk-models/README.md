# @plurnk/plurnk-models

Read-only `@possumtech/sqlrite` SQLite snapshot of [Models.dev](https://models.dev/) provider and model metadata (`catalog.db`). Importing and querying the catalog retains zero full-catalog JS heap and makes zero implicit network requests at startup or inference.

```ts
import { lookup, queryCatalog } from "@plurnk/plurnk-models";

const info = lookup("openrouter", "deepseek/deepseek-v4.1-flash");
const page = queryCatalog({ providers: ["openai", "anthropic"], search: "sonnet", offset: 0, limit: 20 });
```

## Exports

| Slice | Exports | Contract |
| --- | --- | --- |
| Model & provider lookup | `lookup(provider, model)`, `resolveModel(provider, model)`, `lookupCanonicalModel(modelId)`, `parseRoutedModelId(modelId)`, `lookupProvider(provider)`, `providerNameFromCatalogId(id)` | Exact `(provider, model)` lookup (`ModelInfo \| null`), unambiguous suffix resolution, offline canonical/stem lookup for BYO compatible endpoints, router-decorated ID parsing, and provider adapter/env/endpoint metadata (`ProviderInfo \| null`). |
| Indexed SQLite discovery | `listProviders()`, `listCatalogProviders()`, `queryCatalog(query)` | Paginated SQLite search, cost filtering, and sorting (`selector`, `cost-asc`, `cost-desc`, `context-desc`) without full-heap materialization. |
| XDG cache overlay | `updateCatalogCache(cachePath, options?)`, `loadCatalogCache(cachePath)`, `resetCatalog()` | Explicit ETag-conditional refresh of `$XDG_CACHE_HOME/plurnk/models.db` (`update` / `/update`) and read-only SQLite `ATTACH` overlay preferring whichever snapshot is newer. |
| Snapshots & credentials | `catalogSnapshot()`, `providerCatalogSnapshot()`, `projectCatalog(raw)`, `PROVIDER_ADAPTERS`, `isProviderAdapter(v)`, `isProviderCredentialName(name)`, `providerCredentialEnvNames()` | On-demand full maps, Models.dev snapshot projection, supported adapter names, and credential variable classification (excluding non-secret coordinates such as `AWS_REGION`). |

To refresh the shipped build-time snapshot: `npm install --save-dev @opencode-ai/models@latest -w plurnk-models --no-audit --no-fund && npm run build -w plurnk-models`. See [`SPEC.md`](SPEC.md).
