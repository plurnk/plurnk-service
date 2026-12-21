# @plurnk/plurnk-client-kit — SPEC

## §client-interactive-commands Shared interactive client contracts

All first-party interactive surfaces (CLI, Term, and Web) share one DOM-safe, runtime-neutral command, completion, OAuth PKCE, config-option, status, and diagnostic projection layer in `@plurnk/plurnk-client-kit` ({§whitespace-contract}):

| Export | Surface contract |
| --- | --- |
| `INTERACTIVE_COMMANDS`, `FAMILY_SUBCOMMANDS_BY_FAMILY` | Authoritative slash-command inventory (`clientOnly?: "term" \| "web"` isolates local terminal/editor commands such as `/quit`, `/editor`, `/import`, `/script`, `/login`; `/logout` and `/storage` are available across interactive surfaces) and per-family subcommands (`members` omits `replace`; `env` on `"web"` omits local dotenv `import`). |
| `completeInteractiveCommand`, `longestCommonPrefix` | Deterministic multi-token prefix completion over commands, advertised MCP prompts, selector-scoped `/model <selector> <effort>`, `/child` (`inherit` first), `/mode` (`PROPOSAL_POLICIES`), `/storage` (`status`, `reclaim`), folder-aware `/learn --scope`, family subcommands/aliases, gates, loops, sessions, workspaces, inline `$<skill>`, and `plurnk.<op>`; `longestCommonPrefix` computes shared prefixes on Unicode code-point boundaries. |

### §client-composer-sigils Composer sigils, inline skills, and learn expansion

| Sigil / Input | `classifyComposerInput` / helper contract |
| --- | --- |
| Blank | `{ kind: "empty" }` |
| `?` / `? <text>` | `{ kind: "help" }` on bare `?`; `{ kind: "review", text }` when followed by text |
| `...` / `... <text>` | `{ kind: "continue", text }` |
| `:` / `: <stmt>` / `[await ]plurnk.<op>(` | `{ kind: "statement-empty" }` on bare `:`; `{ kind: "statement", text }` for `_plurnk/action` `op.exec` |
| `!` / `! <cmd>` | `{ kind: "shell-empty" }` on bare `!`; `{ kind: "shell", command }` |
| `/<name>[ <args>]` | `{ kind: "slash", name, argsText }` |
| Ordinary text | `{ kind: "prompt", text }`; `buildPromptBlocks(text, availableSkills)` splits enabled `$<skill>` references into interleaved `{ type: "text", text }` and `{ type: "skill", name }` ACP v2 blocks while keeping unknown `$tokens` as text; `expandLearnCommand` resolves `/learn [--scope project\|plurnk] [instructions]` (`plurnk` default when `projectRoot === null`, refusing `--scope project` without a folder). |

### §client-family-commands Slash argument tokenization and family command translation

- **Quote-preserving tokenization**: `tokenizeSlashArgs` preserves single-quoted literals, double-quoted strings with `\"`, `\\`, `\$`, `` \` `` escapes, and backslash-escaped whitespace while refusing unclosed quotes with a `400 https://problems.plurnk.xyz/client/usage` `ProblemDetails`.
- **Canonical family translation and formatting**: `parseFamilyCommand`, `formatFamilyRows`, and `formatFamilyResult` translate `mcp` (`--scope service\|workspace`, `oauth`, `secrets`, `skills`, `complete`), `skills` (`--scope service\|workspace`), `personas` (`--scope service\|workspace`), `members`, `env` (`--scope service\|session\|workspace`, `set`/`unset`), and `schedule` slash invocations to `_plurnk/action` calls and render identical tabular, pagination, and mutation summaries across CLI, Term, and Web.

### §client-collection-browsing Bounded collection filtering, pagination, and live candidate preview

- **Unified list contract (`FunctionalityListQuery` / `FunctionalityListResult`)**: Every `<scope>.<family>.list` action accepts `{ query?, state?, origin?, offset?, limit? }` (`limit` 1..100; omitting `limit` returns all matching definitions from `offset` onward). Responses carry `{ family, definitions, offset, total, nextOffset? }` with the same deterministic bounds invariant as `ModelCatalogPage` (`offset + definitions.length <= total`; `nextOffset` is present iff `offset + definitions.length < total`).
- **Unified discovery contract (`FunctionalityDiscoverQuery` / `FunctionalityDiscoverResult`)**: `discover` accepts optional `cursor` (opaque continuation token, 1..512 chars) and `limit` (1..100) alongside each family's declared filter/source inputs (`FunctionalityDiscovery.required` names inputs that stay mandatory alongside optional filters, e.g. `skills` requiring `source` with optional `query`; `mcp` allows empty-query registry browsing). Responses carry `{ family, candidates, total?, nextCursor? }`, and each `FunctionalityCandidate` may carry structured `detail` (e.g. `members` glob preview match counts and bounded sample paths) for inline live previews.
- **Three-face client parity**: `parseFamilyCommand` parses `[query...]`, `--query`, `--state`, `--origin`, `--offset`, and `--limit` on `list` and `--source`, `--query`, `--rule`, `--cursor`, and `--limit` on `discover`; `formatFamilyRows` and `formatFamilyResult` append concise `Showing X–Y of Z (next: --offset N)` / `Showing N[ of T] (next: --cursor C)` footers whenever a page is sliced; interactive slash completion exposes list, discover, and `/models` options uniformly across CLI, Term, and Web.

### §client-schedule-command Schedule slash grammar, inspect, receipts, and reopen recovery

- **Unified prompt, macro, obligation, & event-trigger grammar**: `parseScheduleFamilyArgs` (`SCHEDULE_USAGE`, `SCHEDULE_ADD_FLAGS`) parses `list`, `show`/`inspect`, `discover`, `add`/`replace` (`--manual` \| `--once` \| `--rule <r>`, `--on <uri\|json>`, declarative RFC 8984 `Task` `--title`/`--description`/`--owner`/`--assignee`/`--sticky`/`--no-sticky`, prompt `--target`/`--prompt`/`--persona`/`--catchup`, or macro `--step <server>.<tool> ['<json>'] [--aside <label>]` / `--run '<json>'`), `run`, `review`/`submit`, `done`, `fail`, `reopen`/`open`, `enable`, `disable`, and `remove`.
- **Inspect, receipts, and `409 already-done` recovery**: `formatScheduleRows`, `formatScheduleInspect`, `formatScheduleStatusResult`, and `formatScheduleStepReceipts` render single-alias definitions (`task`, `prompt`, `macro`), bilateral `open` / `review` / `done` / `fail` lifecycle transitions (`occurrence`, `streak`, `reviewAt`, `doneAt`), and per-step macro `results[]` (preserving distinct `diagnostic` and `recovery` on unavailable definitions and failed steps); `extractScheduleProblem` unwraps RFC 9457 `ProblemDetails` from client or JSON-RPC errors and supplies surface-neutral `recovery` (``Reopen '<alias>' or set its rule to "manual" to run it again.``) on `409 already-done` conflicts when absent.

### §client-oauth-pkce OAuth 2.1 PKCE discovery, JWT expiry, and cross-tab single-flight refresh

| Helper | Contract |
| --- | --- |
| `isAllowedOAuthUrl`, `parseWwwAuthenticateResourceMetadata` | Admits only credential-free `https:` URLs and loopback `http:` URLs (`127.0.0.1`, `localhost`, `::1`, {§http-admission}); extracts validated `resource_metadata` URLs from `WWW-Authenticate: Bearer`. |
| `discoverProtectedResourceMetadata`, `buildAuthorizationServerMetadataUrls`, `discoverAuthorizationServerMetadata` | Fetches RFC 9728 Protected Resource Metadata and discovers path-aware RFC 8414 / OIDC Authorization Server Metadata, enforcing exact issuer equality and PKCE `S256` support. |
| `generatePkcePair`, `parseJwtExpiresAt`, `resolveTokenExpiresAt`, `SingleFlightRefresh` | Generates Web Crypto `S256` PKCE verifiers/challenges; preserves short-lived `expires_in` (`<= 10s`, numeric or numeric-string) and JWT `exp` timestamps faithfully without fabricating TTLs for opaque tokens; deduplicates concurrent 401 token-refresh calls per origin key. |
| `BrowserOAuthClient`, `selectOAuthBearerToken`, `normalizeOAuthReturnTo`, `withOAuthAccessTokenQuery` | Exported from `@plurnk/plurnk-client-kit` and `@plurnk/plurnk-client-kit/oauth`. Manages `localStorage["plurnk_oidc_grant"]` (`OAuthStoredGrant`) and tab-ephemeral `sessionStorage["plurnk_oidc_pkce"]` (`OAuthPkceTransaction`), bounds discovery/refresh/callback network and Web Lock waits under `timeoutMs` (default `10000` ms) while isolating individual caller `AbortSignal`s from shared single-flight refreshes, returns `{}` immediately when no grant exists for `acpOrigin`, serializes `refresh_token` rotation across browser tabs via Web Locks (`navigator.locks` under `plurnk:oauth:refresh:<origin>`, passing `{ signal }` when supported and re-reading storage inside the lock so sibling tabs reuse rotated grants with zero duplicate token calls), notifies listeners via `BroadcastChannel` and `storage` events, initiates PKCE `S256` login on `401`, and completes `/auth/callback` exchanges (`access_token` when 3-part JWT or `id_token` absent, else `id_token`). |

### §client-config-options Session config option flattening, model ranking, and per-model effort

- **Option projection**: `flattenConfigSelectOptions` flattens ungrouped `SessionConfigSelectOption` entries and grouped ACP v2 `SessionConfigSelectGroup` (`{ groupId, name, options }`) entries into one ordered list; `parseSessionConfigOptions` extracts `model`, `child`, `thought_level` (`thoughtLevel`), `mode`, `persona`, and `<family>:<alias>` `familyToggles`.
- **Deterministic 4-tier model ranking**: `rankModelChoices` orders matches by exact alias (`0`), prefix alias (`1`), exact `provider/model` (`2`), prefix `provider/model` (`3`), and selector/label substring (`4`), breaking ties lexicographically (`aliases` precede `catalog` entries when query is empty).

### §client-session-status Session clock, turn phase, and causal actor attribution

- **Daemon-anchored status & clock**: `projectSessionStatus` derives `phase` (`requires_action` > `parked` > `queued` > `awaiting_model` > `running` > `idle`), `elapsedMs` from daemon `claimedAt`/`terminatedAt` timestamps, and `waitRemainingMs` from `waitUntil` without client-local wall-clock fabrication.
- **Causal actor attribution**: `parseExteriorActor` normalizes bare IDs, authority-only `acp://` / `mcp://` URIs, and structured `{ id, handle?, name? }` profiles into `{ id, handle, name?, scheme, uri }` (keeping `id` as the durable authority and `handle` as the readable key/display handle), `actorsMatch` compares normalized `id` values across string and object inputs, `extractExteriorActorId` extracts URL-decoded non-default durable `id` values from `acp://` / `mcp://` URIs, `normalizeExteriorActorProfiles` validates and deduplicates ordered `ExteriorActorProfile` lists by durable `id`, and `extractActor(sourceOrAddress, actorProfile?)` prefers a non-default `actorProfile.handle` before extracting non-default speaker or trigger names uniformly across `acp://<actor>`, `mcp://<actor>`, `session://<worker>`, `message://<session>/<actor>_<seq>`, and `schedule:///[rules/]<alias>` (omitting default unnamed exterior principals and `_plurnk`).

### §client-diagnostics Problem summary preservation and operation glyphs

- **Lossless Problem formatting**: `formatProblemSummary` renders RFC 9457 `detail` (falling back to `title` when `detail` is empty, without repeating `title` ahead of `detail`), any non-duplicate `diagnostic` text, and `Recovery: <recovery>` without discarding `detail`, `diagnostic`, or `recovery` ({§diagnostic-observation}).
- **Canonical operation headlines**: `summarizeOperation` maps every core verb and executor tag to one glyph, extracts primary target (`target`, `attrs.destination`, or `attrs.pathname`), flags `log:///` `kill` rows as `curated: true` ({§tokenomics}), and formats `<glyph> <verb>[ <target>][ — <aside>]`.
- **Shared storage, MCP resource URI, and MIME taxonomy helpers**: `formatBytes`, `parseStorageSummary`, `formatStorageUsageLine`, `formatStorageBreakdownLine`, `formatStorageStatusReport`, and `formatStorageReclaimReport` format IEC storage quota telemetry across CLI, Web, slash commands, and bridges; `buildMcpResourceUri` and `resourcePath` build `<alias>:///resources/<encoded-uri>` addresses; `stripMimetypeParameters`, `classifyMimetype`, `classifyWithHandler`, `isBinaryMimetype`, `extensionForMimetype`, and `mimetypeForExtension` provide zero-dependency parameter-stripping MIME classification and media suffix mapping.
