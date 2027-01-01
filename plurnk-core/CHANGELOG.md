# @plurnk/plurnk-service

## 14.12.1

### Patch Changes

- ba21a52: Project concise `<mimetype>, <N> bytes` Markdown summaries on default-channel
  patternless binary `read`s instead of vertical hex octets, and guard explicit
  `#bytes` / byte-range windows against `PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES`
  and `{§tokenomics}` token ceilings before reading `ByteSource` bytes (#1891).
- ef14e75: Keep the built-in `plurnk` skill enabled across positive `PERSONA.md`
  `skills` allowlists in `evaluateSessionSelection` (#1888).
- eb6238a: Bump `glob` to `^15.0.21` (#1894).
- fe64ecc: Bump `minimatch` to `^11.0.33` (#1889).
- 6122318: Materialize point-in-time prefixes for actively appended member files during
  `read` and `find` (preserving `409 edit-collision` until quiescent) and return
  `404 entry-not-found` instead of `404 channel-not-found` on absent channel-less
  file markers (#1892).
- Updated dependencies [aace167]
- Updated dependencies [057b786]
  - @plurnk/plurnk-acp@14.12.1
  - @plurnk/plurnk-parser@14.12.1
  - @plurnk/plurnk-agent-skills@14.12.1
  - @plurnk/plurnk-auth@14.12.1
  - @plurnk/plurnk-client-kit@14.12.1
  - @plurnk/plurnk-contracts@14.12.1
  - @plurnk/plurnk-digest@14.12.1
  - @plurnk/plurnk-execs@14.12.1
  - @plurnk/plurnk-mcp@14.12.1
  - @plurnk/plurnk-meta@14.12.1
  - @plurnk/plurnk-mimetypes@14.12.1
  - @plurnk/plurnk-mimetypes-application-json@14.12.1
  - @plurnk/plurnk-mimetypes-text-diff@14.12.1
  - @plurnk/plurnk-mimetypes-text-markdown@14.12.1
  - @plurnk/plurnk-mimetypes-text-plain@14.12.1
  - @plurnk/plurnk-models@14.12.1
  - @plurnk/plurnk-modules@14.12.1
  - @plurnk/plurnk-personas@14.12.1
  - @plurnk/plurnk-providers@14.12.1
  - @plurnk/plurnk-schedule@14.12.1
  - @plurnk/plurnk-schemes@14.12.1
  - @plurnk/plurnk-skills@14.12.1

## 14.12.0

### Minor Changes

- 80d6eb7: Normalize model-tier vacuous `@` ranges alongside `pattern`, `-1,0` EOF
  append on `edit`, `0,N` and `*`/`all` ranges on `read`/`find`, single-integer
  `N` (`N >= 2`) limit ranges on `find`, and targetless `skills`
  `discover: true` / `discover: {}` (#1874).

### Patch Changes

- 457024e: Auto-admit existing untracked, non-ignored in-root text files on scoped model
  `edit` under `PLURNK_MEMBERS_AUTO_ADD=1` and `PLURNK_SERVICE_EFFECT_READ=accept`
  (#1871).
- 9d21f2e: Preserve `404 channel-not-found` on existing workspace file members, expose
  `#readable` on projected binary file members (`#1879`), and align
  `session.md` media projection teaching.
- bd76e08: Skip binary and unsupported-mimetype members during multi-entry structural
  (`xpath`, `jsonpath`) `find` globs while preserving `415 unsupported-dialect`
  on exact single-resource targets (#1872).
- 6068e7e: Drain idle HTTP/1.1 keep-alive connections in `HttpListener.close()` so
  persistent clients cannot hang listener shutdown (#1878).
- f6d8ce7: Accept raw `done.text` strings directly when settling Open Messages whose
  `outputSchema` admits strings (including numeric-looking strings under
  `{ type: "string" }`), reporting real schema validation issues on string
  constraint violations (#1882).
- 530967e: Convert `TokenCalibration` and forensic `Room` estimates by the latest settled
  emission's exact rational `weight / reported` ratio so `wholeBudget` and wall
  estimates scale proportionally across packet growth and `kill` curation drops
  (#1877).
- 4920ede: Project resident preparation outcomes (`active`, `authorization-required`,
  `unavailable`) onto session-enabled `opt-in` `skills` and `mcp` definitions
  (`origin: "session"`) in `session.{skills,mcp}.list` (#1881).
- 052ea1b: Default model-session `plurnk.skills` and `plurnk.mcp` `list` and
  `opt-in`/session-override selection verbs to `scope: "session"` so session
  inspection and opt-in activation stay isolated from sibling sessions, and
  expose `scope` in `mcp:///plurnk/{env,mcp,skills}.json` (#1883).
- d6ee6da: Implement SEP-2127 MCP Server Cards (`GET /mcp[/<workspace>[/<session>]]/server-card`)
  and AI Catalog (`GET /.well-known/ai-catalog.json`), plus outbound Server Card
  and AI Catalog host discovery with same-origin HTTPS `extensionsInfo` security
  enforcement (#1785).
- 30a59f5: Classify standard JSONC configuration files (`tsconfig.json`,
  `tsconfig.*.json`, `jsconfig*.json`, `.vscode/*.json`, `.devcontainer/*.json`,
  `.zed/*.json`, `biome.json`, `turbo.json`, `.eslintrc*`, `.prettierrc*`,
  `.babelrc*`, etc.) as `application/jsonc` and derive partial or folded textual
  `log://` excerpts under `text/plain` (#1875).
- afe244a: Disambiguate model-tier `$identifier` literals from RFC 9535 JSONPath, fall
  back cleanly on backslash-escaped metacharacters and non-expansion `{` braces
  in unprefixed literal/glob patterns, and quote `::` / trailing-colon /
  backslash-escaped-paren tokens in `~` FTS5 queries (#1873).
- Updated dependencies
- Updated dependencies [9d21f2e]
- Updated dependencies [530967e]
- Updated dependencies [dc01515]
- Updated dependencies [36e616a]
- Updated dependencies [d6ee6da]
- Updated dependencies [30a59f5]
- Updated dependencies [afe244a]
- Updated dependencies [80d6eb7]
- Updated dependencies [b9ab62b]
  - @plurnk/plurnk-contracts@14.12.0
  - @plurnk/plurnk-meta@14.12.0
  - @plurnk/plurnk-digest@14.12.0
  - @plurnk/plurnk-mcp@14.12.0
  - @plurnk/plurnk-parser@14.12.0
  - @plurnk/plurnk-mimetypes@14.12.0
  - @plurnk/plurnk-mimetypes-application-json@14.12.0
  - @plurnk/plurnk-acp@14.12.0
  - @plurnk/plurnk-agent-skills@14.12.0
  - @plurnk/plurnk-auth@14.12.0
  - @plurnk/plurnk-client-kit@14.12.0
  - @plurnk/plurnk-execs@14.12.0
  - @plurnk/plurnk-mimetypes-text-diff@14.12.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.12.0
  - @plurnk/plurnk-mimetypes-text-plain@14.12.0
  - @plurnk/plurnk-models@14.12.0
  - @plurnk/plurnk-modules@14.12.0
  - @plurnk/plurnk-personas@14.12.0
  - @plurnk/plurnk-providers@14.12.0
  - @plurnk/plurnk-schedule@14.12.0
  - @plurnk/plurnk-schemes@14.12.0
  - @plurnk/plurnk-skills@14.12.0

## 14.11.0

### Minor Changes

- Resolve custom `openai-compatible` `/v1/models` context-window probing,
  `reasoning_content` replay, and spurious `think: true` emission (#1856); align
  OpenAI wire shapes, Ollama `/api/show` capability mapping, Anthropic/OpenAI cache
  affinity, native Claude `max` effort, and long-context tiered pricing (#1863);
  settle orphaned-pipe subprocesses after exit, skip initialization rows on
  multi-turn log curation sweeps, elide vacuous `mcp({})` stubs, and close
  model-tier RENO gaps including `ExecStatement.cwd` routing and non-`file`
  `scheme://` script promotion (#1859, #1860, #1861, #1862); project ATIF v1.7
  `tool_definitions`, subagent `FinalMetrics`, and proposal metadata (#1857);
  inherit child `proposal_policy`, support `/share --format=atif|digest-tar`, and
  fast-path zero-turn CLI inspect exits (#1858); classify `PLURNK_PROVIDERS_HOSTS*`
  as host-only and support `--posture` command aliases (#1852, #1853); align
  OpenTelemetry GenAI v1.37+ spans/histograms and `OTEL_RESOURCE_ATTRIBUTES`
  (#1864); support portable `.mcp.json`, `type: "http"`, `${env:VAR}` interpolation,
  and current MCP Registry schema (#1865); honor hierarchical ripgrep `.ignore`
  files (#1866), Vixie `@` cron macros and POSIX DOM-union-DOW semantics (#1867),
  `Vary: Accept`-keyed HTTP reads and inbound `GET /llms.txt` (#1868), ACPv2/HTTP
  Problem Details, OAuth CIMD, and SCIM v2 Group `Operations` wire hygiene (#1869),
  upstream `odin`/`yaml`/`zig` Tree-sitter WASM `2.0.1` pins (#1870), and v14 LTS
  major-restraint and upstream standards tracking (#1855).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-acp@14.11.0
  - @plurnk/plurnk-auth@14.11.0
  - @plurnk/plurnk-client-kit@14.11.0
  - @plurnk/plurnk-contracts@14.11.0
  - @plurnk/plurnk-digest@14.11.0
  - @plurnk/plurnk-execs@14.11.0
  - @plurnk/plurnk-mcp@14.11.0
  - @plurnk/plurnk-mimetypes@14.11.0
  - @plurnk/plurnk-models@14.11.0
  - @plurnk/plurnk-parser@14.11.0
  - @plurnk/plurnk-providers@14.11.0
  - @plurnk/plurnk-schedule@14.11.0
  - @plurnk/plurnk-agent-skills@14.11.0
  - @plurnk/plurnk-meta@14.11.0
  - @plurnk/plurnk-mimetypes-application-json@14.11.0
  - @plurnk/plurnk-mimetypes-text-diff@14.11.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.11.0
  - @plurnk/plurnk-mimetypes-text-plain@14.11.0
  - @plurnk/plurnk-modules@14.11.0
  - @plurnk/plurnk-personas@14.11.0
  - @plurnk/plurnk-schemes@14.11.0
  - @plurnk/plurnk-skills@14.11.0

## 14.10.0

### Minor Changes

- a89237a: Unify 5-layer `host -> service -> workspace -> persona -> session` catalog
  opt-in, outbound egress confinement, and `host.db` v2 caching across models,
  personas, MCP servers, and skills (#1840); add `PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS`
  (#1838), custom `openai-compatible` DeepSeek/Z.ai compat and declared
  `PLURNK_PROVIDERS_REASONING_EFFORTS` support (#1839, #1843), `PLURNK_EXECS_LAUNCHER`
  and `sh.md` pipe-closure settlement documentation (#1841, #1842), release-stamped
  `install.sh` assets (#1844), cancelled-subtree drain and ATIF `extra.partial`
  settlement (#1845), 8 MiB search-index parsing bounds with streaming CSV
  validation and header extraction (#1847), `StorageAccounting` virtual/unreadable
  filesystem resilience with unlimited-quota per-turn fast-path (#1848),
  model-tier whole-body `note://` `edit` RENO lowering to `plurnk.note` (#1849),
  and untracked subdirectory rollups in shallow `find` with `autoAdd` surfaced on
  `read` (#1850).

### Patch Changes

- Updated dependencies [a89237a]
  - @plurnk/plurnk-acp@14.10.0
  - @plurnk/plurnk-agent-skills@14.10.0
  - @plurnk/plurnk-client-kit@14.10.0
  - @plurnk/plurnk-contracts@14.10.0
  - @plurnk/plurnk-digest@14.10.0
  - @plurnk/plurnk-execs@14.10.0
  - @plurnk/plurnk-mcp@14.10.0
  - @plurnk/plurnk-parser@14.10.0
  - @plurnk/plurnk-personas@14.10.0
  - @plurnk/plurnk-providers@14.10.0
  - @plurnk/plurnk-skills@14.10.0
  - @plurnk/plurnk-auth@14.10.0
  - @plurnk/plurnk-meta@14.10.0
  - @plurnk/plurnk-mimetypes@14.10.0
  - @plurnk/plurnk-mimetypes-application-json@14.10.0
  - @plurnk/plurnk-mimetypes-text-diff@14.10.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.10.0
  - @plurnk/plurnk-mimetypes-text-plain@14.10.0
  - @plurnk/plurnk-models@14.10.0
  - @plurnk/plurnk-modules@14.10.0
  - @plurnk/plurnk-schedule@14.10.0
  - @plurnk/plurnk-schemes@14.10.0

## 14.9.1

### Patch Changes

- 9756f1c: Treat completed non-terminal `status = 102` turns (`completed_at != null`) as
  settled in `Atif.project` (`extra.partial: false`), omit `ops://` program text
  echo from `AtifStep.message` on tool-call turns, resolve the default
  `agent.version` dynamically from `@plurnk/plurnk-digest`'s `package.json`, and
  advance `@plurnk/plurnk-mimetypes-grammar-kotlin` to `2.0.1` (`tree-sitter-kotlin`
  `v1.2.0`) (#1834, #1835, #1836).
- Updated dependencies [9756f1c]
  - @plurnk/plurnk-digest@14.9.1
  - @plurnk/plurnk-mimetypes@14.9.1
  - @plurnk/plurnk-acp@14.9.1
  - @plurnk/plurnk-agent-skills@14.9.1
  - @plurnk/plurnk-auth@14.9.1
  - @plurnk/plurnk-client-kit@14.9.1
  - @plurnk/plurnk-contracts@14.9.1
  - @plurnk/plurnk-execs@14.9.1
  - @plurnk/plurnk-mcp@14.9.1
  - @plurnk/plurnk-meta@14.9.1
  - @plurnk/plurnk-mimetypes-application-json@14.9.1
  - @plurnk/plurnk-mimetypes-text-diff@14.9.1
  - @plurnk/plurnk-mimetypes-text-markdown@14.9.1
  - @plurnk/plurnk-mimetypes-text-plain@14.9.1
  - @plurnk/plurnk-models@14.9.1
  - @plurnk/plurnk-modules@14.9.1
  - @plurnk/plurnk-parser@14.9.1
  - @plurnk/plurnk-personas@14.9.1
  - @plurnk/plurnk-providers@14.9.1
  - @plurnk/plurnk-schedule@14.9.1
  - @plurnk/plurnk-schemes@14.9.1
  - @plurnk/plurnk-skills@14.9.1

## 14.9.0

### Minor Changes

- 5774e11: Export Harbor ATIF-v1.7 trajectories via `Share.atif`,
  `GET /share?format=atif`, and `plurnk-service share --format=atif` (#1830);
  fall back to bounded polling when `HostResourceCache` watch hits `EMFILE`
  (#1712); refresh `plurnk-models` catalog to `@opencode-ai/models` `0.0.180`;
  and harden host-path hygiene while retiring hosted `ci.yml` (#1832).

### Patch Changes

- Updated dependencies [5774e11]
  - @plurnk/plurnk-contracts@14.9.0
  - @plurnk/plurnk-client-kit@14.9.0
  - @plurnk/plurnk-digest@14.9.0
  - @plurnk/plurnk-models@14.9.0
  - @plurnk/plurnk-acp@14.9.0
  - @plurnk/plurnk-agent-skills@14.9.0
  - @plurnk/plurnk-auth@14.9.0
  - @plurnk/plurnk-execs@14.9.0
  - @plurnk/plurnk-mcp@14.9.0
  - @plurnk/plurnk-meta@14.9.0
  - @plurnk/plurnk-mimetypes@14.9.0
  - @plurnk/plurnk-mimetypes-application-json@14.9.0
  - @plurnk/plurnk-mimetypes-text-diff@14.9.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.9.0
  - @plurnk/plurnk-mimetypes-text-plain@14.9.0
  - @plurnk/plurnk-modules@14.9.0
  - @plurnk/plurnk-parser@14.9.0
  - @plurnk/plurnk-personas@14.9.0
  - @plurnk/plurnk-providers@14.9.0
  - @plurnk/plurnk-schedule@14.9.0
  - @plurnk/plurnk-schemes@14.9.0
  - @plurnk/plurnk-skills@14.9.0

## 14.8.0

### Patch Changes

- Updated dependencies [f0bd571]
  - @plurnk/plurnk-client-kit@14.8.0
  - @plurnk/plurnk-acp@14.8.0
  - @plurnk/plurnk-agent-skills@14.8.0
  - @plurnk/plurnk-auth@14.8.0
  - @plurnk/plurnk-contracts@14.8.0
  - @plurnk/plurnk-digest@14.8.0
  - @plurnk/plurnk-execs@14.8.0
  - @plurnk/plurnk-mcp@14.8.0
  - @plurnk/plurnk-meta@14.8.0
  - @plurnk/plurnk-mimetypes@14.8.0
  - @plurnk/plurnk-mimetypes-application-json@14.8.0
  - @plurnk/plurnk-mimetypes-text-diff@14.8.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.8.0
  - @plurnk/plurnk-mimetypes-text-plain@14.8.0
  - @plurnk/plurnk-models@14.8.0
  - @plurnk/plurnk-modules@14.8.0
  - @plurnk/plurnk-parser@14.8.0
  - @plurnk/plurnk-personas@14.8.0
  - @plurnk/plurnk-providers@14.8.0
  - @plurnk/plurnk-schedule@14.8.0
  - @plurnk/plurnk-schemes@14.8.0
  - @plurnk/plurnk-skills@14.8.0

## 14.7.1

### Patch Changes

- 7aab086: Bound `kind: "event"` arrivals (`attrs.event: true`) with `BodyPreview` and
  `meta.event: true` in packet rows while preserving lossless `log:///` and
  `message://` reads (#1824), resolve `skill://`, `workspace:///`, and `/files`
  HTTP downloads across `.svg` and non-handler media extensions via
  `mimetypeForExtension` without mutating VM `text/markdown` channels (#1825),
  and update `music-metadata` to `^13.10.0`.
- 3ad2076: Arm `SIGINT`, `SIGTERM`, and `SIGHUP` handlers before annotating `DaemonLock`
  or printing the `plurnk-service acp=` readiness line so immediate post-banner
  signals never hit `SIG_DFL` (`#1823`).
- @plurnk/plurnk-acp@14.7.1
  - @plurnk/plurnk-agent-skills@14.7.1
  - @plurnk/plurnk-auth@14.7.1
  - @plurnk/plurnk-client-kit@14.7.1
  - @plurnk/plurnk-contracts@14.7.1
  - @plurnk/plurnk-digest@14.7.1
  - @plurnk/plurnk-execs@14.7.1
  - @plurnk/plurnk-mcp@14.7.1
  - @plurnk/plurnk-meta@14.7.1
  - @plurnk/plurnk-mimetypes@14.7.1
  - @plurnk/plurnk-mimetypes-application-json@14.7.1
  - @plurnk/plurnk-mimetypes-text-diff@14.7.1
  - @plurnk/plurnk-mimetypes-text-markdown@14.7.1
  - @plurnk/plurnk-mimetypes-text-plain@14.7.1
  - @plurnk/plurnk-models@14.7.1
  - @plurnk/plurnk-modules@14.7.1
  - @plurnk/plurnk-parser@14.7.1
  - @plurnk/plurnk-personas@14.7.1
  - @plurnk/plurnk-providers@14.7.1
  - @plurnk/plurnk-schedule@14.7.1
  - @plurnk/plurnk-schemes@14.7.1
  - @plurnk/plurnk-skills@14.7.1

## 14.7.0

### Minor Changes

- Harden socket-activated (`LISTEN_FDS=1`) hibernation quiescence and native `globalThis.WebSocket` `ErrorEvent` / `401` / `503` pre-handshake handling across Core, ACP, Schedule, and `PlurnkAcpClient` (`#1818`); add `/version` and `formatVersionReport` in `@plurnk/plurnk-client-kit` and `"model"`-tier `{§reno}` runtime CLI-wrapper normalization (`node -e`, `python3 -c`, `sh -c`) in `@plurnk/plurnk-parser` (`#1821`); add `--include-live` and `--test-witness` live-tier witness linkage to `@plurnk/plurnk-spec-check` and subprocess `NODE_V8_COVERAGE` aggregation (`#1819`); and consolidate the 7 VM claims into `ARCHITECTURE.md` (`#1816`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-acp@14.7.0
  - @plurnk/plurnk-client-kit@14.7.0
  - @plurnk/plurnk-contracts@14.7.0
  - @plurnk/plurnk-models@14.7.0
  - @plurnk/plurnk-parser@14.7.0
  - @plurnk/plurnk-schedule@14.7.0
  - @plurnk/plurnk-agent-skills@14.7.0
  - @plurnk/plurnk-auth@14.7.0
  - @plurnk/plurnk-digest@14.7.0
  - @plurnk/plurnk-execs@14.7.0
  - @plurnk/plurnk-mcp@14.7.0
  - @plurnk/plurnk-meta@14.7.0
  - @plurnk/plurnk-mimetypes@14.7.0
  - @plurnk/plurnk-mimetypes-application-json@14.7.0
  - @plurnk/plurnk-mimetypes-text-diff@14.7.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.7.0
  - @plurnk/plurnk-mimetypes-text-plain@14.7.0
  - @plurnk/plurnk-modules@14.7.0
  - @plurnk/plurnk-personas@14.7.0
  - @plurnk/plurnk-providers@14.7.0
  - @plurnk/plurnk-schemes@14.7.0
  - @plurnk/plurnk-skills@14.7.0

## 14.6.0

### Minor Changes

- 6ded04e: Support actor-attributed application event turns (`_meta.plurnk.kind: "event"`,
  `_meta.plurnk.source`, `actorSession.sendEvent`, silent `done()` settlement, and
  post-`303` `waitForReply: false` provisional `thinking` state), expose DOM-safe
  passive `/notifications` Watch helpers (`client.watch`, `client.schedule.watch`,
  `GET /notifications?cwd=`, and reachability-gated hibernation wake) on
  `PlurnkAcpClient`, and add `PERSONA.md` `title`/`metadata`, cold
  `workspace.personas.list` detail hydration, `client.personas`, and
  participant-safe `workspace.personas.profiles` (`PersonaProfile`)
  (#1812, #1813, #1814).

### Patch Changes

- Updated dependencies [6ded04e]
  - @plurnk/plurnk-contracts@14.6.0
  - @plurnk/plurnk-personas@14.6.0
  - @plurnk/plurnk-mcp@14.6.0
  - @plurnk/plurnk-client-kit@14.6.0
  - @plurnk/plurnk-acp@14.6.0
  - @plurnk/plurnk-agent-skills@14.6.0
  - @plurnk/plurnk-auth@14.6.0
  - @plurnk/plurnk-digest@14.6.0
  - @plurnk/plurnk-execs@14.6.0
  - @plurnk/plurnk-meta@14.6.0
  - @plurnk/plurnk-mimetypes@14.6.0
  - @plurnk/plurnk-mimetypes-application-json@14.6.0
  - @plurnk/plurnk-mimetypes-text-diff@14.6.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.6.0
  - @plurnk/plurnk-mimetypes-text-plain@14.6.0
  - @plurnk/plurnk-models@14.6.0
  - @plurnk/plurnk-modules@14.6.0
  - @plurnk/plurnk-parser@14.6.0
  - @plurnk/plurnk-providers@14.6.0
  - @plurnk/plurnk-schedule@14.6.0
  - @plurnk/plurnk-schemes@14.6.0
  - @plurnk/plurnk-skills@14.6.0

## 14.5.0

### Minor Changes

- 6678527: Project honest `exhausted` state across settled `"once"`, `"review"`,
  overdue `sticky: true`, and active `VALUE=DATE` schedules (including
  `ACTION_OUTPUT.exhausted`), add first-class `status` and `exhausted` filters
  on `schedule` `list`, and support opt-in `ephemeral: true` automatic
  retirement (holding completed `VALUE=DATE` obligations through local
  completion-day midnight and active `on.done` prompt hooks) (#1805, #1810).
- 4cf45ec: Complete universal web support across live in-place SSE `read`/`find`,
  method-neutral (`GET`/`POST`/`PUT`/`PATCH`) structured `application/jsonl` W3C
  SSE event streaming, authenticated `ws(s)://` opening-handshake `headers`,
  RFC 9113 `:method: "PATCH"` HTTP requests, and addressed-scheme preservation on
  accepted `http://`/`ws://` proposals (#1809).

### Patch Changes

- 8602d32: Intern per-turn `assistantReplay` entries into content-addressed `contents` via
  `turn_assistant_replays` (`043_content_addressed_assistant_replay.sql`) to
  eliminate $O(N^2)$ inline `turns.packet` signature duplication, and filter
  `RequestPacket.assistantReplay` to the active target model's `(api, provider,
  model)` while preserving round-trip replay across model switches (#1806).
- dcc65bb: Atomically delete `session://<name>/*` entries across the deleted session
  subtree on `deleteSession`, and enforce cross-session capability confinement on
  absent or higher-privilege `session://<other>/<path>` targets across model
  dispatch, non-text/shrinking `writeEntry`, and HTTP `/entries` (#1807).
- Updated dependencies [4755c71]
- Updated dependencies [8602d32]
- Updated dependencies [6678527]
- Updated dependencies [4cf45ec]
- Updated dependencies [dcc65bb]
  - @plurnk/plurnk-acp@14.5.0
  - @plurnk/plurnk-providers@14.5.0
  - @plurnk/plurnk-contracts@14.5.0
  - @plurnk/plurnk-modules@14.5.0
  - @plurnk/plurnk-schedule@14.5.0
  - @plurnk/plurnk-client-kit@14.5.0
  - @plurnk/plurnk-meta@14.5.0
  - @plurnk/plurnk-parser@14.5.0
  - @plurnk/plurnk-agent-skills@14.5.0
  - @plurnk/plurnk-auth@14.5.0
  - @plurnk/plurnk-digest@14.5.0
  - @plurnk/plurnk-execs@14.5.0
  - @plurnk/plurnk-mcp@14.5.0
  - @plurnk/plurnk-mimetypes@14.5.0
  - @plurnk/plurnk-mimetypes-application-json@14.5.0
  - @plurnk/plurnk-mimetypes-text-diff@14.5.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.5.0
  - @plurnk/plurnk-mimetypes-text-plain@14.5.0
  - @plurnk/plurnk-models@14.5.0
  - @plurnk/plurnk-personas@14.5.0
  - @plurnk/plurnk-schemes@14.5.0
  - @plurnk/plurnk-skills@14.5.0

## 14.4.0

### Minor Changes

- 5108631: Add `entries:read` / `entries:write` Extended Storage capability scopes separate
  from host-disk `files:*`, reserve `<projectRoot>/.agents/**`, `.git/**`, and
  `AGENTS*.md` mutations to `acp`, support per-workspace monotonic
  `PLURNK_SERVICE_ROOTS` ceilings, wire `PLURNK_ACTORS_POLICY` through
  `ModuleSetupSeam.readWorkspaceConfigKey` with `client.actors.setPolicy`, and
  enforce fail-closed session capability confinement on `PlurnkActorSession`
  (`delegateActor: true`) (#1799, #1803).

### Patch Changes

- d67ddc6: Canonicalize named Functionality RENO reflection to `"alias"`, normalize
  `plurnk.<family>` `action` envelopes, `plurnk.schedule` one-shot `on.due` /
  temporal / `self` / title-slug forms, whitespace-padded model-tier option keys,
  and repeated or mid-pattern PCRE `(?ims)` regex modifiers, anchor model-turn
  schedule first-arming cursors to turn initiation (`initiatedAt`), ignore
  `yield_time_ms` on standalone executors, and strip vacuous `reply: false` /
  `wake: true` on model-tier `send` to explicit `message://` and `acp://` targets
  (#1804).
- Updated dependencies [5108631]
- Updated dependencies [d67ddc6]
  - @plurnk/plurnk-acp@14.4.0
  - @plurnk/plurnk-contracts@14.4.0
  - @plurnk/plurnk-mcp@14.4.0
  - @plurnk/plurnk-modules@14.4.0
  - @plurnk/plurnk-parser@14.4.0
  - @plurnk/plurnk-schedule@14.4.0
  - @plurnk/plurnk-agent-skills@14.4.0
  - @plurnk/plurnk-auth@14.4.0
  - @plurnk/plurnk-client-kit@14.4.0
  - @plurnk/plurnk-digest@14.4.0
  - @plurnk/plurnk-execs@14.4.0
  - @plurnk/plurnk-meta@14.4.0
  - @plurnk/plurnk-mimetypes@14.4.0
  - @plurnk/plurnk-mimetypes-application-json@14.4.0
  - @plurnk/plurnk-mimetypes-text-diff@14.4.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.4.0
  - @plurnk/plurnk-mimetypes-text-plain@14.4.0
  - @plurnk/plurnk-models@14.4.0
  - @plurnk/plurnk-personas@14.4.0
  - @plurnk/plurnk-providers@14.4.0
  - @plurnk/plurnk-schemes@14.4.0
  - @plurnk/plurnk-skills@14.4.0

## 14.3.0

### Minor Changes

- c6f79ac: Project full multi-role principal capabilities (`acp`, `session`, `actor`,
  `files:*`, `schedule:*`) onto `_meta.plurnk.policy` and `workspace.list`, and
  add monotonic `Plurnk-Assume-Scope` / `assume_scope` request capability
  attenuation across HTTP, SSE, and WebSocket admissions (#1795).
- - **Multi-Role Principal Attenuation, Monotonic Disable & Scoped Session Overview:** Project multi-role principal capabilities and per-request scope attenuation (#1795), filter `session/list` and `workspace.sessions` by session capability ceiling (#1795), and enforce monotonic Functionality `disable` ceilings across `service`, `workspace`, and `session` scopes for both client actions and model tools (#1798).
  - **Settled `op.exec` Streams, `!` vs `!!` Composer Sigils & Client-Kit Parity:** Settle non-detached `op.exec` runtime execution streams in `@plurnk/plurnk-acp` via shared `@plurnk/plurnk-contracts` `resolveExecutionStreamTarget` and `summarizeExecutionChannels` helpers (fixing `/sh/sh/` prefix doubling on scheduled `plurnk.sh` steps, #1800), split passive `! <command>` vs turn-submitting `!! <command>` (`formatShellTurnPrompt`) in `@plurnk/plurnk-client-kit` (#1800), and add MCP fence/server expression parity, HTTP/persona flags, `/actors`, and `/read` & `/find` URI helpers (#1796).
  - **Non-Exclusive Schedule Gate, `/share` Streaming, PCRE Flag RENO & Standards/HTML Fixes:** Serialize snapshot-free `schedule` mutations without `#workspaceGate` turn exclusivity (#1797), release `/share` generation leases before streaming (#1794), RENO-lower leading PCRE inline flags in unslashed `find`/`read` matchers (#1784), honor HTTP `Content-Type` charsets via WHATWG `TextDecoder` (#1789), complete `jsdom` HTML-to-Markdown word-boundary handling (#1787, #1788), and update `@agentclientprotocol/sdk` (`^2.16.1`), `@earendil-works/pi-ai` (`1.12.0`), `diff` (`^10.0.1`), `exifreader` (`^4.59.0`), `glob` (`^15.0.12`), `minimatch` (`^11.0.23`), `music-metadata` (`^13.6.5`), and `@opencode-ai/models` (`^0.0.176`) (#1790, #1793, #1795, #1800).

### Patch Changes

- 0bb5853: Adopt `@agentclientprotocol/sdk` 2.16.1 and `diff` 10 (patch-format
  correctness: quoted special-character filenames, no trailing header tabs,
  stricter `parsePatch` header pairing) along with `@cfworker/json-schema`
  4.2.0, `@opencode-ai/models` 0.0.175, and `music-metadata` 13.7.0 (#1793).
- e75af24: Release `/share`'s single-flight generation lease once snapshot/digest worker
  generation completes (before streaming response bytes) so sequential `/share`
  requests cannot collide with a trailing file-stream EOF close and return a
  spurious `503 share-busy`.
- Updated dependencies [0bb5853]
- Updated dependencies [c6f79ac]
- Updated dependencies
- Updated dependencies [e7a84d0]
  - @plurnk/plurnk-acp@14.3.0
  - @plurnk/plurnk-contracts@14.3.0
  - @plurnk/plurnk-mcp@14.3.0
  - @plurnk/plurnk-client-kit@14.3.0
  - @plurnk/plurnk-parser@14.3.0
  - @plurnk/plurnk-schedule@14.3.0
  - @plurnk/plurnk-agent-skills@14.3.0
  - @plurnk/plurnk-auth@14.3.0
  - @plurnk/plurnk-digest@14.3.0
  - @plurnk/plurnk-execs@14.3.0
  - @plurnk/plurnk-meta@14.3.0
  - @plurnk/plurnk-mimetypes@14.3.0
  - @plurnk/plurnk-mimetypes-application-json@14.3.0
  - @plurnk/plurnk-mimetypes-text-diff@14.3.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.3.0
  - @plurnk/plurnk-mimetypes-text-plain@14.3.0
  - @plurnk/plurnk-models@14.3.0
  - @plurnk/plurnk-modules@14.3.0
  - @plurnk/plurnk-personas@14.3.0
  - @plurnk/plurnk-providers@14.3.0
  - @plurnk/plurnk-schemes@14.3.0
  - @plurnk/plurnk-skills@14.3.0

## 14.2.0

### Minor Changes

- Add key-name-indifferent encrypted write-only `secret?: boolean` config writes at `workspace` and `service` scopes, workspace-scoped BYOK provider credentials/aliases/endpoints, and `PLURNK_PROVIDERS_PUBLIC_ONLY` / `PLURNK_PROVIDERS_HTTPS_ONLY` outbound SSRF confinement (#716); add `workspace.files.mkdir` (`_plurnk/workspace/files/mkdir`) and `kind: "dir"` empty-folder projection across rooted and headless workspaces (#718); prevent `PlurnkActorSession` background prompt auto-reconnect after mid-flight transport disconnect (#714); wire downstream Homebrew/Arch distribution updates and zero-secret GitHub Actions verification into release finalization and CI (#708, #709, #717); and update `@plurnk/plurnk-web` (`^14.1.0`), `jsdom` (`^31.3.0`), `@opencode-ai/models` (`^0.0.174`), `glob` (`^15.0.10`), and `minimatch` (`^11.0.22`) (#706, #717, #719).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-acp@14.2.0
  - @plurnk/plurnk-contracts@14.2.0
  - @plurnk/plurnk-models@14.2.0
  - @plurnk/plurnk-providers@14.2.0
  - @plurnk/plurnk-agent-skills@14.2.0
  - @plurnk/plurnk-auth@14.2.0
  - @plurnk/plurnk-client-kit@14.2.0
  - @plurnk/plurnk-digest@14.2.0
  - @plurnk/plurnk-execs@14.2.0
  - @plurnk/plurnk-mcp@14.2.0
  - @plurnk/plurnk-meta@14.2.0
  - @plurnk/plurnk-mimetypes@14.2.0
  - @plurnk/plurnk-mimetypes-application-json@14.2.0
  - @plurnk/plurnk-mimetypes-text-diff@14.2.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.2.0
  - @plurnk/plurnk-mimetypes-text-plain@14.2.0
  - @plurnk/plurnk-modules@14.2.0
  - @plurnk/plurnk-parser@14.2.0
  - @plurnk/plurnk-personas@14.2.0
  - @plurnk/plurnk-schedule@14.2.0
  - @plurnk/plurnk-schemes@14.2.0
  - @plurnk/plurnk-skills@14.2.0

## 14.1.0

### Minor Changes

- - **Agentic Operating Environment Tenancy, SCIM 2.0 Actors & Local Operator WAG:** Add 3-role tenancy isolation (`workspace`, `actor`, `steward`), monotonic session capability-scope ceilings (`sessions_capability_scope_monotonic`, SQLite migration `042`), SCIM 2.0 actor profile claims and `mergeScimActorProfile`, causal `targetActor` gate isolation, embedded `PlurnkActorSession` / application SDK helpers, and IdP-free local operator WAG token assertions (#687, #688, #691, #695, #697, #698, #699, #700).
  - **Unified RFC 5545 / RFC 8984 Obligations, Event Triggers & Cold Outcomes:** Extend `schedule` with RFC 5545 `VALUE=DATE` / bare `DTSTART` calendar rules (`@plurnk/plurnk-schedule/rules` and `scheduleEnvDefaults`), RFC 8984 Task obligations (`review`/`done`/`fail`/`due` transitions), declarative `on` event triggers (`plurnk.*` and `mcp.*`), unified attenuated session principal authority, and cold `FunctionalityAdapter.coldOutcomes` projections preserving dormant residency state (#693, #698, #700).
  - **Workspace `/entries` CAS, Lazy SEP-2640 MCP Skills & Peer-MCP RENO:** Add conditional `ETag` / `If-Match` workspace `/entries` CAS (`workspace:///` and `session://<name>/`), `workspace/entry-changed` and cold `session/replied` Watch parity, reply media attachments, declarative `PLURNK_MCP_<alias>_SKILLS` with lazy on-demand SEP-2640 skill asset materialization, peer-MCP RENO normalization (`<server>.<verb>` and 1-tool `## Summary` parameter signature projection), `done` RENO `text` + `data` preservation, `@agentclientprotocol/sdk` `^2.16.0` (`schema-v2.0.0-beta.9` Token Usage RFD `token_usage` and `usage_update.cumulativeUsage`), and `@earendil-works/pi-ai` `1.11.0` `schema_enforcement_failed` structured-output retries (#692, #695, #696, #698, #699, #702, #703, #704).
- 4f5f549: Add host-only `PLURNK_SERVICE_EXTENSIONS` third-party plugin admission across
  all five extension seams (`mimetype`, `exec`, `scheme`, `provider`, `module`)
  and `.env.defaults` floor discovery with bind-time startup diagnostics, add
  `plurnk-service backup [<source.db>] <dest.db> [--force] [--json]` for
  permission-hardened (`0600`) online `VACUUM INTO` database snapshots with
  `quick_check` verification, enforce `docker-compose.yml` major-tag parity in
  `package-provenance`, and publish multi-arch GHCR OCI daemon and Dev Container
  Feature artifacts during `release:finalize` (#701).

### Patch Changes

- 94645f7: Normalize unregistered model-tier `<server>.<verb>` URI-scheme-matched
  retrieval/data calls (`<server>://...` and `mcp:///<server>...`) and external
  MCP server `mcp` / cold introspection probes (`describe`, `help`, `tools`,
  empty `list`) into canonical `plurnk.*` operations under RENO without shadowing
  registered server tools or guessing bare relative paths (#702).
- 4390383: Include the single-line compact `ToolInputSchema.asideNote` parameter signature
  in single-tool runtime `## Summary` witnesses so Turn-0 `find(mcp:///*.md)`
  rows expose optional parameters on 1-tool MCP servers such as Plurnk `/mcp`
  `send`, and update `marked` (`^18.4.4`) and `@opencode-ai/models` (`^0.0.173`)
  (#703).
- Updated dependencies
- Updated dependencies [4f5f549]
- Updated dependencies [94645f7]
- Updated dependencies [4390383]
  - @plurnk/plurnk-acp@14.1.0
  - @plurnk/plurnk-auth@14.1.0
  - @plurnk/plurnk-client-kit@14.1.0
  - @plurnk/plurnk-contracts@14.1.0
  - @plurnk/plurnk-mcp@14.1.0
  - @plurnk/plurnk-modules@14.1.0
  - @plurnk/plurnk-parser@14.1.0
  - @plurnk/plurnk-personas@14.1.0
  - @plurnk/plurnk-providers@14.1.0
  - @plurnk/plurnk-schedule@14.1.0
  - @plurnk/plurnk-skills@14.1.0
  - @plurnk/plurnk-meta@14.1.0
  - @plurnk/plurnk-execs@14.1.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.1.0
  - @plurnk/plurnk-models@14.1.0
  - @plurnk/plurnk-agent-skills@14.1.0
  - @plurnk/plurnk-digest@14.1.0
  - @plurnk/plurnk-mimetypes@14.1.0
  - @plurnk/plurnk-mimetypes-application-json@14.1.0
  - @plurnk/plurnk-mimetypes-text-diff@14.1.0
  - @plurnk/plurnk-mimetypes-text-plain@14.1.0
  - @plurnk/plurnk-schemes@14.1.0

## 14.0.0

### Major Changes

- - **Breaking — `@plurnk/plurnk-client-kit` Extraction & `13.0.0` SQLite Support Floor:** Extract DOM-safe interactive slash, schedule, and family command parsers/formatters, browser OAuth 2.1 PKCE helpers, SSE watch/notification stores, and session UI projections from `@plurnk/plurnk-contracts` into `@plurnk/plurnk-client-kit` (`#684`), and re-found the SQLite migration baseline at the `13.0.0` terminal schema (`041_baseline.sql`, schema version `41`; `13.0.0` databases open seamlessly in place while pre-`13.0.0` databases must migrate through `13.x` first, `#686`). Upgrade `@plurnk/plurnk-service`, `@plurnk/plurnk`, and `@plurnk/plurnk-web` to `14.0.0` together.
  - **Reflective Emission Normalization (RENO) & Multi-Edit Lowering:** Codify and enforce Reflective Emission Normalization across `MANIFESTO.md`, `plurnk-parser/SPEC.md`, and `audit:reno` (`#682`, `#683`), normalizing post-training multi-edit tool names (`multi_edit`, `edit_file`, `str_replace_editor`, `apply_edits`, `write_file`), top-level `edit([...])` arrays, hunk array aliases (`Edits`, `changes`, `replacements`, `hunks`, `operations`), cross-file per-item `path`s, `old_str`/`new_str`/`replace_all: true`, mutating `"N,-N"` and 3-mark truncated insert ranges, runtime discovery probes (`plurnk` `describe`/`help`/`list`/`glob`), scheme-miss URIs, and non-HTTP `headers` pagination shorthands into canonical `mcp` operations (`#680`, `#681`, `#683`).
  - **`CRLF` Line-Ending Preservation, Turn-0 `edit` Teaching & Core Organ Decomposition:** Preserve uniform `\r\n` and `\r` line separators across multi-line whole-line and zero-width column-1 edits in `Slicer`, teach canonical `1,1,1,1` insert coordinates and multi-hunk `edits: [...]` batching on the Turn-0 `edit` tool summary (`#680`), and decompose `plurnk-core/src/` into explicit domain subdirectories (`observe`, `sql`, `config`, `content`, `launch`, `teaching`, `session`, `schemes`, `packet`, `loop`, `evidence`, `server`) with boundary enforcement (`#685`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@14.0.0
  - @plurnk/plurnk-client-kit@14.0.0
  - @plurnk/plurnk-acp@14.0.0
  - @plurnk/plurnk-parser@14.0.0
  - @plurnk/plurnk-schemes@14.0.0
  - @plurnk/plurnk-agent-skills@14.0.0
  - @plurnk/plurnk-auth@14.0.0
  - @plurnk/plurnk-digest@14.0.0
  - @plurnk/plurnk-execs@14.0.0
  - @plurnk/plurnk-mcp@14.0.0
  - @plurnk/plurnk-meta@14.0.0
  - @plurnk/plurnk-mimetypes@14.0.0
  - @plurnk/plurnk-modules@14.0.0
  - @plurnk/plurnk-personas@14.0.0
  - @plurnk/plurnk-providers@14.0.0
  - @plurnk/plurnk-schedule@14.0.0
  - @plurnk/plurnk-skills@14.0.0
  - @plurnk/plurnk-mimetypes-application-json@14.0.0
  - @plurnk/plurnk-mimetypes-text-diff@14.0.0
  - @plurnk/plurnk-mimetypes-text-markdown@14.0.0
  - @plurnk/plurnk-mimetypes-text-plain@14.0.0
  - @plurnk/plurnk-models@14.0.0

## 13.0.0

### Major Changes

- Release `v13.0.0` across the lockstep Plurnk platform train:
  
  - **Lockstep runtime versioning (`13.0.0`):** Unified all 37 runtime monorepo packages under one `13.0.0` fixed version line alongside `@plurnk/plurnk-web@13.0.0` and `@plurnk/plurnk@13.0.0` (#1758), and consolidated extended mimetype packages (`ipynb`, `pdf`, `audio`, `image`, `sarif`) into the core monorepo (#1757, #1753).
  - **Standards & authorization:** Adopted Workload Authorization Grants (`{§session-capability-scope}`) with monotonic session capability envelopes and migration `041_session_capability_scope` (#1726), scoped principal capabilities (#1718, #1719, #1720), ACPv2 point-in-time `session/rewind` with migration `040_session_rewind` (#1728), MCP task-backed `plurnk_send` delegation (#1739), MCP server SEP-2640 skills and workspace resources (#1727, #1762, #1764), MCP Registry auth (#1747), stream bearer expiry enforcement (#1746), W3C Trace Context / OpenTelemetry GenAI semantic spans (#1748), and static trust/registry manifests (`server.json`, `agent.json`, `security.txt`, #1752).
  - **Structured outputs & live collaboration:** Added JSON Schema `outputSchema` validation on `done`, `bare`, personas, and inbound MCP surfaces (#1754, #1761), plus ephemeral Yjs collaborative file rooms (#1721).
  - **Members, packet & runtime ergonomics:** Unified workspace membership rules (`members:///<glob>` with `autoAdd`) and `## Members` packet reporting (#1722, #1742), added session packet pressure readouts (#1714, #1759), filtered non-text/tool-incapable models from the catalog (#1760), improved parser coordinate recovery, `wait({ seconds })` loop parking, and single-call visitor diagnostics (#1715, #1723, #1731, #1733, #1734, #1735, #1738, #1763, #1766).
  - **Breaking removals:** Retired `/healthz`, `DOCS_EXCLUDE`, legacy `untrack`, and non-standard surfaces (#1756); completed the cross-repo human-facing documentation sweep (#1725).

### Patch Changes

- @plurnk/plurnk-acp@13.0.0
  - @plurnk/plurnk-agent-skills@13.0.0
  - @plurnk/plurnk-auth@13.0.0
  - @plurnk/plurnk-contracts@13.0.0
  - @plurnk/plurnk-digest@13.0.0
  - @plurnk/plurnk-execs@13.0.0
  - @plurnk/plurnk-mcp@13.0.0
  - @plurnk/plurnk-meta@13.0.0
  - @plurnk/plurnk-mimetypes@13.0.0
  - @plurnk/plurnk-mimetypes-application-json@13.0.0
  - @plurnk/plurnk-mimetypes-text-diff@13.0.0
  - @plurnk/plurnk-mimetypes-text-markdown@13.0.0
  - @plurnk/plurnk-mimetypes-text-plain@13.0.0
  - @plurnk/plurnk-models@13.0.0
  - @plurnk/plurnk-modules@13.0.0
  - @plurnk/plurnk-parser@13.0.0
  - @plurnk/plurnk-personas@13.0.0
  - @plurnk/plurnk-providers@13.0.0
  - @plurnk/plurnk-schedule@13.0.0
  - @plurnk/plurnk-schemes@13.0.0
  - @plurnk/plurnk-skills@13.0.0

## 12.4.0

### Minor Changes

- 963c691: Compact FTS5 delete tombstones during storage reclamation (`optimize` on forced
  or pressured sweeps, bounded `merge` on routine sweeps), govern `plurnk.kill`
  on `exec:///` by address granularity (whole address stops live streams or
  returns `204` on terminated streams leaving output readable; `#channel`,
  `range`, or `pattern` deletes or trims terminated output and surfaces settled
  channels in `largest`), confine model `plurnk.storage` `delete_session` and
  model-facing `largest` sessions strictly to quiescent descendants (own children
  and forks), and avoid SQLite entry materialization (and omit unknown folder
  weights) on path-only `ResourceTreeScheme` `find` queries (#1711).
- 0da79ea: Serve immutable host-owned read-only projections (`skill://plurnk/**`,
  including installed `@plurnk/*` `SPEC.md` and `.d.ts` declarations plus prebuilt
  FTS5 and symbol indexes) from a rebuildable, host-shared, read-only SQLite
  cache (`$XDG_CACHE_HOME/plurnk/host.db`, overridable via
  `PLURNK_SERVICE_HOST_CACHE_DB`, prebuildable offline via
  `plurnk-service host-cache`) excluded from tenant storage quotas, evict legacy
  tenant `skill://plurnk/**` rows during startup storage preparation on upgraded
  databases, and evict cold reproducible search `derivations` under quota pressure
  (before aggressive stream trimming or `507`) with transparent on-demand
  re-derivation for `~` and `&` queries while keeping unlimited workstations eager
  (#1712).
- 9f5ddfa: Add migration `039_log_recycle_bin.sql` and a model-invisible hidden recycle bin
  for curated (`active = 0`) log history under tight storage quotas: model
  surfaces (`## Storage Quota`, `plurnk.storage status`, `storage:///`) report
  live bytes excluding exclusive recycle-bin payloads, operator surfaces report
  physical bytes plus optional exclusive `binBytes`, writes under a hard physical
  ceiling run a staged purge ladder (expired forensics + cold reproducible
  derivations → oldest-killed `active = 0` log & unreferenced `ops`/`reasoning`
  turn-source bin → aggressive sealed-stream trim → `507` only on live bytes),
  reading purged coordinates returns deterministic `410 payload-purged`, unlimited
  workstations (`quota = -1`) never purge the bin, and `FORK` and `plurnk-digest`
  preserve purged tombstones cleanly (#1713).

### Patch Changes

- Updated dependencies [963c691]
- Updated dependencies [9f5ddfa]
  - @plurnk/plurnk-schemes@4.0.3
  - @plurnk/plurnk-contracts@12.4.0
  - @plurnk/plurnk-digest@4.0.5

## 12.3.0

### Minor Changes

- Surface unobserved passive-stream growth and pre-existing passive streams as initially visible `_plurnk` `READ` observations bounded by `PLURNK_SERVICE_PREVIEW_LINES` and `PLURNK_SERVICE_PREVIEW_CHARS` with `{§tokenomics}` arrival context-fit (#1708), bump `glob` to `^15.0.3` and `minimatch` to `^11.0.12` (#1709), and raise the optional `@plurnk/plurnk-web` floor to `^6.4.0` (#1705).

## 12.2.0

### Minor Changes

- d4ebe0a: Add `PLURNK_PERSONA` cascade default selector for new root sessions
  (`host -> service -> workspace -> session`) and include resolved `detail.body`
  on active workspace `personas` list projections (#1703).

### Patch Changes

- Updated dependencies [d4ebe0a]
- Updated dependencies
  - @plurnk/plurnk-personas@1.3.0
  - @plurnk/plurnk-acp@5.4.2
  - @plurnk/plurnk-auth@2.2.3
  - @plurnk/plurnk-mcp@5.6.2
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.11
  - @plurnk/plurnk-models@4.2.2

## 12.1.0

### Minor Changes

- **Unified Content Store, Storage Deduplication & Boot Reclamation:** Unify `packet_items` into SHA-256 reference-counted `contents` and deduplicate `turns.packet` `assistantRaw` payloads (`037`, `#1695`), enforce monotonic entity and log sequence IDs across deletions (`038`), and drain SQLite WAL/freelist pages on startup under storage pressure (`#1698`).
- **Bounded Reads & Media Summary Projection:** Default `PLURNK_SERVICE_READ_MAX_TOKENS` to `65536`, clarify `413` range guidance, project deterministic media summaries on full-range `1,-1` native media reads, and bound open stream reads (`#1696`).
- **Model-Facing Teaching Corpus, `$PLURNK_ENV` Receipts & Functionality Recovery:** Establish `MODEL_DOC_STYLE.md` and `scripts/model-doc-policy.mjs`, overhaul all 18 model-facing reference pages (exposing `skill://plurnk/configuration/notifications.md`), emit `"env": ["KEY"]` receipts on settled `exec:///` streams when `$PLURNK_ENV` mutates scope, and recover Functionality `definition` envelopes and selector-only `enabled` toggles (`#1701`).
- **Multimodal Route-Chain Failover, OCI Packaging & Perimeter Alignment:** Probe compatible-endpoint `inputModalities` during heterogeneous route failover (`#1692`, `#1694`), ship official multi-arch OCI container packaging and detached GPG `SHA256SUMS.asc` release provenance (`#1693`), and retire `@plurnk/plurnk-xr` (`#1702`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-acp@5.4.1
  - @plurnk/plurnk-contracts@12.3.1
  - @plurnk/plurnk-execs-common@3.0.10
  - @plurnk/plurnk-mcp@5.6.1
  - @plurnk/plurnk-meta@4.3.2
  - @plurnk/plurnk-personas@1.2.4
  - @plurnk/plurnk-providers@7.4.0
  - @plurnk/plurnk-schedule@4.2.1
  - @plurnk/plurnk-schemes-http@3.2.2
  - @plurnk/plurnk-skills@3.3.4

## 12.0.0

### Upgrade

Upgrade `@plurnk/plurnk` (`12.0.0`), `@plurnk/plurnk-service` (`12.0.0`), and `@plurnk/plurnk-web` (`6.3.0`) together. Existing SQLite databases (`v8.0.0`+) upgrade automatically in place (schema versions 35–36).

- **Removed configuration knob (`PLURNK_SERVICE_MEMBERS_MODEL_SCOPE`):** Explicit model `read` calls auto-admit non-ignored project files (`PLURNK_MEMBERS_AUTO_ADD=1`) while filesystem confinement remains governed by `PLURNK_SERVICE_PROJECT_ROOT_BASE` and `PLURNK_SERVICE_FILE_CREATE_SCOPE` (`#1681`). Existing `PLURNK_SERVICE_MEMBERS_MODEL_SCOPE` rows in `service_config` / `workspace_config` are cleaned up automatically during migration.
- **Opt-in `@plurnk/plurnk-xr`:** `@plurnk/plurnk-xr` is no longer installed by default via `@plurnk/plurnk-service` `optionalDependencies` (`#1688`); install `@plurnk/plurnk-xr` explicitly when `/xr` is desired.
- **Explicit workspace lifecycle on `_plurnk/action` (`@plurnk/plurnk-acp` `5.4.0`):** Workspace-scoped actions return `404 workspace-not-found` when targeting a workspace name that has not been created via `workspace.create` or `session/new`, rather than auto-vivifying empty workspaces (`#1676`).
- **Log curation & diagnostic contract:** `200` `log:///` `kill` receipts remain active (`{"retired": N}`, omitting `targets`), Turn-1 `_plurnk` `initialization` entries refuse curation atomically with `409 initialization-not-curatable` (`#1686`, `#1687`), `404` and state/policy outcomes omit workflow `recovery` prose (`FILE_MISS_RECOVERY` retired), and `Notice.directive` separates model repair forms from `Notice.message` (`#1690`).
- **Leanness:** System prompt `~35 tok` (`132 chars`), cold-start Turn-0 floor `~3,140 tok` (`plurnk-core` `report:floor`).

### Major Changes

- Retire `PLURNK_SERVICE_MEMBERS_MODEL_SCOPE` while auto-admitting explicit non-ignored model file reads (`#1681`), remove `@plurnk/plurnk-xr` from default `optionalDependencies` (`#1688`), keep `200` `log:///` `kill` receipts active (`{"retired": N}`, omitting `targets`) and refuse Turn-1 `_plurnk` `initialization` curation with `409 initialization-not-curatable` (`#1686`, `#1687`), detect idle-child `wait` deadlocks (`409 wait-deadlock`) and enforce OTP mailbox sovereignty and bilateral `send` completion (`#1674`, `#1687`), and coerce collision-free topic keys on model-tier `note` calls (`#1681`).

### Minor Changes

- Add Stage 1 `$XDG_CONFIG_HOME/plurnk/conf.d/*.{conf,env}` drop-ins, `mcp.d/*.json` drop-ins beneath `mcp.json`, opt-in `system` vendor roots (`$XDG_CONFIG_DIRS`), and `PLURNK_SERVICE_EXEC_ENV_INCLUDE` (`#1685`), add `*_API_KEY_FILE` credential indirection, `StartedModule.reload()`, and `SIGHUP` Watch broadcasts (`#1682`), add `ServiceUsageStatus`, `service.usage.status`, and offline `plurnk-service usage` (`#1683`), add capability-checked heterogeneous route chains and failover (`#1684`), add host-only schedule recurrence and count caps (`#1678`) and workspace host-effect burst circuit breakers (`#1671`), and stop auto-vivifying uncreated workspaces on `_plurnk/action` (`404 workspace-not-found`, `#1676`).

### Patch Changes

- Eradicate `404` and state/policy recovery bloviation (`FILE_MISS_RECOVERY`), tier-match parser working forms (`mcp(...)` vs `<server>.<tool>(...)`), separate `Notice.directive` from `Notice.message`, and eliminate `title` + `detail` stuttering (`#1690`), classify deterministic provider/skill/HTTP permafails (`retryable: false`) and strip internal operator recovery mechanics and host paths from model-facing diagnostics (`#1675`), and refresh `@opencode-ai/models` (`0.0.158`), `glob` (`^15.0.2`), and `music-metadata` (`^13.1.0`) (`#1677`, `#1680`).
- Updated dependencies
- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@12.3.0
  - @plurnk/plurnk-meta@4.3.1
  - @plurnk/plurnk-parser@6.2.1
  - @plurnk/plurnk-acp@5.4.0
  - @plurnk/plurnk-schemes@4.0.2
  - @plurnk/plurnk-mcp@5.6.0
  - @plurnk/plurnk-skills@3.3.3
  - @plurnk/plurnk-personas@1.2.3
  - @plurnk/plurnk-providers@7.3.0
  - @plurnk/plurnk-models@4.2.1
  - @plurnk/plurnk-mimetypes@3.2.2
  - @plurnk/plurnk-schedule@4.2.0
  - @plurnk/plurnk-modules@5.3.0

## 11.2.0

### Minor Changes

- 4a0b9b4: Unwrap ACP JSON-RPC `RequestError.data` (`data.problem ?? data`) in
  `Problems.fromError()`, emit causal `originMessageId` and `workspaceId` on live
  and replayed `agent_message_chunk` `_meta.plurnk` updates, and exempt passive
  `session.reference.read` lookups from resetting daemon `idleSince` (#1669).
- fafbd4d: Expose authenticated read-only `GET /share` (`?format=sqlite|digest-tar` and
  optional `?workspaceId=<id>` / `?workspace=<name>`, rejecting `format=sqlite`
  with workspace scope) backed by worker-thread `VACUUM INTO` / digest `.tar.gz`
  streaming (`packTarGzDirectory` / `extractTarGzStream` in
  `@plurnk/plurnk-contracts/port`) with single-flight concurrency, `"http:share"`
  quiescence protection, and disconnect scratch cleanup, and confine
  `workspace.share` folder writes under `ProjectRootPolicy`, `FileCreationPolicy`,
  and `StorageAccounting` write admission (#1666).
- 859fd44: Add dial-time `createPublicLookup` DNS-rebinding protection, `HTTPS_ONLY`
  scheme guards (`PLURNK_SCHEMES_HTTP_HTTPS_ONLY`, `PLURNK_MCP_HTTPS_ONLY`),
  streaming response and WebSocket frame bounds
  (`PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES`, `PLURNK_MCP_MAX_RESPONSE_BYTES`),
  outbound HTTP/WS timeouts and concurrency caps
  (`PLURNK_SCHEMES_HTTP_MAX_CONCURRENT`), `PLURNK_MCP_HOSTS`, and `ConfigPolicy`
  host-confinement floors (#1668).

### Patch Changes

- af9c5f0: Export browser-safe IEC storage formatters (`formatBytes`, `parseStorageSummary`,
  `formatStorageStatusReport`, `formatStorageReclaimReport`), MCP resource URI
  helpers (`buildMcpResourceUri`, `resourcePath`), and parameter-stripping MIME
  taxonomy / media suffix helpers (`classifyMimetype`, `extensionForMimetype`,
  `mimetypeForExtension`) from `@plurnk/plurnk-contracts`, export streaming
  `AF_UNIX` `createUnixSocketFetch` from `@plurnk/plurnk-contracts/port`, and
  align default `PLURNK_SCHEMES_HTTP_USER_AGENT` to
  `"Plurnk/1.0 (+https://plurnk.xyz)"` (#1670).
- bacc0b6: Surface `(pass 'target' "message://<session>/<id>" when multiple are open)` on
  `done` and `fail` summaries in `mcp:///plurnk.md` while keeping `done.json` and
  `fail.json` `examples` targetless for single-message sessions (#1672).
- b6cbd5f: Report `501 scheme-not-found` with `Registered schemes: ...` recovery when `edit`
  targets an unregistered scheme and align `copy`/`move` unregistered-scheme
  `detail` text on `Scheme '<name>' is not registered.` (#1664).
- 83d8163: Ensure `service.storage.status`, `storage:///`, and `plurnk.storage` `status`
  execute strictly read-only (`readOnly: true`), stop triggering emergency stream
  segment trimming from `StorageAccounting.status()` on `pressure` or content
  deletion, and scope workspace-quota emergency stream head-segment rotation to
  the breached `workspaceId` so unrelated workspaces retain their stream history
  (#1667).
- Updated dependencies [4a0b9b4]
- Updated dependencies [af9c5f0]
- Updated dependencies [fafbd4d]
- Updated dependencies [859fd44]
- Updated dependencies [83d8163]
  - @plurnk/plurnk-contracts@12.2.0
  - @plurnk/plurnk-acp@5.3.0
  - @plurnk/plurnk-mcp@5.5.0
  - @plurnk/plurnk-mimetypes@3.2.1
  - @plurnk/plurnk-schemes@4.0.1
  - @plurnk/plurnk-meta@4.3.0

## 11.1.0

### Minor Changes

- a538bed: Add native `google-vertex` Gemini catalog and streaming transport support,
  normalize wire-reported `usage.cost`, `usage.estimated_cost`, and BYOK charges
  on `openai-compatible` and `llama-server` gateways, and preserve additive cache
  hits and omitted-zero cache/reasoning token details across Anthropic Messages,
  Bedrock Converse, OpenAI Responses, Google/Vertex, and `llama-server` (#1654).

### Patch Changes

- 7c06ba3: Send `_plurnk/action` target routing hints on the top-level action envelope in
  `PlurnkAcpClient.action()` while stripping non-schema target keys on
  workspace/session module actions, expose client connection/handler lifecycle
  seams and optional server peer metadata on `@plurnk/plurnk-acp`, bound
  `BrowserOAuthClient` HTTP and Web Lock waits under `timeoutMs` with isolated
  caller `AbortSignal` handling, and support dotted skill names in
  `buildPromptBlocks()` (#1663).
- f0d328b: Preserve `PlurnkAcpClient` cursor tracking (`latestCursorId` and reconnect
  `_plurnk_cursor` delta replay) when `resumeSession` or `ensureSession` attaches
  using an unqualified `sessionId` (#1658).
- 8c3ed2e: Align operator and integrator documentation across `INSTALL.md` and package
  READMEs with the runtime-neutral `v11` ACP/Watch/OAuth client SDKs,
  `service.<family>` Functionality overlays, per-server encrypted MCP secrets, and
  live encrypted `plurnk-service config set <KEY>` secret storage (#1660).
- Bump `jose` to `^6.3.0` (#1665).
- 58f5507: Decompose >1,500-LOC orchestrator modules (`plurnk-mcp` `Module.ts`,
  `plurnk-acp` `actions.ts`, and `plurnk-core` `Daemon.ts`, `service.ts`,
  `Dispatcher.ts`, and `Exec.ts`) into cycle-free domain collaborators (#1662).
- b6d5ab6: Abort in-flight Streamable HTTP `/mcp` exchanges when a client closes its TCP
  write side (`FIN` under Node `http.Server` `allowHalfOpen`) before response
  headers are sent, and flush graceful `subscriptions/listen` completion frames
  on `McpServerModule.close()` before terminating remaining exchanges (#1657).
- 84d7397: Support optional client-only `secrets` on `service.mcp.{add,replace}` and
  `workspace.mcp.{add,replace}` staged into initial connection preparation before
  committing to `SecretStore`, eliminating cold-preparation `502` failures when
  adding `${SECRET}`-parameterized MCP servers while keeping `secrets` excluded
  from `McpServerDefinition`, SQLite, and model-originated `plurnk.mcp`
  operations (#1661).
- Updated dependencies [7c06ba3]
- Updated dependencies [f0d328b]
- Updated dependencies [8c3ed2e]
- Updated dependencies
- Updated dependencies [58f5507]
- Updated dependencies [b6d5ab6]
- Updated dependencies [84d7397]
- Updated dependencies [a538bed]
  - @plurnk/plurnk-acp@5.2.0
  - @plurnk/plurnk-contracts@12.1.0
  - @plurnk/plurnk-mcp@5.4.0
  - @plurnk/plurnk-providers@7.2.0
  - @plurnk/plurnk-auth@2.2.2
  - @plurnk/plurnk-modules@5.2.2
  - @plurnk/plurnk-models@4.2.0

## 11.0.0

### Major Changes

- be6b390: Complete pre-v11 consumer integration capabilities: passive cold-wake linger
  (`PLURNK_SERVICE_PASSIVE_IDLE_EXIT_SEC`), discrete `service/hibernating` Watch
  notifications, Unix domain socket listening (`PLURNK_SOCKET`, `--socket`,
  `AF_UNIX` `LISTEN_FDS=1`, and `EX_TEMPFAIL` `75` on `EADDRINUSE`), service-tier
  provider credential scope isolation, shared contract and MCP URI helpers, ACP
  media attachment filename/extension preservation, causal `originMessageId`
  propagation across replies and gates, durable `session.reference.*` ACP actions
  with `workspaceId` on `session/replied`, and `?passive=1` `service.storage.status`
  quiescence exemption (#1636, #1637, #1639, #1640, #1641, #1642, #1643, #1644, #1645).
- 17b3518: Add producer-owned Passive Streams (`stream.append`, `stream.close`, continuous
  MCP resource watches, and coalesced `{§env-delta}` updates), retire the static
  SQLite content length ceiling, and replace single-cell stream buffers with
  line-segmented SQLite forever streams (`entry_channel_segments`) with FIFO head
  rotation (#1634).

### Minor Changes

- bca4b01: Add non-obligating passive (`reply: false`) and active cast (`reply: false,
  wake: true`) message delivery across `plurnk.send`, `ApplicationPort.runLoop`,
  and ACP `session/prompt` (`_meta.plurnk`) (#1615).

### Patch Changes

- b54001d: Retain `authorization_required` and `authorization_completed` notices in
  `loop_notices` (`## Notices`) with per-alias supersession and wake `202`-parked
  loops when out-of-band sign-in activates a Functionality definition (#1652).
- 649222e: Drop live `-- INIT:` triggers referencing `log_entries` and `contents` before
  rebuilding tables in migration `034_passive_streams.sql`, and wire
  `projection: "messages"` and message-coordinate `_plurnk_cursor` advancement
  into `PlurnkAcpClient` (#1648, #1649).
- 3ad5825: Normalize writable `origin` scopes on non-`list` Functionality model calls and
  treat named-family `{ alias, ...listQuery }` invocations as read-only
  single-alias inspections (#1650).
- 54dcdb1: Attribute `log:///` `kill` notices whose model turn left zero active rows in
  tool-call history (`Your prior turn (<L>/<T>, omitted from tool-call history)`)
  so models recognize their own completed curation turn (#1653).
- 5ca1f2b: Normalize model self-session send calls, clarify silent done completion, and
  suppress blank or lateral-peer Watch session/replied events (#1614).
- 84cddd1: Apply `{§tokenomics}` arrival context-fit on non-waking passive (`reply: false`)
  message publication so oversized passive payloads land born-folded (#1615).
- df64124: Filter hidden tools across runtime Markdown summaries, tool invocations, detail
  sections, and JSON catalogs regardless of tool order (#1651).
- d6ecb57: Coerce bare `SESSION_NAME` `target` values on model-tier `work` and `fork`
  calls alongside non-empty prompts to `session://<name>` URIs (#1655).
- Updated dependencies [be6b390]
- Updated dependencies [649222e]
- Updated dependencies [5ca1f2b]
- Updated dependencies [bca4b01]
- Updated dependencies [17b3518]
- Updated dependencies [ea75954]
- Updated dependencies [d6ecb57]
  - @plurnk/plurnk-contracts@12.0.0
  - @plurnk/plurnk-mcp@5.3.0
  - @plurnk/plurnk-acp@5.1.0
  - @plurnk/plurnk-meta@4.2.0
  - @plurnk/plurnk-parser@6.2.0
  - @plurnk/plurnk-schemes@4.0.0
  - @plurnk/plurnk-mimetypes@3.2.0
  - @plurnk/plurnk-agent-skills@2.1.2
  - @plurnk/plurnk-auth@2.2.1
  - @plurnk/plurnk-digest@4.0.4
  - @plurnk/plurnk-execs@5.0.2
  - @plurnk/plurnk-modules@5.2.1
  - @plurnk/plurnk-personas@1.2.2
  - @plurnk/plurnk-providers@7.1.2
  - @plurnk/plurnk-schedule@4.1.2
  - @plurnk/plurnk-skills@3.3.2

## 10.0.1

### Patch Changes

- b3e9e75: Suggest empty `text: ""` in the `[results_pending]` unread-receipts notice so
  closing turns do not emit duplicate speech replies (#1603).
- Scope `PLURNK_EXECS_*` (`PLURNK_EXECS_ONLY`, `PLURNK_EXECS_<TAG>=0`) strictly to
  discovered `plurnk.kind === "exec"` host-subprocess packages so `PLURNK_EXECS_ONLY=`
  disables host executors fail-closed while preserving `FunctionalityManager`
  (`mcp`, `env`, `skills`, `personas`, `schedule`, `members`, `question`) and
  module/MCP protocol runtimes (#1608).
- Spell the working `kill` call form in `budget_exceeded`, omit Turn-1 `_plurnk`
  initialization rows and `_plurnk`-origin `mcp://`/`skill://` reference seeds
  from `## Log Curation.largest` while emitting a one-turn `warn` `log_curated`
  recovery notice when unanswered Open Messages or Turn-1 orientation entries
  are retired, and update `kill`'s bulk glob example to Turn `2+`
  (`log:///1/[2-7]/*/{read,sh}`) (#1609).
- Pull bundled dependencies to `npm latest` and enforce cross-repo manifest floor
  and lockfile drift checks (#1606).
- Unify calm, factual runtime notices and refusals (`budget_exceeded`,
  `continued_without_note`, `open_messages_unresolved`, `results_pending`,
  `log_curated`, `path_normalized`, `read_fanout_bounded`, `edit_merged`,
  `UNATTENDED_RECOVERY`, and `Exec` `scratch-unavailable`), normalize model-authored
  `@hash` scopes supplied in `pattern` onto `range`, omit `readOnly` definition
  fields and order mutation and discovery properties ahead of list pagination in
  `#familyInputSchema`, and align `CoreOperationTools`, `QuestionTool`, and
  `docs/*.md` with `TEACHING.md` (#1611).
- Updated dependencies
  - @plurnk/plurnk-contracts@11.0.1
  - @plurnk/plurnk-mcp@5.2.1
  - @plurnk/plurnk-meta@4.1.1
  - @plurnk/plurnk-mimetypes-image@2.1.3
  - @plurnk/plurnk-personas@1.2.1
  - @plurnk/plurnk-providers@7.1.1
  - @plurnk/plurnk-schedule@4.1.1
  - @plurnk/plurnk-schemes-http@3.1.2
  - @plurnk/plurnk-skills@3.3.1

## 10.0.0

### Major Changes

- Establish the homomorphic `GET /notifications` Watch plane (`Snapshot ⊕ Deltas === Snapshot'`) and unified single-pass `SessionOverview` (#1601, #1602):

  - Default `GET /notifications[/<workspace>[/<session>]]` to Watch hydration: cold connects and out-of-window `Last-Event-ID` cursors emit a tear-free `notifications/snapshot` frame (`PLURNK_SERVICE_NOTIFICATIONS_SESSIONS`, `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`) at `id: <epoch>:<watermarkId>` before live deltas, in-window `Last-Event-ID` cursors replay missed deltas with zero snapshot overhead, and `?since=now` opts into tail-only streaming with `notifications/resync`.
  - Move full `log/entry` (`LogEntryWire`) journal broadcasts from `DAEMON_NOTIFICATION_EVENTS` and the Watch ring buffer to in-process `subscribeToRuntimeStream`, adding compact `session/replied` (`ApplicationSessionReply` + optional `repliedToActors`) and bounded `loop/started.opening` + `loop/started.session` (`ApplicationOverviewSession`) on the Watch bus so woken omitted sessions materialize without reconnects.
  - Enrich `readSessionOverview` (`SessionOverview`) to return all non-archived workspaces in scope (including empty workspaces), `parentName`, `parentOrigin`, loop-1 `opening` prompt excerpts, and open review `proposals` + `interactions` in one pass while retaining all active (`running`, `parked`, `queued`) and gated sessions past `limit`.

- 3d53337: Add the in-service `service` tier across the configuration and Functionality
  cascades (#1581):
  
  - Establish one two-stage monotonic cascade (`host → service → workspace →
    session → turn`), keeping bind-time, host-confinement, and family-managed
    keys strictly host-only while narrowing ceilings monotonically and emitting
    loud `configuration_service_shadow` notices + `ConfigEntry.shadows` when
    service overrides shadow explicit host values.
  - Add the dedicated client-only `config` plane (`service.config.{list,set,unset}`,
    `workspace.config.{list,set,unset}`) gated by the fail-safe
    `PLURNK_SERVICE_CLIENT_CONFIG` allowlist (advertised on
    `ApplicationDaemonPolicy.config`), isolating secrets exclusively in encrypted
    `$XDG_STATE_HOME/plurnk/config-secrets.enc` (`0600` AES-256-GCM + HKDF)
    outside SQLite and `share`, plus `plurnk-service config {set,unset}` with
    stdin secret support and `SIGHUP` live reload.
  - Retire `workspace.create({ settings })` and `_meta.plurnk.settings` in favor
    of canonical `{ config?, client? }` backed by `workspace_config` (migration
    `031` migrates existing `workspaces.settings` knobs in place and renames
    persisted `"service"` Functionality origins to `"host"`).
  - Rename the read-only external Functionality origin from `"service"` to
    `"host"` (`409 alias-host-owned`), and uniformly project client-only
    `service.<family>.*` actions (`mcp`, `skills`, `personas`, `env`) plus
    daemon-wide `service.mcp.oauth.{begin,complete}` with shared encrypted grants
    and client confinement on `service`-origin definitions.

### Minor Changes

- eb0293a: Advertise per-family Functionality scopes (`policy.familyScopes`), retire
  `service.schedule.*` and `service.members.*` as workspace-only families, add
  `models.providers` and `config/changed` discrete notifications for live
  provider onboarding, and isolate MCP `${NAME}` expansion from daemon provider
  credentials and `PLURNK_*` secrets (#1588).
- 9bccab8: Support `!`-prefixed deny exclusions (`!KEY`, `!PREFIX_*`, `!credentials`) in
  `PLURNK_SERVICE_CLIENT_CONFIG` with unconditional deny-wins precedence and
  fail-closed validation (#1597).
- 12055f7: Separate exterior actor durable identity (`id` / OIDC `sub`) from human
  presentation (`handle`, optional `name`) across OIDC claim extraction,
  `_meta.plurnk.actor` and client `plurnk.send`, `message://<session>/<handle>_<seq>`
  key allocation, model packet rows (`## Log` and `## Open Work`), `LogEntryWire`
  `repliedToActors`, and symmetric `actorProfile` / `actorProfiles` metadata on
  ACP incoming and reply `session/update` events (#1586, #1600).
- 9319f97: Add per-server encrypted MCP secret storage
  (`{service,workspace}.mcp.secrets.{list,set,unset}`) with
  `workspace > service > env` precedence, live connection refresh, diagnostic
  redaction, and client-ownership protection against model mutations (#1590).
- 1f24586: Reset session reasoning effort to the target route's configured default on
  model switches without an explicit effort, decouple child-model effort from the
  parent session's effort, and expose catalog `cost` metadata alongside
  `minInputPer1M`, `maxInputPer1M`, and `sort` (`selector`, `cost-asc`,
  `cost-desc`, `context-desc`) filtering on `models.list` (#1587).
- 5bed5c7: Add opt-in outbound model-call attribution HTTP headers (`X-Plurnk-*`) via
  `PLURNK_PROVIDERS_ATTRIBUTION_HEADERS` and
  `PLURNK_PROVIDERS_PROVIDER_<NAME>_ATTRIBUTION_HEADERS`, plus a
  `ProviderMetadataSeam` (`registerProviderMetadataContributor`) in
  `@plurnk/plurnk-modules` projecting sanitized `X-Plurnk-Meta-*` headers on
  routes opting into `module` (#1573).
- ee510ef: Adopt `@possumtech/sqlrite@^6.7.0` and add `PLURNK_SERVICE_SQLITE_WORKER`
  (#1583):
  
  - Add `PLURNK_SERVICE_SQLITE_WORKER=1` (`1` = default Worker-isolated SQLite
    writer; `0` = in-thread async facade with zero Worker V8 isolates, requiring
    `PLURNK_SERVICE_SQLITE_READERS=0`), validated offline in `config check` and
    on database open.
  - Simplify read-only catalog opening in `@plurnk/plurnk-models` using
    `sqlrite@6.7.0`'s native `readOnly: true` option without manual `SqlRiteCore`
    ownership handoff.
  - Document `PLURNK_SERVICE_SQLITE_WORKER=0` in `plurnk-core/SPEC.md` and
    `plurnk-core/INSTALL.md`, and honor it in `npm run bench:memory`.

### Patch Changes

- 9c7380b: Prevent `DaemonLock` from self-deadlocking on stale same-PID lockfiles inside
  restarted PID namespaces/containers (#1574) and redact embedded non-symbolic
  credentials inside `PLURNK_MCP_<alias>` configuration overrides before
  persisting to the lockfile or displaying in `config` (#1575).
- 9d04649: Bound transient in-memory caches and reclaim memory on workspace cooling and
  retention sweeps: evict `MembershipMaterialization` settled-stat caches and run
  `PRAGMA shrink_memory` in `WorkspaceResidency` and `Retention`, LRU-bound
  cold-workspace persona reads and `llms.txt` origin attempts, evict archived or
  empty workspaces from `Scheduler` RAM, clean up `#configurationNotices` on MCP
  teardown, switch `_search-exclusion` to a single-entry cache, and add a
  repeatable `npm run bench:memory` footprint benchmark (#1579).
- 91be321: Decouple `@plurnk/plurnk-mimetypes/runtime` from eager structural query
  toolkits (`json-p3`, `@xmldom/xmldom`, `xpath`), lazy-load `@plurnk/plurnk-digest`
  and `EvidenceReader` in daemon/CLI share paths, lazy-load `OidcVerifier` (`jose`)
  in `@plurnk/plurnk-auth`, and defer `@modelcontextprotocol/client` / `server` /
  `core` inside `@plurnk/plurnk-mcp` until MCP connections or `/mcp` requests
  actually run (#1578).
- 6417e49: Reduce cold-boot, CLI-command, and workspace-activation memory footprint
  (#1582):
  
  - Set `NODE_OPTIONS=--max-semi-space-size=4` and `MALLOC_ARENA_MAX=2` in
    `plurnk-core/plurnk.service` and document V8 semi-space/old-space/arena
    tuning in `plurnk-core/INSTALL.md`.
  - Export `BaseHandler`, `HandlerContent`, and `projectJsonToXml` from
    `@plurnk/plurnk-mimetypes/runtime` and migrate built-in leaf mimetype
    handlers off the eager barrel onto `/runtime`, deferring structural query
    imports until invoked.
  - Lazy-load `yaml` on first frontmatter parse in `@plurnk/plurnk-agent-skills`
    and `@plurnk/plurnk-mimetypes-text-markdown`.
  - Dynamically import `Daemon`, `HttpListener`, `ServiceModules`, and
    `ProviderInstantiate` in `plurnk-core/src/service.ts` so CLI control commands
    avoid booting the full daemon and ACP graph.
- 0501b73: Enforce `PLURNK_MEMBERS_AUTO_ADD` as a monotonic ceiling key in `ConfigPolicy`
  so a host-level `PLURNK_MEMBERS_AUTO_ADD=0` lockout cannot be widened to `1`
  via `service.config.set` (#1595).
- 6811419: Store the Models.dev catalog in read-only SQLite via `@possumtech/sqlrite`
  (`catalog.db` and `$XDG_CACHE_HOME/plurnk/models.db`) instead of eager JSON
  snapshots, add indexed `listProviders()`, `listCatalogProviders()`, and
  `queryCatalog()`, and back model catalog discovery with SQLite queries (#1576).
- e00435b: Upgrade `@possumtech/sqlrite` to `^7.0.0` (strict named SQL parameter checks
  and typed `SqlRite.d.ts` parameter signatures) and `exifreader` to `^4.56.0`
  (#1584).
- 00389eb: Report `Pending results are ready. Continuing.` instead of
  `Nothing is in flight. Continuing.` when `WAIT` runs while closed streams or
  concluded children/replies still have undelivered terminal results queued for
  the next turn boundary (#1584).
- Updated dependencies [616f03c]
- Updated dependencies [eb0293a]
- Updated dependencies [ae4298a]
- Updated dependencies [12055f7]
- Updated dependencies [9d04649]
- Updated dependencies [60038e1]
- Updated dependencies [91be321]
- Updated dependencies [6417e49]
- Updated dependencies [9319f97]
- Updated dependencies [1f24586]
- Updated dependencies [5bed5c7]
- Updated dependencies [3d53337]
- Updated dependencies [6811419]
- Updated dependencies [ee510ef]
- Updated dependencies [e00435b]
- Updated dependencies [522a568]
  - @plurnk/plurnk-acp@5.0.0
  - @plurnk/plurnk-contracts@11.0.0
  - @plurnk/plurnk-modules@5.2.0
  - @plurnk/plurnk-providers@7.1.0
  - @plurnk/plurnk-mcp@5.2.0
  - @plurnk/plurnk-skills@3.3.0
  - @plurnk/plurnk-personas@1.2.0
  - @plurnk/plurnk-schedule@4.1.0
  - @plurnk/plurnk-parser@6.1.0
  - @plurnk/plurnk-auth@2.2.0
  - @plurnk/plurnk-mimetypes@3.1.0
  - @plurnk/plurnk-schemes@3.6.0
  - @plurnk/plurnk-agent-skills@2.1.1
  - @plurnk/plurnk-mimetypes-application-json@2.0.4
  - @plurnk/plurnk-mimetypes-text-diff@2.0.4
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.10
  - @plurnk/plurnk-mimetypes-text-plain@2.0.4
  - @plurnk/plurnk-models@4.1.0
  - @plurnk/plurnk-digest@4.0.3
  - @plurnk/plurnk-execs@5.0.1

## 9.1.0

### Minor Changes

- f4c6ae9: Enforce operator MCP workspace transport allowlist, public-URL SSRF guard for
  workspace MCP and direct HTTP/WS transports, and publish MCP policy via ACP
  (#1564).
- 8032dbd: Enforce unified physical `realpath` containment for local project-scoped skill
  and persona sources (`path-containment.ts` in `@plurnk/plurnk-meta`), and
  advertise registered Functionality `families` in `daemonPolicy()` (#1567, #1569).
- 11b9e32: Add operator-enforced project-root and membership confinement
  (`PLURNK_SERVICE_PROJECT_ROOT_BASE`, `ApplicationDaemonPolicy`, and ACP
  `initialize` `_meta.plurnk.policy`) (#1563).
- 4563cf3: Add operator confinement controls (`PLURNK_SKILLS_WORKSPACE_SOURCES`,
  `PLURNK_SKILLS_PUBLIC_ONLY`) and project-root symlink containment for Agent
  Skills, publishing skills policy via `daemonPolicy()` and ACP (#1565).

### Patch Changes

- 9de7a79: Settle model `authorization-required` Functionality mutations immediately with
  their `202` JSON handoff body (terminal `200` execution status), preserve
  in-flight dynamic-loopback MCP OAuth pending attempts across unchanged
  re-enable, surface bounded secret-redacted `diagnostic` details on
  `oauth-callback-invalid` Problems (#1571), and reject non-boolean `enabled` and
  non-`true` `remove` control flags with field-specific `400 arguments-invalid`
  diagnostics (#1572).
- 428ca69: Treat exact-target `404` probes as selecting zero items in `Dispatcher.selects`
  so Turn 0 omits missing `READ` targets (such as `skill://plurnk/pattern.md`
  when `skills` fails startup configuration) instead of crashing initialization.
- Updated dependencies [da974aa]
- Updated dependencies [0df49a9]
- Updated dependencies [f4c6ae9]
- Updated dependencies [9de7a79]
- Updated dependencies [8032dbd]
- Updated dependencies [11b9e32]
- Updated dependencies
- Updated dependencies [4563cf3]
  - @plurnk/plurnk-contracts@10.1.0
  - @plurnk/plurnk-auth@2.1.0
  - @plurnk/plurnk-acp@4.1.0
  - @plurnk/plurnk-models@4.0.8
  - @plurnk/plurnk-providers@7.0.1
  - @plurnk/plurnk-meta@4.1.0
  - @plurnk/plurnk-modules@5.1.0
  - @plurnk/plurnk-mcp@5.1.0
  - @plurnk/plurnk-personas@1.1.0
  - @plurnk/plurnk-skills@3.2.0
  - @plurnk/plurnk-schedule@4.0.2

## 9.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-service/issues).

### Highlights

- **Wire & Protocol Freeze:** Universal `mcp` wire tool places required `aside` ahead of `arguments` (`{ server, tool, aside, arguments }`) with RENO model-tier toleration (`#1561`); all `ApplicationPort` and ACP v2 wire payloads totalize on `camelCase` (`child` / `childModel`, `actor`, `LogEntryWire`, `session.loops`), with linked ACP bodies and `plurnk:///status.json` + `plurnk:///recent.json` projections (`#1533`, `#1548`, `#1559`).
- **Zero-Password Loopback & External OIDC (`@plurnk/plurnk-auth@2.0.0`):** Loopback `:1066` defaults to passwordless access with same-origin CSRF and DNS-rebinding guards; retired the in-daemon password/OAuth server in favor of optional `jose`-backed external OIDC / OAuth 2.1 resource-server verification (`PLURNK_AUTH_*`) (`#1547`).
- **Inference Lanesmanship & Execution Streams:** Scheduler-owned inference lane leases (`PLURNK_PROVIDERS_LANE_BURST_MS`, `PLURNK_PROVIDERS_LANE_HANDOFF_MS`) with KV-aware session handoff and 429 pacing (`#1549`); execution outputs unified onto `exec:///<runtime>/<id>` (`#1533`).
- **Unified Collection Browsing, Personas & Schedules:** Shared search/filter/pagination across `members`, `skills`, `personas`, `mcp`, `env`, `schedule`, and `models` across CLI, Term, and Web (`#1560`); extracted `@plurnk/plurnk-personas@1.0.0` over shared `@plurnk/plurnk-agent-skills` resource trees (`#1559`); structured manual/once/cron schedule rules with per-step receipts (`#1558`).
- **Web & Term Parity (`@plurnk/plurnk@9.0.0`, `@plurnk/plurnk-web@4.0.0`):** Pure ACP v2 web workbench on `on_the_money@0.16.0` (APG comboboxes, Settings dialogs, interactive Schedule & Macro panel, inline Members preview) and decomposed Term viewport/presenter.
- **Leanness:** Fresh-session packet token floor measured at **~2,950 tok** (`system ~35 tok`, `user ~2,915 tok`).

### Operator Migration (from `v8.0.0`)

- **Upgrade client, web module, and daemon together (`{§bundled-set}`):** Upgrade `@plurnk/plurnk` (`9.0.0`), `@plurnk/plurnk-service` (`9.0.0`), and `@plurnk/plurnk-web` (`4.0.0`) together.
- **SQLite (`026`–`030`, `{§db-migrations}`):** Existing `v8.0.0` (schema v25) databases upgrade **in place** to schema v30 (`026_exec_streams.sql`, `027_session_proposal_policy.sql`, `028_schedule_rules.sql`, `029_child_model_column.sql`, `030_personas_module_owner.sql`). Pre-`v8.0.0` databases (< v25) are refused with instructions to start a fresh database path.
- **Auth & Credentials:** `PLURNK_PASS` and in-daemon password/secret files are retired. Loopback `:1066` requires no password; for remote/protected deployments configure `PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, and `PLURNK_AUTH_AUDIENCE` (and `PLURNK_ACP_URL` for `plurnk-web`).
- **Configuration Keys:** Duration knobs carry explicit `_MS` / `_SEC` suffixes (including `PLURNK_CLIENT_TIMEOUT_MS` and `PLURNK_META_ACCEPTANCE_TIMEOUT_MS`), boolean knobs standardize on `0 | 1`, approval policy unifies on `review | accept | reject`, and child-model config uses `child` / `childModel`.
- **CLI / Web:** `plurnk onboard` is retired in favor of zero-config startup and interactive `/model` / Settings; inline `/script` is retired in favor of `: <statements>` in Term; default session naming is `session1` / `workspace1`.

### Major Changes

- 0ec73cf: Exclude unanswered Open Messages from `## Log Curation.largest` and name
  retired `message://` coordinates in `log_curated`; return `204` with a 1-turn
  observation when `kill` targets an already-terminated `exec:///` stream; and
  retire `kill` `note` distillation, coercing model-tier `note` to `aside`
  (#1535).
- fedefcf: Default the `:1066` loopback listener to zero-password access with browser
  same-origin CSRF and loopback DNS-rebinding defenses (`admitBrowserOrigin`),
  retire the in-daemon OAuth 2.1 server, password hashing, and host
  `secret`/`credentials` files, and repurpose `@plurnk/plurnk-auth` into an
  optional `jose`-backed external OIDC / OAuth 2.1 resource server
  (`PLURNK_AUTH_ISSUER`, `PLURNK_AUTH_CLIENT_ID`, `PLURNK_AUTH_AUDIENCE`,
  `PLURNK_AUTH_CALLBACK`, `PLURNK_AUTH_SCOPES`, `PLURNK_AUTH_USERS`) serving
  RFC 9728 `/.well-known/oauth-protected-resource` (#1547).
- 380eec0: Retire `.env`-mutating `service.env.*` and `models.local` actions, scope
  `ProposalPolicy` (`mode`) to the session and single-loop `?` prompt override
  (`027_session_proposal_policy.sql`), enforce `ModelCatalogQuery` `limit <= 100`,
  and share interactive slash-command completion across clients (#1545).
- 48c9599: Freeze v9.0 wire, `.env`, and SQLite contracts: unify approval policies onto
  `review | accept | reject` and add `_MS`/`_SEC` suffixes to duration knobs;
  move execution stream outputs onto `exec:///<runtime>/<id>`; serve computed
  `plurnk:///status.json` and `plurnk:///recent.json`, camelCase notification
  fields, `loop/started` and `loop/parked`, `session.rollback`, and `op.exec`;
  and squash SQLite migrations `001..025` into `025_baseline.sql` with in-place
  `026_exec_streams.sql` upgrade from `8.0.0` (#1533, #1538).
- d5c9190: Normalize all wire and ApplicationPort projections to camelCase (`LogEntryWire`,
  `ApplicationStream`, `ApplicationSessionProjection`, `listWorkspaces`, and
  `session.loops` `{ opening, continued, lifecycle, source }`), drop redundant
  dual wire keys on `session/list`, `workspace.create`, and `workspace.attach`,
  and rename the child-model config option, port methods, notification field, and
  SQLite v29 schema column to `child` / `childModel` / `child_model_route_id`
  (#1559).

### Minor Changes

- b7af995: Unify collection browsing, search, and pagination across Functionality families
  (`{§client-collection-browsing}`, `#1560`):
  
  - `@plurnk/plurnk-contracts`: Add `FunctionalityListQuery` (`query`, `state`,
    `origin`, `offset`, `limit`), bounded `offset`/`total`/`nextOffset` on
    `FunctionalityListResult`, `cursor`/`limit` on `FunctionalityDiscoverQuery`,
    `total`/`nextCursor` on `FunctionalityDiscoverResult`, structured `detail` on
    `FunctionalityCandidate`, and shared list/discover command parsing,
    pagination footers, and interactive completion flags.
  - `@plurnk/plurnk-modules`: Add `FunctionalityDiscovery.required` and allow
    `FunctionalityAdapter.discover` to return a `FunctionalityDiscoverPage`.
  - `@plurnk/plurnk-service`: Filter and paginate `list` across workspace and
    session families, paginate local discovery arrays via `offset:<N>` cursors,
    and emit structured preview `detail` from `members.discover`.
  - `@plurnk/plurnk-mcp`: Support empty-query MCP Registry browsing
    (`emptyListsAll: true`) and upstream `nextCursor` pagination.
  - `@plurnk/plurnk-skills`: Add optional `query` filtering alongside required
    `source` discovery.
  - `@plurnk/plurnk-acp`: Type filtered/paginated `list` and `discover` actions
    and update `@agentclientprotocol/sdk` to `^2.12.0`.
- 26a53d2: Scheduler-owned inference lanesmanship, fresh pre-packet admission, timeout
  exclusion while queued, and KV-aware session burst/handoff scheduling (`#1549`):
  
  - `@plurnk/plurnk-providers`: Promoted `InferenceAdmission` to a lane scheduler
    returning `InferenceLaneLease` (`release()`, `handoff()`, `suspend()`),
    exposed `Provider.acquireLane` and `Provider.laneGate`, added alias-scopable
    `PLURNK_PROVIDERS_LANE_BURST_MS` (default `300000` ms; `-1` run-to-completion,
    `0` strict FIFO) and `PLURNK_PROVIDERS_LANE_HANDOFF_MS` (default `15000` ms),
    excluded lane-queue wait from `PLURNK_PROVIDERS_OPERATION_TIMEOUT_MS`,
    coordinated local `/v1/chat/completions/input_tokens` and `/tokenize`
    preflights with endpoint admission, and added per-model `429` cooldown pacing.
  - `@plurnk/plurnk-service`: Acquired endpoint inference lanes in `LoopDriver`
    before `LoopLifecycle` active execution timing, `WorkspaceGate`, workspace
    derivation, and packet assembly so queued subagents assemble fresh packets,
    never burn `PLURNK_SERVICE_LOOP_TIMEOUT_MS` while queued, and yield inter-turn
    handoff reservations immediately on terminal outcomes, `202` parks, HITL
    proposals/interactions, `BARE`, exec holds, or recovery backoff.
  - `@plurnk/plurnk-contracts` & `@plurnk/plurnk-acp`: Routed `engine:turn`
    `turn_queued` notices onto `runtime/telemetry` and ACP `_plurnk_telemetry`
    with live queue position, depth, active count, and lane limit.
- c944ab3: Place required `aside` ahead of `arguments` in the universal `mcp` wire tool (`#1561`):
  
  - `@plurnk/plurnk-contracts`: Reorder `MCP_WIRE_TOOL.parameters.properties` to
    `server`, `tool`, `aside`, `arguments`, require `aside` in
    `MCP_WIRE_TOOL.parameters.required`, and tighten `aside.description` to
    `"Terse intent note."`.
  - `@plurnk/plurnk-parser`: Always emit `{ server, tool, aside, arguments }` from
    `toMcpCall` (constructing `aside: ""` when absent), preserve model-tier RENO
    toleration for omitted or empty `aside`, and recover DSML/XML invoke-boundary
    leaks inside `outer.aside`.
  - `@plurnk/plurnk-service`: Replay structured `OperationHistory` assistant
    `toolCalls` in `{ server, tool, aside, arguments }` schema order, emitting
    `aside: ""` when none was provided.
  - `@plurnk/plurnk-meta`: Align `DIVERGENCES.md` with the updated `mcp` wire
    contract.
- 13a6974: Unify exterior actor attribution across `SEND`, `/acp`, and `/mcp`, erase
  `plurnk-acp`'s per-subject `isNamedPrincipalPeer` wire filtering so every
  admitted ACP peer receives the full unfiltered ACP v2 stream and `openMessages`
  visibility, and rename `_meta.plurnk.voice` / `voices` to `actor` / `actors`
  (#1548).
- 994085a: Erase retired `rule: null` and raw string `run` schedule forms from
  `@plurnk/plurnk-contracts`, share canonical `ScheduledToolCall`,
  `ScheduledStepReceipt`, `ScheduleStatus`, `tokenizeSlashArgs`,
  `formatScheduleInspect`, `formatScheduleStepReceipts`, and `SCHEDULE_ADD_FLAGS`
  across contracts, schedule, and ACP, and align `/schedule` ACP slash dispatch
  with quote-preserving tokenization, `show`/`inspect`, and per-step receipts
  (#1558).
- 13b5960: Harden OAuth `requested_subject`, bounded RFC 7591 registration, and session
  logout; fix `/mcp` resource errors, binary blobs, `ProposalPolicy` checks,
  `2025-06-18` client interop, and CORS; fix `/acp` reverse-proxy origins,
  `/entry` binary streaming, and `/notifications` `resync` cursors; and thread
  `ExecStatement.env` structurally (#1532).

### Patch Changes

- d006146: Align exterior actor admission and slash-command boundaries (`#1553`, `#1555`,
  `#1557`), expose `log.read` loop-window parameters, mark `/script`
  terminal-only, enforce `PLURNK_PROVIDERS_RAWBODY` as `0 | 1`, rename
  `PLURNK_META_ACCEPTANCE_TIMEOUT_MS`, and erase post-`#1550` `.items`/`.enabled`
  compatibility shims (`#1559`).
- 95c20d4: Move `MCP_WIRE_TOOL` to `@plurnk/plurnk-contracts`; clean up provider error
  classes, Google/Bedrock fetch and non-image media projection, and `<think>`
  preservation; bound concluded stream maps and split `Module.test.ts` in
  `plurnk-acp`; cache compiled `/mcp` tool schemas; unify `ProposalLifecycle`
  diffs on `diff`; remove 0-byte `POLICY.md` and dead table stripping; rebalance
  `SPEC.md` contracts and `plurnk-spec-check`; and split offline `deps:check`
  from `deps:drift` (#1534).
- d136818: Recover deterministic model-tier wire argument, URI, matcher, and Python slice
  near-misses while refusing ambiguous mixed positive-negative ranges (#1530).
- Updated dependencies [b7af995]
- Updated dependencies [0ec73cf]
- Updated dependencies [26a53d2]
- Updated dependencies [c944ab3]
- Updated dependencies [fedefcf]
- Updated dependencies [380eec0]
- Updated dependencies [52256f9]
- Updated dependencies
- Updated dependencies [84800f9]
- Updated dependencies [13a6974]
- Updated dependencies [994085a]
- Updated dependencies [48c9599]
- Updated dependencies [13b5960]
- Updated dependencies [d006146]
- Updated dependencies [d5c9190]
- Updated dependencies [95c20d4]
- Updated dependencies [d136818]
  - @plurnk/plurnk-contracts@10.0.0
  - @plurnk/plurnk-modules@5.0.0
  - @plurnk/plurnk-mcp@5.0.0
  - @plurnk/plurnk-skills@3.1.0
  - @plurnk/plurnk-acp@4.0.0
  - @plurnk/plurnk-meta@4.0.0
  - @plurnk/plurnk-parser@6.0.0
  - @plurnk/plurnk-providers@7.0.0
  - @plurnk/plurnk-auth@2.0.0
  - @plurnk/plurnk-mimetypes@3.0.11
  - @plurnk/plurnk-agent-skills@2.1.0
  - @plurnk/plurnk-models@4.0.7
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.9
  - @plurnk/plurnk-schedule@4.0.1
  - @plurnk/plurnk-execs@5.0.0
  - @plurnk/plurnk-schemes@3.5.1
  - @plurnk/plurnk-digest@4.0.2
  - @plurnk/plurnk-personas@1.0.0

## 8.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-service/issues).

### Operator Migration Guide (7.0.0 to 8.0.0)

- **Upgrade client, web module, and daemon together (`{§bundled-set}`):** Upgrade `@plurnk/plurnk` (`8.0.0`), `@plurnk/plurnk-service` (`8.0.0`), and `@plurnk/plurnk-web` (`3.0.0`) together.
- **In-place SQLite schema upgrade (`023`–`025`, `{§db-migrations}`):** Chapters `023_erase_capabilities.sql`, `024_session_persona.sql`, and `025_retire_stateless_log_projections.sql` run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`), stripping retired `$.capabilities` from `workspaces.settings`, adding nullable `sessions.persona`, and retiring `200` `log:///` `kill` curations, `204`/`304` mutation no-ops, and stateless `>= 400` refusals from `active_log_entries` (`user_version = 25`).
- **Retired Agent Plugins & `CapabilityPolicy` (`#1517`, `#1522`):** `@plurnk/plurnk-agent-plugins` and `CapabilityPolicy` are retired in favor of standard MCP servers, Agent Skills (`SKILL.md`), cascaded `env://` configuration, and session-owner approval gates; `PLURNK_PLUGINS_*` configuration keys are no longer read, and `PLURNK_SCHEMES_HTTP_USER_AGENT` / `PLURNK_SCHEMES_WS_USER_AGENT` configure outbound HTTP/WebSocket scheme headers.
- **Scoped `/notifications` & subsystem coordinates (`#1518`–`#1523`):** Discrete daemon notifications mount at `/notifications[/<workspace>[/<session>]]` with `Last-Event-ID` replay; fresh-session packet token floor: `~2,675` tokens (`~35` system + `~2,640` packet).

### Major Changes

- Erase retired `AgentPlugin` and `CapabilityPolicy` surfaces across contracts,
  meta, daemon, ACP, MCP, and skills (`#1517`, `#1522`); mount scoped
  `/notifications[/<workspace>[/<session>]]` discrete event streams with
  `Last-Event-ID` replay and outbound ACP/MCP push notifications (`#1518`,
  `#1523`); introduce scoped `env://` coordinates, cascaded environment resolution,
  and the `PLURNK_ENV` execution sink (`#1519`); expand `schedule` with scripted
  actions, one-shot/`null` rules, catch-up policies, and `open`/`done`/`fail`
  settlement without workspace residency contention (`#1520`); and add durable
  session `persona` state, `work`/`fork` persona/model/effort options, and scoped
  `/learn` coordinates (`#1521`).

### Patch Changes

- Retire `200` `log:///` `kill` curations, `204`/`304` mutation no-ops, and
  stateless `>= 400` refusals from `active_log_entries` after their one-turn
  `## Notices` projection (`#1525`); treat `413` context-fit budget receipts as
  recoverable soft failures on `StrikeRail` (`404, 409, 413, 416, 425, 501`),
  narrow already-scoped `413` `read`/`find` recovery hints to `kill first.`, and
  widen model-tier near-miss recovery for fallback `id`/`session`/`stream` targets,
  literal `old`/`new` replacements, `done`/`fail` `note` bodies, `#<channel>`
  `range` values, and XML/tag invoke-boundary leaks (`#1527`); omit client-chosen
  `id_slot` pins and normalize root-path `llama-server` URLs (`#1524`); and update
  `@agentclientprotocol/sdk` (`2.8.0`), `rrule-temporal`, `music-metadata`
  (`12.7.0`), and the bundled `@opencode-ai/models` (`0.0.140`) catalog (`#1516`,
  `#1526`, `#1528`).
- Updated dependencies
- Updated dependencies
  - @plurnk/plurnk-contracts@9.0.0
  - @plurnk/plurnk-parser@5.1.0
  - @plurnk/plurnk-providers@6.3.1
  - @plurnk/plurnk-acp@3.0.0
  - @plurnk/plurnk-schedule@4.0.0
  - @plurnk/plurnk-models@4.0.6
  - @plurnk/plurnk-meta@3.0.0
  - @plurnk/plurnk-mcp@4.0.0
  - @plurnk/plurnk-modules@4.3.0
  - @plurnk/plurnk-schemes@3.5.0
  - @plurnk/plurnk-skills@3.0.10
  - @plurnk/plurnk-agent-skills@2.0.7
  - @plurnk/plurnk-auth@1.1.2
  - @plurnk/plurnk-digest@4.0.1
  - @plurnk/plurnk-execs@4.3.1
  - @plurnk/plurnk-mimetypes@3.0.10

## 7.0.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-service/issues).

### Operator Migration Guide (6.x to 7.0.0)

- **Upgrade client and daemon together (`{§bundled-set}`):** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` together to `7.0.0`. No operator `.env` configuration keys were renamed or removed.
- **In-place SQLite schema upgrade (`020`–`022`, `{§db-migrations}`):** Chapters `020_transient_notices.sql`, `021_curation_floor.sql`, and `022_dispatched_tool_replay.sql` run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`), advancing the schema to version `22` without moving or recreating existing databases.
- **Universal `mcp` wire contract & transient `## Notices` (`{§emission-admission}`, `{§packet}`):** Model inference requests now advertise the universal structured `mcp` tool (`{ server, tool, arguments, aside? }`), replay surviving assistant `mcp` calls paired with `tool` receipts across the session, and route stateless `>= 400` refusals, `204`/`304` mutation no-ops, and budget/note advisories through one-turn `## Notices` (replacing the retired `## Errors` packet section). Fresh-session packet token floor: `~2,592` tokens (`~35` system + `~2,557` packet).

### Major Changes

- d0e6618: Adopt the universal structured `mcp` wire tool
  (`{ server, tool, arguments, aside? }`) across all model emissions, lower
  assistant prose into leading `note` operations, coerce unambiguous model-tier
  parameter, query, and nested-call near-misses with canonical `ops://` replay and
  working-form `mcp` recovery hints, preserve provider `thoughtSignature` and
  thinking blocks across replayed turns, coalesce trailing user parts into Google
  Gemini `functionResponse` turns, attach enclosing `find` locators and open-stream
  causal `aside`/`openedAt` projections, tolerate explicit enumerated multi-target
  message replies without silent erasure, and consolidate `skill://plurnk/`
  orientation chapters (`#1479`–`#1515`).

### Minor Changes

- 2be0585: Scope `## Log Curation` (`tokens`, `budget`, `percent`) and client
  `curationWeight` / `curationBudget` gauges to curatable log room by
  subtracting the non-curatable packet floor (`#1476`), route stateless `>= 400`
  refusals, `204`/`304` mutation no-ops, and `budget_exceeded` /
  `continued_without_note` advisories through transient one-turn `## Notices`
  (`loop_notices` and `notice_log_cursor`), surface provider
  generation/response-contract strikes and `max-commands-exceeded` rail rows
  cleanly to ACP clients (`#1478`), and update the bundled model catalog
  (`#1477`).

### Patch Changes

- Updated dependencies [2be0585]
- Updated dependencies [d0e6618]
  - @plurnk/plurnk-contracts@8.0.0
  - @plurnk/plurnk-digest@4.0.0
  - @plurnk/plurnk-acp@2.0.0
  - @plurnk/plurnk-parser@5.0.0
  - @plurnk/plurnk-models@4.0.5
  - @plurnk/plurnk-execs@4.3.0
  - @plurnk/plurnk-mcp@3.5.0
  - @plurnk/plurnk-meta@2.3.0
  - @plurnk/plurnk-providers@6.3.0
  - @plurnk/plurnk-schemes@3.4.0
  - @plurnk/plurnk-skills@3.0.9
  - @plurnk/plurnk-schedule@3.0.10
  - @plurnk/plurnk-modules@4.2.1
  - @plurnk/plurnk-mimetypes@3.0.9
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.8
  - @plurnk/plurnk-agent-skills@2.0.6
  - @plurnk/plurnk-auth@1.1.1

## 6.1.0

> Bare `#N` issue citations reference our development forge rather than GitHub issues; open bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-service/issues).

### Minor Changes

- 36830a8: Adopt `@agentclientprotocol/sdk` `2.7.0` `replay_complete` session replay
  boundaries, inline `skill` prompt content blocks and `available_commands_update`
  skill entries, and `session/fork` option metadata.
- 9cc7191: Settle ended loop mailboxes atomically in SQLite with nullable `response_id`
  `'DOWN'` `499` completions across all sender schemes, re-queue unreceived
  follow-ups onto recovery loops, enforce open-loop and terminal-completion
  baseline guards, and expose `ApplicationPort.readOpenMessages` as the single
  open-message authority (#1467).

### Patch Changes

- 9213046: Isolate per-knob summaries in `EnvCatalog.candidates` from blank-line-separated
  file/section prose and strip internal `{§tag}` citations (#1470).
- 36830a8: Fold unique reference cues into `mcp:///plurnk/skills.json` and
  `skill://plurnk/pattern.md`, retire `skill://plurnk/recipes.md`, trim inline
  `pattern.md` summary examples and `SKILL.md` duplicate subtree prose, omit the
  initial project-root `find` aside, clarify turn-end `plurnk.wait` batching in
  `skill://plurnk/delegation.md`, and anchor `ONLY` batch submission, Open Work
  settlement (`plurnk.wait`) and delivery (`plurnk.done`), and `note` conclusions
  on `plurnk.md` (#1473).
- afcd1f6: Migrate remaining TUI nomenclature and test-tier path exemptions to Term
  (`test/term/`) across documentation, spec validation, and conformance harnesses
  (#1460).
- 2bb831e: Preserve ECMAScript `\|` literal-pipe semantics in regex matchers, coerce
  single-line `/` code literals on `plurnk.edit` under RENO, reject unanchored
  empty-matching regex patterns on `plurnk.edit` with `422 pattern-empty-match`,
  make `Slicer.lineMarkerEditBatch` and `editReceipt` linear-time with `[first,
  last]` boundary compaction across synchronous and proposed edits, strip
  internal `attrs` from serialized `rx` payloads, and guard entry/file/log payload
  sizes against SQLite's 100 MiB content ceiling (#1474).
- 36830a8: Preserve multi-turn user message prompt-cache prefixes across consecutive turns
  and honor explicit provider cache-control modes.
- d731c06: Auto-bound `InferenceAdmission` from probed `llama-server` `total_slots`
  (`effectiveMaxConcurrency`) and resize live endpoint semaphores in place across
  `.env` reloads (#1468).
- 594047d: Drop `"unfenced"` from the session card and emission directives, pair inline
  heredocs before matching outer Markdown fences, unwrap fenced JSON/XML/Pythonic
  and language-tagged Code Mode tool calls under RENO while preserving prose
  fences, recover unprefixed core/runtime verbs and `bash`/`shell`/`python`/`py`
  aliases, and promote `description`/`explanation`/`comment` options to `aside` in
  model-turn parsing (#1472).
- 40df32f: Settle each admitted execution statement across its own
  `PLURNK_SERVICE_OPTIMISTIC_WAIT_MS` window in authored batch order, reconcile
  workspace file membership and snapshots before subsequent resource operations in
  the same turn, acknowledge inline-settled spawns without prematurely waking
  `plurnk.wait`, and enter `SessionProcess` completion coalescing when a
  pre-park sibling completion coincides with remaining live obligations (#1473).
- 0716801: Replace monolithic `DrainSupervisor` session maps with per-workspace
  `WorkspaceAdmission` serializers and self-reaping per-session `SessionProcess`
  state-machine actors owning rotated cancellation epochs, session-local poll
  timers, non-sliding completion wake coalescing, and session-scoped stream
  announcement barriers (#1469).
- c02ad03: Give every Turn-0 orientation call a consistent verb-led aside (`survey`,
  `study`, `plan`) and omit empty `session://<session>/*` surveys (#1471).
- 69b685e: Polish Turn-0 packet orientation, render MCP server tool rosters as `Tools: ...`
  without synthetic bracketed tool names or 256-character truncation, deduplicate
  `skill://plurnk/!(SKILL).md` in initial discovery, preserve optional `?` markers
  on `anyOf`/`oneOf`-only parameters in tool signature asides, and document
  `<@hash>` anchor provenance on `plurnk.edit` (#1473).
- Updated dependencies [36830a8]
- Updated dependencies [6fa0d9a]
- Updated dependencies [dadd944]
- Updated dependencies [315c977]
- Updated dependencies [9213046]
- Updated dependencies [9cc7191]
- Updated dependencies [36830a8]
- Updated dependencies [0a1a1cd]
- Updated dependencies [2bb831e]
- Updated dependencies [36830a8]
- Updated dependencies [d731c06]
- Updated dependencies [594047d]
- Updated dependencies [69b685e]
  - @plurnk/plurnk-acp@1.6.0
  - @plurnk/plurnk-models@4.0.4
  - @plurnk/plurnk-schedule@3.0.9
  - @plurnk/plurnk-execs@4.2.1
  - @plurnk/plurnk-contracts@7.5.0
  - @plurnk/plurnk-meta@2.2.2
  - @plurnk/plurnk-parser@4.6.0
  - @plurnk/plurnk-schemes@3.3.5
  - @plurnk/plurnk-providers@6.2.0

## 6.0.0

> Bare `#N` issue citations reference our private development forge rather than public GitHub issues — our apologies for the opaque provenance; open public bug reports and questions on [GitHub issues](https://github.com/plurnk/plurnk-service/issues).

### Major Changes

- Canonicalize `await`-free Heredoc Code Mode (`<service>.<tool>({ ... })` with `<<<EOF`) and Reflective Emission Normalization (RENO, including 3-segment `plurnk.<server>.<tool>` MCP calls) across parser, serializer, teaching (`~85`-token `plurnk.md`), and contracts, unify operation payloads on `{ text }` while retiring the `plurnk.todo` operation and stream `metadata` and `lifetime` fields, scope `[continued_without_note]` to continuing world/tool turns and close `[results_pending]` and zero-message loops with `plurnk.done({})`, retire `hooks.json` daemon hooks in favor of the `GET /notifications` filtered SSE endpoint and `PlurnkDaemonModule.subscribe(context)` lifecycle hook, include `@plurnk/plurnk-web` (`^2.0.0`) by default and move concrete bundled extension leaves and optional modules to npm `optionalDependencies` (`npm install --omit=optional` for a lean microkernel) while retiring `PLURNK_WEB_ENABLED` and scoping extension discovery to `@plurnk/*` packages, add workspace and global `personas` Functionality and the `persona://<name>` scheme, adopt ACP v2 `@agentclientprotocol/sdk` `2.6.0` `session/options` (`initialConfigOptions`), `_plurnk_telemetry`, principal-scoped live streams, OAuth 2.1 `requested_subject` token exchange (`PLURNK_AUTH_CODE_TTL_SEC`), windowed session resume, multi-select `question` options, and paginated `log.list` / `log.read` (`openOnly`, `sender`, `recipient`, `offset`), add SQLite content-addressed payload deduplication and incremental derivation indexes (`017`–`018`), enable Anthropic, OpenRouter Anthropic, and Bedrock Claude conversation-history prompt caching (`PLURNK_PROVIDERS_CACHE_WRITE_POLICY=conversation`), short-circuit blind emission retries (`PLURNK_SERVICE_EMISSION_ATTEMPTS=2`), surface heavy single-item log outliers (`PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS=32768`), honor the OS system CA trust store in `@plurnk/plurnk-meta`, extract EXIF headers in `@plurnk/plurnk-mimetypes-image`, ship `inlineSources: true` sourcemaps and public GitHub `bugs.url` metadata, and lower the packet token floor to `~2,948` (#1412 #1419 #1420 #1421 #1422 #1423 #1424 #1425 #1426 #1427 #1428 #1429 #1430 #1431 #1432 #1433 #1434 #1435 #1436 #1437 #1438 #1439 #1440 #1441 #1442 #1443 #1444 #1445 #1446 #1447 #1448 #1449 #1450 #1451 #1452 #1453 #1454 #1455 #1456 #1457 #1458 #1459 #1462 #1463 #1464).

  ### Operator Migration Guide (5.x to 6.0.0)

  - **Upgrade client and daemon together (`{§bundled-set}`):** Upgrade `@plurnk/plurnk` and `@plurnk/plurnk-service` to `6.0.0`. `@plurnk/plurnk-web` (`^2.0.0`) is now included by default via npm `optionalDependencies` alongside `@plurnk/plurnk-otel`, `@plurnk/plurnk-schemes-http`, `@plurnk/plurnk-execs-common`, format/media mimetypes, and Tree-sitter WASM grammars; pass `npm install --omit=optional` for a lean microkernel installation.
  - **SQLite Schema Migrations (`015`–`018`, `{§db-migrations}`):** Chapters `015_session_message_keys.sql` (`session_messages` composite foreign keys and cascade deletes), `016_drop_unused_columns.sql` (retiring unused `streams.metadata`, `streams.lifetime`, `sessions.CompactionSummary`, `sessions.CompactionThroughLoop`, and `turns.parse_advisory` columns), `017_pending_derivation_indexes.sql` (partial indexes for incremental `SearchIndex.maintain`), and `018_content_dedup_payloads.sql` (interning `turn_sources` and `log_entries` payloads into `contents`) run automatically in place on any database at or above the `5.0.0` support floor (`user_version >= 11`).
  - **Retired Daemon Hooks & Configuration Knobs (`{§configuration-panel}`):** `hooks.json` daemon hooks are retired in favor of `GET /notifications` filtered SSE subscriptions. `PLURNK_WEB_ENABLED`, `PLURNK_SERVICE_PROMPT_PREVIEW`, `PLURNK_SERVICE_LOG_BUDGET_SUMMARY`, `PLURNK_SERVICE_REASONING_ROWS`, `PLURNK_SERVICE_REASONING_TRAILING_LINES`, `PLURNK_SERVICE_COLLECT_PACKET_ITEMS`, `PLURNK_SERVICE_COLLECT_DERIVATIONS`, `PLURNK_SERVICE_COLLECT_CONTENTS`, `PLURNK_SERVICE_RECAP`, `PLURNK_SERVICE_RECAP_LINE_<alias>`, `PLURNK_SERVICE_PACKET_INJECT`, `PLURNK_SERVICE_TRUSTED_PLUGIN_PACKAGES`, and `PLURNK_PROVIDERS_PROVIDER_CLOUDFLARE_WORKERS_AI_REASONING_EFFORTS` are retired; remove them from `.env` files if present.
  - **Changed Defaults & New Knobs (`{§configuration-panel}`):** `PLURNK_SERVICE_EMISSION_ATTEMPTS` now defaults to `2` (short-circuiting retries on `finishReason === "length"` and deterministic `temperature === 0 || seed !== undefined`), `PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS=32768` surfaces single-item log outliers on large-window models, and `PLURNK_PROVIDERS_CACHE_WRITE_POLICY=conversation` caches durable conversation prefixes on Anthropic, OpenRouter Anthropic, and Bedrock Claude.
  - **Model-Facing Heredoc Syntax & Retired `plurnk.todo` (`{§code-grammar}`):** Canonical Code Mode emits `await`-free `<service>.<tool>({ ... })` calls with `<<<EOF` heredoc delimiters for multiline values, `note`, `send`, `work`, `fork`, `done`, `fail`, and `kill` carry their body in `text`, and the `plurnk.todo` operation is retired in favor of durable `plurnk.note` entries.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.4.0
  - @plurnk/plurnk-modules@4.2.0
  - @plurnk/plurnk-parser@4.5.0
  - @plurnk/plurnk-acp@1.5.0
  - @plurnk/plurnk-auth@1.1.0
  - @plurnk/plurnk-mcp@3.4.0
  - @plurnk/plurnk-mimetypes-image@2.1.0
  - @plurnk/plurnk-execs@4.2.0
  - @plurnk/plurnk-digest@3.2.7
  - @plurnk/plurnk-providers@6.1.1
  - @plurnk/plurnk-meta@2.2.1
  - @plurnk/plurnk-models@4.0.3
  - @plurnk/plurnk-mimetypes@3.0.8
  - @plurnk/plurnk-mimetypes-application-xml@2.0.5
  - @plurnk/plurnk-mimetypes-text-html@2.0.7
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.7
  - @plurnk/plurnk-schemes@3.3.4
  - @plurnk/plurnk-schemes-http@2.0.8
  - @plurnk/plurnk-execs-common@3.0.4
  - @plurnk/plurnk-otel@1.0.3
  - @plurnk/plurnk-schedule@3.0.8
  - @plurnk/plurnk-skills@3.0.8

## 5.3.0

### Minor Changes

- Replace the fenced heading grammar with exclusive unwrapped Code Mode
  (`await plurnk.<op>(args);` and `await <server>.<tool>(args);`), unify the 15
  core VM operations, REPL executors (`sh`, `js`, `python3`), 6 Functionality
  families (`env`, `mcp`, `members`, `personas`, `schedule`, `skills`), and
  `question` under the `plurnk` MCP runtime (`mcp:///plurnk.md`,
  `mcp:///plurnk/*.json`), lowercase operation tokens across contracts, parser,
  engine, SQLite (`014_lowercase_ops.sql`), ACPv2, and digest, consolidate Plurnk
  Harness reference chapters under `skill://plurnk/*.md` and `mcp:///*.md` Turn-0
  orientation with a single closing `todo` (`~3,097` wire token floor), and
  delegate OpenAI-compatible `compat` and stream normalization to
  `@mariozechner/pi-ai` with an in-flight runaway stream output allowance guard
  (#1403 #1404 #1405 #1406 #1407 #1408 #1409 #1410 #1411 #1413 #1414 #1415 #1416 #1417 #1418).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.3.0
  - @plurnk/plurnk-parser@4.4.0
  - @plurnk/plurnk-acp@1.4.0
  - @plurnk/plurnk-execs@4.1.0
  - @plurnk/plurnk-meta@2.2.0
  - @plurnk/plurnk-providers@6.1.0
  - @plurnk/plurnk-digest@3.2.6
  - @plurnk/plurnk-execs-common@3.0.3
  - @plurnk/plurnk-mcp@3.3.5
  - @plurnk/plurnk-mimetypes-application-pdf@2.0.4
  - @plurnk/plurnk-mimetypes-audio@2.0.7
  - @plurnk/plurnk-mimetypes-text-ini@2.0.4
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.6
  - @plurnk/plurnk-models@4.0.2
  - @plurnk/plurnk-otel@1.0.2
  - @plurnk/plurnk-schedule@3.0.7
  - @plurnk/plurnk-schemes@3.3.3
  - @plurnk/plurnk-schemes-http@2.0.7
  - @plurnk/plurnk-skills@3.0.7

## 5.2.2

### Patch Changes

- 8798220: Handle `/mcp oauth <alias> [callback-url]` in `parseFamilyCommand` and
  `executeSlashCommand` via `workspace.mcp.oauth.begin` and
  `workspace.mcp.oauth.complete` (#1402).
- Updated dependencies [8798220]
  - @plurnk/plurnk-contracts@7.2.1
  - @plurnk/plurnk-acp@1.3.1

## 5.2.1

### Patch Changes

- 4a15d45: Default `PLURNK_SERVICE_EXEC_CONCURRENCY` to `availableParallelism()`, default
  `PLURNK_SERVICE_SQLITE_SYNCHRONOUS` to WAL `NORMAL`, omit workspace residency
  requirement for session-scoped Functionality verbs (`session.env.*`), bound
  boot-time executor probing to `availableParallelism()`, skip redundant
  `GitMembership` overlay walks when no workspace members are enabled, parallelize
  `PluginSources` `lstat` discovery, and coalesce concurrent `WorkspacePlugins.read`
  calls (#1401).

## 5.2.0

### Minor Changes

- 4c9309c: Introduce `DONE`, `FAIL`, and `TODO` operations, retire `SEND [200]` /
  `SEND [499]` and reasoning scraping, deliver `AGENTS(.local).md` in the
  `system-policy` packet section, project sandbox tarballs, teach native `EDIT`
  skill authoring, unify `PluginSources` module candidates, record the OAuth
  credential-authority DGR, delegate provider sampling and tool-call suppression
  directly to `@mariozechner/pi-ai`, and align ACP v2 session projection, wildcard
  Host origins, loop epoch timestamps, cancelled inbox replay, `workspace.archive`,
  `workspace.list` `includeArchived`, `session/archive`, `session/unarchive`,
  `session/delete`, `session/status`, `session/set_title`, `tool_call/cancel`,
  `terminal/cancel`, `auth/status`, `auth/status_update`, `auth/logout`,
  `PlanFile`, `SubagentUpdate`, entry URLs on live reasoning and inbox items,
  active alias effort projection on fresh sessions, structured reasoning and
  operation metadata, scoped `session/list` overview projection with live
  `_plurnk/overview` notifications, immediate SSE open flush,
  `workspace/renamed` updates, and Git submodule repository boundaries in
  `GitMembership`
  (#1305 #1380 #1384 #1385 #1386 #1387 #1388 #1389 #1390 #1391 #1392 #1393 #1394 #1395 #1396 #1398 #1399 #1400).

### Patch Changes

- Updated dependencies [4c9309c]
  - @plurnk/plurnk-contracts@7.2.0
  - @plurnk/plurnk-parser@4.3.0
  - @plurnk/plurnk-acp@1.3.0
  - @plurnk/plurnk-hooks@2.0.6
  - @plurnk/plurnk-mcp@3.3.4
  - @plurnk/plurnk-meta@2.1.6
  - @plurnk/plurnk-mimetypes-audio@2.0.6
  - @plurnk/plurnk-mimetypes-text-html@2.0.6
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.5
  - @plurnk/plurnk-models@4.0.1
  - @plurnk/plurnk-providers@6.0.3
  - @plurnk/plurnk-schemes@3.3.2
  - @plurnk/plurnk-skills@3.0.6

## 5.1.0

### Minor Changes

- - Add the `personas` Functionality family (`persona://<name>/PERSONA.md`, `plurnk:///personas/personas.md`, `plurnk_personas`, and `workspace.personas.*` ACP actions) with `EDIT` and `KILL` support on `persona://` and `--persona` in `orientation` (`#1371`).
  - Export the closed `LOG_ENTRY_KINDS` union and `isLogEntryKind` guard from `@plurnk/plurnk-contracts`, simplify `logEntry.sql` and `TurnSources.sql` to direct column projections, and omit the redundant `NOTE` packet row object when the note emission is already materialized in the packet (`#1372`, `#1373`, `#1374`, `#1376`, `#1377`).
  - Reconcile ACP stream, `WAIT`, descendant replay, history-ceiling, and passive `session/resume` contracts and specifications (`#1375`, `#1378`, `#1379`).
  - Verify route-dependent provider credentials (`plurnk-service config verify`), scope the packaged systemd unit to `--user`, and erase retired GBNF and grammar-rail support (`#1363`, `#1364`, `#1365`, `#1366`, `#1367`, `#1369`, `#1370`).

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-contracts@7.1.0
  - @plurnk/plurnk-acp@1.2.0
  - @plurnk/plurnk-meta@2.1.5
  - @plurnk/plurnk-providers@6.0.2
  - @plurnk/plurnk-digest@3.2.5

## 5.0.4

### Patch Changes

- Add `plurnk-service config show [--json]` with per-knob source attribution, secret redaction, and live daemon lock status, serve unauthenticated `/health` and `/healthz` readiness probes, mount `skill://plurnk/plurnk.service` and `skill://plurnk/plurnk.nginx.conf` for model self-orientation, and tolerate redundant matching `"name"` properties while isolating invalid entries in standalone `mcp.json` (`#1362`).
- Updated dependencies
  - @plurnk/plurnk-mcp@3.3.3
  - @plurnk/plurnk-meta@2.1.4

## 5.0.3

### Patch Changes

- Unify ACP proposal and execution `toolCallId` on canonical `L/T/S` coordinates (`#1358`), enforce watched protocol dependency ledger and ACP v2 surface checks (`#1359`), and preserve `configId: "model"` with ready catalog selectors and workspace configuration notices on zero-alias installs (`#1360`).
- Updated dependencies
  - @plurnk/plurnk-contracts@7.0.3
  - @plurnk/plurnk-acp@1.1.2

## 5.0.2

### Patch Changes

- Emit ACP `WAIT` and `WORK`/`FORK` completion events, order streamed `output_rx` chunks after `tool_call`, scope `notice/event` to its owning session, project session-wide aggregate spend and parked loop state (`#1356`), replace compound `PLURNK_PROVIDERS_COST` with scalar `PLURNK_PROVIDERS_COST_<CATEGORY>` knobs, wire cost estimation into `compatibleProvider`, restore OpenAI-compatible streaming usage and normalize `llama-server` `timings` and `reasoning_content` chunk counts, and clarify curation phrasing on `plurnk.md` (`#1357`).
- Updated dependencies
  - @plurnk/plurnk-acp@1.1.1
  - @plurnk/plurnk-contracts@7.0.2
  - @plurnk/plurnk-providers@6.0.1

## 5.0.1

### Patch Changes

- Pass `--ignore-scripts` in global install documentation and `service.update` upgrade commands (#1331).
- Updated dependencies
  - @plurnk/plurnk-contracts@7.0.1

## 5.0.0

### Major Changes

- 39a8617: Delegate model catalog discovery and provider streaming directly to
  `@earendil-works/pi-ai` (`#1286`, `#1305`), restrict `service.update` to model
  catalog refresh (`#1285`), allow trusted third-party
  `@plurnk/plurnk-mimetypes-*` packages to override built-in floor handlers
  (`#1306`), keep ACP streams alive with `heartbeatMs` and restore
  disconnect/gate-transfer integration coverage (`#1307`, `#1308`), unify
  `ApplicationPort` and domain modules (`#1287`–`#1304`, `#1312`), enforce
  heading-only `§tag` declarations and dual witnesses in `plurnk-spec-check`
  (`#1283`, `#1309`, `#1311`), and complete ACP v2, MCP v2 Open Work, SEP-2640
  Skills over MCP, and multi-tier customization parity (`#654`, `#1332`–`#1351`).
  
  ### Operator Migration Guide (4.x to 5.0.0)
  
  - **SQLite Schema Baseline ({§db-migrations}):** 34 incremental chapters
    (`user_version = 34` in `v4.3.3`) are folded into an 11-chapter baseline
    (`001`–`011`, `user_version = 11`) with a support-floor guard. Point
    `PLURNK_SERVICE_DB_PATH` at a new file or move the pre-5.0 database and its
    `-wal` and `-shm` sidecars aside once every daemon holding it has stopped.
  - **Session & Workspace Addressing ({§session-scheme}):** `worker://<name>` is
    renamed to `session://<name>`, `workspace:///` holds shared workspace scratch
    entries, and `plurnk:///` and `mcp:///` serve generated daemon, tool, and MCP
    server reference documents. Update references from `worker://` to `session://`
    and `_plurnk/...` to `plurnk:///...` or `mcp:///...`.
  - **Client & External Protocols ({§acp-daemon-client}):** A2A (`plurnk-a2a`) and
    AG-UI (`plurnk-agui`) are retired in favor of ACP v2 (`/acp` via
    `@plurnk/plurnk-acp`) and OAuth 2.1 (`@plurnk/plurnk-auth`). Upgrade
    `@plurnk/plurnk` to `5.0.0`.
  - **Built-in Executors ({§executor-role}) & Family Tools ({§functionality-model-projection}):**
    `@plurnk/plurnk-execs-jq` and `@plurnk/plurnk-execs-sqlite` are retired, the
    `node` runtime tag is renamed to `js` (`js:///`, `PLURNK_EXECS_JS*`), and the
    multiplexed `plurnk` tool is split into per-family runtimes (`plurnk_env`,
    `plurnk_mcp`, `plurnk_skills`, `plurnk_schedule`, `plurnk_members`, and
    `plurnk_question (ask)`) with flat `add`/`replace` payloads and underscore-bearing
    `RUNTIME_TAG` / `SERVER_NAME` support.
  - **Operation Metadata Matchers:** `[pattern]`, `[env]`, `[cwd]`, and `[args]`
    metadata fields on operations are removed (`#1255`, `#1258`, `#1259`,
    `#1260`). Use the header `pattern` slot, `plurnk_env`, and in-body command
    arguments.
  - **Catalog Refresh (`service.update`):** Narrowed to refreshing the Models.dev
    and `@opencode-ai/models` catalog (`#1285`). Upgrade `@plurnk/*` packages via
    your package manager.
  - **Customization & Environment Cascade:** Adds `$XDG_CONFIG_HOME/agents` and
    `~/.agents` global roots, `AGENTS.md` + `AGENTS.local.md` across
    global/root/subtrees, `session://<session>/AGENTS.md` role seeding,
    `persona://` (`--persona` / `/persona` / `PLURNK_PERSONAS*`), and
    `$XDG_CONFIG_HOME/plurnk/.env.local`.

### Patch Changes

- Updated dependencies [39a8617]
  - @plurnk/plurnk-contracts@7.0.0
  - @plurnk/plurnk-providers@6.0.0
  - @plurnk/plurnk-models@4.0.0
  - @plurnk/plurnk-acp@1.1.0
  - @plurnk/plurnk-mcp@3.3.2
  - @plurnk/plurnk-mimetypes@3.0.7
  - @plurnk/plurnk-mimetypes-application-ipynb@2.0.4
  - @plurnk/plurnk-mimetypes-application-json@2.0.3
  - @plurnk/plurnk-mimetypes-application-jsonl@2.0.3
  - @plurnk/plurnk-mimetypes-application-pdf@2.0.3
  - @plurnk/plurnk-mimetypes-application-xml@2.0.4
  - @plurnk/plurnk-mimetypes-audio@2.0.5
  - @plurnk/plurnk-mimetypes-image@2.0.3
  - @plurnk/plurnk-mimetypes-text-csv@2.0.3
  - @plurnk/plurnk-mimetypes-text-diff@2.0.3
  - @plurnk/plurnk-mimetypes-text-dotenv@2.0.3
  - @plurnk/plurnk-mimetypes-text-html@2.0.5
  - @plurnk/plurnk-mimetypes-text-ini@2.0.3
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.4
  - @plurnk/plurnk-mimetypes-text-plain@2.0.3
  - @plurnk/plurnk-schemes@3.3.1
  - @plurnk/plurnk-schemes-http@2.0.6
  - @plurnk/plurnk-execs@4.0.4
  - @plurnk/plurnk-execs-common@3.0.2
  - @plurnk/plurnk-parser@4.2.3
  - @plurnk/plurnk-digest@3.2.4
  - @plurnk/plurnk-meta@2.1.3
  - @plurnk/plurnk-agent-plugins@2.0.1
  - @plurnk/plurnk-agent-skills@2.0.5
  - @plurnk/plurnk-skills@3.0.5
  - @plurnk/plurnk-modules@4.1.1
  - @plurnk/plurnk-hooks@2.0.5
  - @plurnk/plurnk-otel@1.0.1
  - @plurnk/plurnk-schedule@3.0.6
  - @plurnk/plurnk-auth@1.0.1

## 4.3.3

### Patch Changes

- Replace per-`(principal, threadId)` worker ownership with a single workspace-scoped operator owner (`agui://operator`), derive owner interactivity from the live union of attached AG-UI client Runs in the workspace, deliver proposal and `question` interrupts across every attached client Run with idempotent resolution convergence, and refresh the Models.dev snapshot to `@opencode-ai/models@0.0.114` (#1231).
- Updated dependencies
  - @plurnk/plurnk-agui@5.0.2
  - @plurnk/plurnk-models@3.0.3
  - @plurnk/plurnk-providers@5.0.2

## 4.3.2

### Patch Changes

- 4ec7cd3: Project the daemon's resolved `HostPaths` (`HOME` and `XDG_*` roots) into
  `ExecEnv.scoped`, `ExecEnv.withoutOwnSecrets`, `EnvFunctionality`, and
  `ExecScratch` so subprocesses and module-launched processes inherit the
  daemon's isolated home and state root rather than ambient host paths (#1224).
- Unify the AG-UI principal under `PLURNK_AUTH=0` onto `operator` so toggling authentication never splits worker ownership, project proposed tool calls (`gateCall`) live to all worker Runs observing the worker, and refine `plurnk.md` `COPY`/`MOVE` operand teaching and anchor examples (#1229, #0).
- Updated dependencies
  - @plurnk/plurnk-contracts@6.0.1
  - @plurnk/plurnk-agui@5.0.1

## 4.3.1

### Patch Changes

- c30873c: Pull external runtime and protocol dependencies across the platform
  constellation to their latest stable releases, including
  `@modelcontextprotocol/client` and `@modelcontextprotocol/core` `2.4.0`,
  `json-p3` `^3.0.1`, `ai` `7.0.152` and its `@ai-sdk/*` providers,
  `eventsource-parser` `^4.1.2`, `linkedom` `^0.18.14`, `marked` `^18.1.1`,
  `music-metadata` `^12.2.3`, and `zod` `^4.6.7` (#1227).
- 2b882f9: Surface required multi-value `enum` unions, one-level structured object/array
  shapes, and bounded optional property signatures (`name?: type`) in tool
  invocation asides and blank-invocation recovery fences, include the tool's
  working invocation fence in `invalid-tool-arguments` and `tool-reported-error`
  recovery, hold model Functionality mutations at the workspace boundary across
  `authorization-required` sign-in, and conclude loops when a turn pairs a reply
  `SEND` with `WAIT` and no live work remains ({§executor-input-schema-preview},
  {§executor-blank-invocation}, {§problems-mcp}, {§functionality-model-mutation},
  {§oauth-continuation}, {§wait-obligation-matrix}) (#1228).
- b28031f: `@opencode-ai/models` moves to `^0.0.113` ({§model-catalog-build}).
  `effort-unsupported` and `effort-invalid` name the route's supported or valid
  efforts in `recovery`, and `provider-unavailable` includes the provider's
  instantiation failure ({§session-effort}, {§problems-functionality}).
- 2b882f9: Translate the calibrated curation budget additively by measured overhead
  without extrapolating unmeasured content, remove daemon-side row shedding at
  the context wall, resolve `PLURNK_PROVIDERS_OUTPUT_FLOOR` percentages against
  the effective output ceiling, and refuse model changes whose calibrated budget
  cannot hold the worker's current context with `413 context-exceeds-model-budget`
  ({§tokenomics-calibrated-readout}, {§context-wall}, {§provider-output-floor},
  {§session-model-selection}) (#1225).
- Updated dependencies [c30873c]
- Updated dependencies [2b882f9]
- Updated dependencies [b28031f]
- Updated dependencies [2b882f9]
  - @plurnk/plurnk-providers@5.0.1
  - @plurnk/plurnk-mcp@3.3.1
  - @plurnk/plurnk-parser@4.2.2
  - @plurnk/plurnk-mimetypes@3.0.6
  - @plurnk/plurnk-schemes-http@2.0.5
  - @plurnk/plurnk-mimetypes-text-html@2.0.4
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.3
  - @plurnk/plurnk-mimetypes-audio@2.0.4
  - @plurnk/plurnk-execs@4.0.3
  - @plurnk/plurnk-models@3.0.2

## 4.3.0

### Minor Changes

- cfa2be9: An address at the daemon has one HTTP form:
  `GET /agui/<workspace>/<worker>/entry?target=<address>` answers the channel
  the address selects, read from that worker's perspective through
  `ApplicationPort.readEntryChannel` ({§acp-entry-route},
  {§methods-entry-channel-read}). A result's body, a turn's reasoning and a
  message's words travel by reference at it. A log row names its worker,
  `worker_name` beside `worker_id` ({§methods-log-entry-wire}).
- d679cc5: A client entry read acquires an address as exact READ does, from its worker's
  perspective: `log:///`, `reasoning://`, `ops://` and `note://` read as the
  representations core computes, with `entryId` null, and a message core
  retains reads at the address that minted it. Only core's own acquisition runs:
  another scheme's entry reads as stored, never prepared, so a client read never
  fetches ({§client-entry-address}). A channel name may be empty, a log row's
  unnamed default ({§entry-read-result}).
- 0cee49c: Workspaces and workers hide and show by a durable mark ({§place-hiding}):
  `setWorkspaceHidden`, `setWorkerHidden` ({§methods-workspace-hide},
  {§methods-session-hide}). A worker's hide covers its subtree as one group;
  `409 live-work` while anything covered is live; a live loop shows its group
  and workspace. `listWorkspaces` and `listWorkers` take `hidden` and carry
  `hidden_at`; the overview omits hidden places; `workspace/hidden`,
  `worker/hidden`. AG-UI: `workspace.hidden.set`, `worker.hidden.set`;
  `workspace.list` and `workspace.workers` take `includeHidden`
  ({§acp-place-hiding}). Migration 33.
- c3922c2: A loop stopped without failing (499) has the lifecycle `cancelled`, in the
  status gauge, the worker directory, `status.descendants` and the inbox; any
  other status of 400 or more stays `failed`. `LoopLifecycle` gains the word
  ({§loop-lifecycle-vocabulary}).
- 92270b9: The project's root `AGENTS.local.md` is projected as
  `worker:///_plurnk/AGENTS.local.md`, read from disk whatever its git status and
  hidden only by an exclusion, and read at turn 0 after `AGENTS.md`
  ({§turn0-local-instructions}).
- dd52a9b: `loop/packet`, `loop/terminated` and the `loop_status` notice carry `loopSeq`,
  the loop's number among its worker's loops, beside `loopId`
  ({§notifications-loop-packet}, {§notifications-loop-terminated},
  {§loop-status-notice}). The AG-UI status gauge carries it as `status.loopSeq`,
  replaced in every delta that replaces `loopId` ({§acp-status-loop-number}); the
  conformance kit's gauge carries it.
- 4e4cb32: AG-UI: an accepted message is discoverable before its arrival (#1166).
  `status.inbox` lists the accepted messages the bound Worker has not yet
  observed; the snapshot carries the ones a client on the thread sent, with
  `metadata.plurnk.published` false, and their arrival folds onto them; a
  message Run admits its message before it presents anything, and no Run echoes
  its input into a snapshot. Contracts and the service gain `readInbox`.
- 952d5ce: The OpenTelemetry SDK registration is the new `@plurnk/plurnk-otel` module
  (#1167): it registers the trace and metric providers `OTEL_*` selects at
  module setup and releases them at stop, on OpenTelemetry JS 3
  (`@opentelemetry/sdk-trace`, API 1.10), and ships with the default
  installation. The service keeps only the OpenTelemetry API and sheds six SDK
  packages; an unsupported exporter name is now reported as that module's
  contained configuration (`module:@plurnk/plurnk-otel`).
- 06d4a8d: `reasoning/event` carries its turn's `loopSeq` and `turnSeq`
  ({§notifications-reasoning-event}), and every reasoning message names that
  turn as `metadata.plurnk.coordinate` (`L/T`) from its first event, live, as
  its row folds onto it and in a snapshot, a subagent's included
  ({§acp-plurnk-metadata}). The AG-UI conformance kit's specimens follow.
- 39f234e: A Run may negotiate its reasoning by link with
  `forwardedProps.plurnk.reasoning: "link"`: each reasoning message holds no
  text and names its turn's `reasoning://<worker>/L/T` address in its HTTP form,
  the live text arrives as `CUSTOM plurnk.reasoning`, and a snapshot holds each
  turn's link ({§acp-reasoning-link}). Every other Run receives reasoning as
  AG-UI defines it. No row repeats reasoning its message holds.
- 4b70069: Every receipt's H3 names its operand (`→ path`, `→ from → to` for
  COPY/MOVE), whether or not it is paired with its replayed operation; a
  paired receipt still leaves the pattern, scope, aside, metadata and body to
  that operation ({§paired-receipt}).
- b3864d5: `plurnk-service stop` ends the service that holds the configured database
  and returns once it has exited; a database nobody holds is not running, and
  that is success ({§service-stop}). A `shared` launch without a log file
  writes to the service's `<state dir>/service.log`, which the result names as
  `logFile` ({§daemon-launch}).
- de9ce8f: `status.streams` lists the streams the bound Worker holds open, each with its
  identity, lifetime, the row that opened it, and every channel's state, written
  or not, so a client attaching mid-execution finds a silent one; it is
  republished as `STATE_DELTA /plurnk/status/streams` when it changes
  ({§acp-status-streams}). `ApplicationPort.readStreams` reads it
  ({§methods-session-streams}). `stream/event`'s `contentLength` counts Unicode
  code points.
- 4a048a8: `readWorkerOverview` reads the places of the daemon or of one workspace with their
  lifecycle, the gates they wait on and their latest finished reply, most recently
  finished first and bounded ({§methods-session-overview}, {§session-finished-reply},
  {§application-session-overview}); `excerptOf` is the one list excerpt rule
  ({§list-excerpt}). `workspace/renamed` announces a rename
  ({§notifications-workspace-renamed}). AG-UI: a Run carrying
  `forwardedProps.plurnk.overview` observes the overview as state, binding
  nothing: a snapshot on `/agui`, patches until the client leaves on
  `/agui/connect` ({§acp-overview-run}, {§acp-overview-state},
  {§acp-overview-updates}). `PLURNK_AGUI_OVERVIEW_WORKERS` bounds it and
  `PLURNK_AGUI_EXCERPT_CHARS` caps every list excerpt.
- 2693a59: A change to a worker's model, effort or spawn model is announced as
  `worker/policy` ({§notifications-session-policy}), and every client attached to
  the worker is sent the new route as `STATE_DELTA /plurnk/status/model`,
  whichever view made the change ({§acp-status-model}). A delta an event causes
  reaches the Run before any later event, its terminal included
  ({§acp-state-patches}).

### Patch Changes

- 0a3b016: A refusal of a blank tool request, a required body or target absent or neither
  supplied, carries the invocation's working form in `recovery`; a registry
  runtime named without a target answers with every enabled target's fence
  ({§executor-blank-invocation}).
- 93c0d87: `instanceof ConfigurationError` recognizes a configuration error from any copy of
  the package by its name and key ({§configuration-error-identity}), so a module
  loaded from its own plugin root reports its configuration errors as its
  diagnostic instead of aborting daemon boot.
- 8760da7: A READ of a file on disk that a members exclusion covers names the exclusion and
  that only the user can lift it, instead of offering a `members (add)` that cannot
  admit it ({§membership-read-refusal}).
- 519e7a1: An execution's `stream/concluded` summary sizes only the channels its executor
  declares and reads how it ended from the settled result: `completed`, with any
  exit code, for a success, and the Problem's title in lowercase for a failure
  ({§exec-conclusion-summary}).
- 65028a4: `plurnk-service` refuses a Node.js below its `engines.node` floor with one
  line naming both versions, exit 1, before any other module loads
  ({§service-runtime-floor}). `daemon/provider/not-configured` recovers with
  "Select a model for this worker, or set `PLURNK_MODEL=<provider/model>` as
  the service default; that provider's API key must be in the service's
  environment." ({§problems-functionality}). The generated
  `~/.config/plurnk/.env` cites no spec tag.
- 1fc7b1f: Membership honors the daemon user's own git excludes file, the configured
  `core.excludesFile` or git's default, and a refusal or `discover` verdict for an
  ignored file names the rule's file and line instead of "the repository"
  ({§membership-git-hermetic}, {§membership-ignore-source}).
- 6c197b2: A model worker's initialization opens with the plan `1. Survey the environment.`
  `2. Evaluate and react to the Open Message.` and closes with its second step. A
  survey that would select nothing is left out of the program, and the program no
  longer READs its own `ops://` source ({§actor-boundary-catalog-preview},
  {§session-initialization-entry}).
- 70b19d7: A loop's terminal reaps every loop-bound stream, one spawned before a park
  included, and is announced once those streams have concluded
  ({§exec-lifetime}, {§notifications-loop-terminated}).
- 6f3d277: A file beyond the model's members scope is admitted only by a client or operator
  definition, the user's to give: the `model-scope` refusal and the members
  teaching say so and no longer suggest staging a file ({§members-model-scope}).
- 2606732: A `members` glob is matched against member keys: an absolute spelling admits
  exactly what its root-relative spelling does, inside the root or beyond it, and
  READ reaches those members by either spelling. An absolute glob used to list
  matches that no READ could reach ({§members-functionality}).
- 22ec9ca: A result range of neither one nor two positions is refused naming
  `requestedPositions` as written and no extent ({§range-extent}).
- 68e8d53: A mounted route's failure ends its own request, never the daemon: its request
  answers `500 route-failed`, or is cut where its response had begun, and the
  failure is reported. A request target the listener cannot parse answers
  `400 request-target-invalid` instead of ending the process ({§http-host}).
- 19df83f: Specifications: every extension handler states its contract in a shipped
  `SPEC.md`; READMEs reduced to usage; new tags for the aliases cascade, the
  result-shape guards, the card read per wake and the llama-server effort posture.
- 1e6019e: A channel deleted before its terminal publication settles every publication of
  it ({§stream-channel-deletion}). An HTTP response without a readable projection
  drops the `readable` channel its request seeded; the loop that sent it no longer
  runs to its turn ceiling after its final reply.
- 808f1b6: A loop's `loop/terminated` is announced once. A gate its running turn holds
  settles first, and a cancellation announces the loops it retired after the
  worker's drain settles and the streams it reaped close
  ({§notifications-loop-terminated}).
- 4d1873a: A loop's `loop/terminated` follows its worker's pending `stream/concluded`,
  including a stream whose durable close already released its live handle
  ({§notifications-loop-terminated}).
- f3cd7de: `loop/packet` carries the loop's client gauge after each model turn, and
  `ApplicationPort.workerGauge` returns the gauge the Worker's latest packet
  reported ({§notifications-loop-packet}, {§methods-session-gauge}). AG-UI moves
  the budget with every packet and its snapshots carry the latest, so a live and
  a reattached observer agree ({§acp-state-patches}).
- e52015a: A worker name lost to a concurrent claim is refused as `name-conflict` (409),
  like any taken name, instead of escaping as an internal error.
- Updated dependencies [cfa2be9]
- Updated dependencies [b9f50b0]
- Updated dependencies [adc7466]
- Updated dependencies [ff99f76]
- Updated dependencies [21ada9c]
- Updated dependencies [a8200fb]
- Updated dependencies [65da58e]
- Updated dependencies [d2dcf47]
- Updated dependencies [d679cc5]
- Updated dependencies [93c0d87]
- Updated dependencies [25aadcf]
- Updated dependencies [f490341]
- Updated dependencies [cc3e9cb]
- Updated dependencies [1f136f9]
- Updated dependencies [fccdbf5]
- Updated dependencies [f7e3b0e]
- Updated dependencies [558c0db]
- Updated dependencies [c8866ff]
- Updated dependencies [0cee49c]
- Updated dependencies [ccf591f]
- Updated dependencies [878d630]
- Updated dependencies [c3922c2]
- Updated dependencies [72cfbc3]
- Updated dependencies [dd52a9b]
- Updated dependencies [b8ec13b]
- Updated dependencies [77ba31d]
- Updated dependencies [a7ccdf9]
- Updated dependencies [8e07dc6]
- Updated dependencies [50fbe81]
- Updated dependencies [041d30e]
- Updated dependencies [4e4cb32]
- Updated dependencies [1f3568a]
- Updated dependencies [4d934e4]
- Updated dependencies [952d5ce]
- Updated dependencies [7246520]
- Updated dependencies [22ec9ca]
- Updated dependencies [06d4a8d]
- Updated dependencies [39f234e]
- Updated dependencies [6adcfc6]
- Updated dependencies [ff0d82e]
- Updated dependencies [19df83f]
- Updated dependencies [de4fc63]
- Updated dependencies [de9ce8f]
- Updated dependencies [f3cd7de]
- Updated dependencies [1c125d0]
- Updated dependencies [4a048a8]
- Updated dependencies [2693a59]
- Updated dependencies [2e5b2c1]
  - @plurnk/plurnk-agui@5.0.0
  - @plurnk/plurnk-contracts@6.0.0
  - @plurnk/plurnk-meta@2.1.2
  - @plurnk/plurnk-schemes@3.3.0
  - @plurnk/plurnk-parser@4.2.1
  - @plurnk/plurnk-execs-common@3.0.1
  - @plurnk/plurnk-modules@4.1.0
  - @plurnk/plurnk-providers@5.0.0
  - @plurnk/plurnk-mcp@3.3.0
  - @plurnk/plurnk-otel@1.0.0
  - @plurnk/plurnk-mimetypes-application-ipynb@2.0.3
  - @plurnk/plurnk-mimetypes-application-json@2.0.2
  - @plurnk/plurnk-mimetypes-application-jsonl@2.0.2
  - @plurnk/plurnk-mimetypes-application-pdf@2.0.2
  - @plurnk/plurnk-mimetypes-application-xml@2.0.3
  - @plurnk/plurnk-mimetypes-audio@2.0.3
  - @plurnk/plurnk-mimetypes-image@2.0.2
  - @plurnk/plurnk-mimetypes-text-csv@2.0.2
  - @plurnk/plurnk-mimetypes-text-diff@2.0.2
  - @plurnk/plurnk-mimetypes-text-dotenv@2.0.2
  - @plurnk/plurnk-mimetypes-text-html@2.0.3
  - @plurnk/plurnk-mimetypes-text-ini@2.0.2
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.2
  - @plurnk/plurnk-mimetypes-text-plain@2.0.2
  - @plurnk/plurnk-a2a@4.0.2
  - @plurnk/plurnk-agent-skills@2.0.4
  - @plurnk/plurnk-digest@3.2.3
  - @plurnk/plurnk-execs@4.0.2
  - @plurnk/plurnk-hooks@2.0.4
  - @plurnk/plurnk-mimetypes@3.0.5
  - @plurnk/plurnk-schedule@3.0.5
  - @plurnk/plurnk-schemes-http@2.0.4
  - @plurnk/plurnk-skills@3.0.4

## 4.2.1

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-mimetypes-application-ipynb@2.0.2

## 4.2.0

### Minor Changes

- d67251b: A model's READ of an untracked file, or a FIND whose text pattern matches inside
  one, proposes the file's admission through the proposal lifecycle (202, body
  `{"files": [...]}`, effect `host`): accepted by policy where nobody reviews or by
  the reviewer otherwise, it is admitted as the Worker's own `members (add)` and
  the operation runs again; rejected, it admits nothing. The universe is listed
  whenever the knob is on ({§membership-auto-add}; #1160).
- a2b6275: A file path beyond the project root is spelled as the absolute path it names —
  in addresses, misses and the `path_normalized` notice — never as a `../` climb;
  a path inside the root stays project-relative. An absolute spelling of a path
  beyond the root is already canonical and earns no notice
  ({§file-path-normalization}; #1146).
- d4f8760: `PLURNK_MEMBERS_AUTO_ADD=1` (default): a model's READ of an untracked, unignored,
  unexcluded project file admits it as the Worker's own member definition and reads
  it; a FIND lists such files as `untracked` and admits the ones its text pattern
  matches; a `member_added` notice announces each admission. Indexed dialects see
  members only; the members scope still bounds every admission; `0` restores the
  baseline (#1154).
- a619ed6: The card states its NOTE rule as one command, `YOU MUST persist all new facts,
  ideas, and plans in NOTEs on every turn.`, and the reminder returns: a model
  turn that continues or parks without a NOTE in its program or from its
  reasoning is told so in the next packet by the `engine:turn` notice
  `continued_without_note` (`level: warn`, that command as its directive). A
  notice, never a failure ({§continued-without-note}).

### Patch Changes

- 5450069: The finish reason is the AI SDK's unified classification; the raw vendor value
  rides beside it. A finish the SDK classifies as `error` fails the attempt as
  `generation_failed` (502, not re-issued; Core settles it on the provider
  response contract). The dropped-output rule, its `output_dropped` kind and
  `PLURNK_PROVIDERS_DROPPED_OUTPUT_TOKENS` are gone: billed output tokens are
  accounting, never evidence of missing text, so a completed answer is admitted
  with absent, summarized or verbatim reasoning (#1156, #1157).
- f320b9b: `FunctionalityPrepared` gains a required synchronous `publish()` returning an
  undo. Candidate state goes live there, inside the coordinator's registry
  commit, with no I/O; `commit()` is post-publication settlement; `abort()`
  discards an unpublished candidate. The coordinator composes the adapter's undo
  with its own view rollback. MCP consumes a pending OAuth candidate at publish,
  so a callback replayed after publication is `404 oauth-not-pending` with no
  window (#1155).
- acffc4f: The card teaches NOTE as working memory — save all new facts, ideas and plans
  for later turns — with `fact`, `idea` and `plan` examples in place of `plan`,
  `finding`, `decision` and `next`. The initialization turn's two NOTEs follow:
  both carry the `plan` aside, and the opening plan's third step saves facts,
  ideas and plans (#1153).
- Updated dependencies [5450069]
- Updated dependencies [f320b9b]
- Updated dependencies [a619ed6]
- Updated dependencies [acffc4f]
- Updated dependencies [dc0808c]
  - @plurnk/plurnk-providers@4.0.0
  - @plurnk/plurnk-contracts@5.0.0
  - @plurnk/plurnk-modules@4.0.1
  - @plurnk/plurnk-mcp@3.2.1
  - @plurnk/plurnk-a2a@4.0.1
  - @plurnk/plurnk-skills@3.0.3
  - @plurnk/plurnk-schedule@3.0.4
  - @plurnk/plurnk-parser@4.2.0
  - @plurnk/plurnk-agui@4.0.1
  - @plurnk/plurnk-digest@3.2.2
  - @plurnk/plurnk-agent-skills@2.0.3
  - @plurnk/plurnk-execs@4.0.1
  - @plurnk/plurnk-hooks@2.0.3
  - @plurnk/plurnk-mimetypes@3.0.4
  - @plurnk/plurnk-schemes@3.2.2
  - @plurnk/plurnk-schemes-http@2.0.3

## 4.1.0

### Minor Changes

- 84c0d49: Replay each turn's complete admitted content operations together, in program
  order, as one assistant message immediately before that turn's receipts,
  retaining result bodies and resolved targets without duplicating authored
  requests. Curation removes replay with its owning receipt; immutable source and
  historical packets remain intact.
  
  Preserve READ/FIND body text as an ordinary NOTE before retrieval. Patterns belong
  on the header; below-header pattern and aside recovery are removed. Replace the
  NOTE legend with ordinary addressable NOTE receipts.

### Patch Changes

- 1c19a58: Teach the loop as Recall, Record, React: review Open Work and Open Messages
  against prior NOTEs and log items, save new plans, findings, and decisions as
  NOTEs, and emit them with the operations they lead to in one batch. The card
  also teaches operation batches, fence nesting, and scopes before its examples,
  and gives membership its own section. The daemon no longer reminds the model to
  NOTE each turn; NOTE storage, curation, and loop completion are unchanged.
- Updated dependencies [84c0d49]
- Updated dependencies [1c19a58]
  - @plurnk/plurnk-contracts@4.1.0
  - @plurnk/plurnk-parser@4.1.0

## 4.0.0

### Upgrade

Upgrade the terminal client and daemon together. Version 4 replaces the previous
authentication and client-binding contracts; it is not wire-compatible with the
3.x client.

- Authentication is enabled by default. Replace `PLURNK_AGUI_TOKEN` or
  `PLURNK_AGUI_SECRET` with `PLURNK_SECRET`, or leave it unset and let the
  daemon generate a per-boot secret beside its database. Clients exchange that
  secret for short-lived access credentials; it is not itself a bearer token.
  `PLURNK_AUTH=0` explicitly disables authentication.
- Browser sign-in uses `PLURNK_PASS`, which defaults to empty and admits nobody.
  Sessions and access/refresh credentials are revocable and expire; restarting
  the daemon invalidates them. Set `PLURNK_AGUI_ISSUER` only when the public
  origin differs from the origin reaching the daemon.
- Remove `PLURNK_AGUI_LOGIN_ATTEMPTS` and `PLURNK_AGUI_LOGIN_WINDOW_SEC`.
  The supplied `plurnk.nginx.conf` demonstrates TLS, security headers and
  front-proxy rate limiting.
- Hosted A2A uses the same credential authority, not `PLURNK_A2A_TOKEN`.
  Configure its workspace name, project folder, or both; there is no implicit
  `a2a` workspace.
- `sh` uses an executable absolute `SHELL`, otherwise `/bin/sh`, and advertises
  the resolved shell. Workloads needing a particular shell should select it
  explicitly in their environment.
- Existing databases migrate in place through schema version 32. Back up before
  upgrading; do not open an upgraded database with an older daemon.

### Client and module contracts

- An AG-UI thread represents a model worker. Qualified addresses are
  `<workspace ID>#<worker name>`; ordinary opaque thread IDs acquire a durable
  folderless workspace/worker association on their first creating Run.
  Passive inspection creates nothing, and reconnects and workspace renames
  preserve the association.
- Workspace identity, mutable name and optional project folder are separate.
  Folder-derived defaults use the daemon's `~` abbreviation. New names reject
  digit-only text, unpaired Unicode surrogates and slash-delimited dot segments;
  existing names remain accessible by ID. `workspace.attach` selects an existing
  workspace by exactly one of ID, literal name or folder-derived default.
- The daemon has no default model worker. Clients choose one; the terminal's
  default is `user`. Module/action scope `world` is replaced by `daemon`.
- A person's direct operations journal in the workspace's runtime actor
  `_plurnk`, attributed to that person, rather than creating client workers.
  Migration preserves those workers' history, rehomes their children as roots,
  and removes their former worker-local environment layers.
- LOOK, the parser's client-only tier and `ApplicationPort.look` are removed.
  Resource reads use ordinary READ operations or the public read APIs.
  `ApplicationPort`, `HttpHost` and `HttpRouteHandler` are imported from
  `@plurnk/plurnk-contracts/port`; the contracts root is browser-neutral.
- `createWorker` replaces `createConversationWorker`;
  `workerAccounting` replaces `descendantAccounting`.
  Direct-operation dispatch and rollback take the acting identity rather than
  a client-worker ID. See the package specifications for the public API shapes.

### Standard AG-UI conversation

- Live messages and snapshots preserve the same identities, exact operation
  operands, reasoning, correlated command output and delegated results.
  Standard subagent events represent child runs; normal tool results carry
  their conclusions instead of launch receipts.
- A Run's message list is its copy of the conversation. Only a new trailing
  user message is submitted; an unchanged list synchronizes. Repeated message
  IDs are idempotent, and changing an accepted message's body is refused.
- Standard outcomes carry results and reported token usage. Plurnk's row,
  terminal and failure details use `metadata.plurnk`; remaining custom events
  describe facts with no standard conversation representation.
- Approval interrupts identify the gated operation and resume by interrupt ID.
  The retired `request_approval` pseudo-call and duplicate custom row/result
  events are removed. This release adds no web approval interface.

### Reliability and maintenance

- Subsystem changes settle in authored order before later operations use them.
  Members admitted earlier in a program are immediately readable; explicitly
  shaped executor calls can use MCP tools added or enabled earlier in that program.
- Cancellation stops subsequent operations and unresolved glob targets while
  retaining completed effects and provider accounting.
- Routine status 200 is omitted from every model-facing receipt. Other statuses,
  durable results, message completion and external protocol responses are unchanged.
- Workspace MCP preparation runs concurrently with per-alias progress, and
  owner attachment starts activation without blocking the client.
- Shutdown cancels preparation, joins publication and cleanup, and releases
  observers. Restart settlement is atomic, preserves unanswered-message waits,
  and recovers orphaned messages from durable data.
- Catalog filtering, existence checks, failure counts and empty-entry pruning
  use relational predicates at their owning write/read boundaries.
- Loop timing and lifetime worker-plus-descendant spend come from durable
  daemon state. Output-truncated emissions are no longer mistaken for cycles.
- The packet names live obligations as Open Work. NOTE teaching and initialization
  examples emphasize plans, findings, decisions and next actions.
- Native ECMAScript output and shared erasable-TypeScript checks target Node 26.
  Digest errors are labelled once, and an empty workspace remains identifiable.

The optional web foundation is not published with this release. Conversation
waterfall, composer and web approval presentation remain separate work.

## 3.3.0

### Minor Changes

- d99a836: An executor's preparation declares whether its invocation registers an input
  receiver (`ExecPreparation.input: "open"`; the subprocess and jq executors
  declare it when launched with `[{"stdin": "open"}]`), and SEND to an execution
  answers each state exactly: launched without input is refused at once naming
  the launch form; queued for a slot is refused at once and retryable; a declared
  receiver that has not opened yet is waited for within the input timeout, and
  the execution settling first closes input. A receiver registered without the
  declaration is the executor's defect and fails its run.
- 5b7460a: The Context gauge states its share on every packet with a budget: `percent`,
  `floor(100 × tokens / budget)` over the gauge's own final figures, sits after
  `tokens` and `budget`; the `largest` inventory still joins only above
  `PLURNK_SERVICE_BUDGET_PRESSURE`. The `budget_pressure` notice and its "YOU
  MUST NOT exceed budget." directive are retired; the over-budget row remains the
  one mandate, for a packet that does not fit.
- 3e3e2f4: A settled file mutation's log row keeps the unified diff of what it did: an
  accepted EDIT, COPY, MOVE or KILL that writes or removes a text member appends
  `current` to `proposed` to `log_entries.patch` (migration 28), served as the
  row's `patch` channel (`log:///<loop>/<turn>/<item>/<OP>#patch`, `text/x-diff`)
  for the life of the row and copied by a fork. A byte write, a member past the
  materialization bound, and a row settled before this version keep none, and a
  reader meets no channel rather than an invented one.
- 157cf8f: A members definition is its glob. `members (add)` takes `{"files": ["<glob>",
  "!<glob>"]}` and admits each glob as one definition, all or none, with a receipt
  listing them; `enable`, `disable` and `remove` take `{"file": "<glob>"}`; the
  family serves no `replace`. The operator's `PLURNK_MEMBERS_<alias>=<glob>` key
  is the definition's provenance, shown by `list`. Migration 27 re-keys workspace
  definitions by their glob and drops alias-keyed overrides of service
  definitions. The coordinator gains one seam, `addressing`: a family may name
  definitions by their content, `admit` may return one admission per definition,
  `FunctionalityPreparation.admissions` carries them, and
  `FunctionalityMutationResult` lists `definitions` for such an add. Every file
  miss recovery names the `members (add)` body the family accepts.
- 89def41: The packet's `## Worker` block carries the worker's approval owner and whether a
  person attends it (`"owner": {"address", "interactive"}`), so a model knows up
  front when nobody can answer a question ({§packet-current-turn}).
- a8df72c: Rollback reverses a worker's settled file mutations after a log coordinate,
  latest first, as the acting client's own operations:
  `rollback({ workspaceId, workerId, clientWorkerId, to })` on the application
  port, `workspace.rollback { to, workerId? }` for a client, and `RollbackReport`
  naming what was restored, the rows skipped (no patch, or reversed already) and
  where drift or a refusal stopped it (#880).
- 6320dc4: A message a worker sends to another worker holds the sender until it is
  completed: `worker_obligations` gains `messages` beside `streams` and
  `workers`, an authored WAIT parks on it, the completion wakes the same loop, and
  with no WAIT the sender joins the bounded park instead of concluding idle. The
  packet's Delegation object lists those messages as its third pointer list. A
  loop that ends with another worker's message unanswered has it completed 499
  by the daemon, delivered to the sender like any reply.
- 16a7eca: A WORK whose name a worker already holds delivers its body to that worker as a
  message through the voice door: nothing is created, the receipt names the
  worker and `delivered: message`, and an `env` option is refused by name since a
  message takes none. FORK to a held name stays `409 worker-name-conflict`, now
  with a recovery naming the working forms. The ping/pong between a parent and
  the worker it names, spawn then message, is witnessed end to end.

### Patch Changes

- be45046: The live and demo tiers write a census: every run lands its workers and a
  `census.md`/`census.json` under one `tier-<kind>-<stamp>/` directory in the
  benchmark home, each specimen declares what it requires of its route and host
  and skips by name when unmet, and `tier:history` ledgers runs ({§tier-census}).
  The third-party MCP composition, the llama-server rails, the upstream A2A TCK
  and the client's real-model TUI tier are live specimens, no longer opt-in flags
  or scripts. `digest-missing` recovers workers inside tier runs and resolves the
  benchmark home the one way every harness does.
- Updated dependencies [1799168]
- Updated dependencies [d99a836]
- Updated dependencies [ee4c585]
- Updated dependencies [3e3e2f4]
- Updated dependencies [157cf8f]
- Updated dependencies [a8df72c]
  - @plurnk/plurnk-agui@3.1.0
  - @plurnk/plurnk-execs@3.2.0
  - @plurnk/plurnk-mcp@3.1.0
  - @plurnk/plurnk-schemes@3.2.0
  - @plurnk/plurnk-contracts@3.3.0
  - @plurnk/plurnk-modules@3.2.0
  - @plurnk/plurnk-schedule@3.0.2

## 3.2.0

### Minor Changes

- 0e495aa: Persist approval decisions before applying effects, retain their resolving
  authority and submitted overrides independently of operation results, and expose
  that evidence in forensic reports.
- 0e495aa: Apply response retention to complete provider-request payloads without deleting
  identities or accounting. Record expiry explicitly, and collect native snapshots
  only after retained history and in-flight publication release them.
- a2c2bf4: Resolve authored `~` and `~/…` file operands from the daemon user's home,
  then translate them to project-relative addresses. Membership and mutation
  authority are unchanged. Literal tilde names retain their stored identities
  and render with `./` so displayed addresses can be reused safely.
- 0b7f8b1: Add shared named definition replacement, retaining enabledness and preserving
  the previous publication on refusal. Use it for repeated environment EDITs
  and explicit child environment overrides, and reject fresh skill preparation
  failures when their definitions change. Carry attempt-local admission data
  through preparation without changing live state; schedule replacements and
  retries affect timers and held delivery failures only after publication.
- e7f2a97: The log target reader accepts four near-misses of the taught form and reads
  each as the one target it can only mean: a `|` between complete coordinates,
  bare or as full `log:///` addresses, as their union; a bracketed comma list in a
  numeric slot as a set; a non-numeric literal in a numeric slot as the leaf with
  the missing slots `*`; and `*` segments between the sequence and the leaf as
  dropped. A sweep that matches nothing stays a bare 204; the refusal of a target
  nothing can read shows the coordinate shape as its recovery.

### Patch Changes

- The `continued_without_note` directive quotes the card's revised per-turn rule, "YOU
  MUST record at least one NOTE along with other operations."
- The initialization NOTE that leads a worker's first program carries the card's `summary`
  aside, so the first NOTE a model sees is written the way the card's first example is.
- d8a45b0: Resolve bulk EDIT and resource KILL selectors before mutation, preserving
  per-resource approvals, scopes, anchors and receipts. Require a single resolved
  resource for each COPY/MOVE glob operand before changing either side. Keep
  selected channels through fan-out and count concrete operations against
  configured command limits.
- 617bcd0: Keep orphan-message recovery with the worker drain that owns its admission and
  cancellation ordering. Preserve the existing durable recovery and restart behavior.
- 58ec287: Distinguish an unknown environment-discovery source from a known package with no
  matching declarations, with a recovery pointing to catalog selection and ordinary
  file reads.
- d395298: Validate captured file revisions before native edits, transfers, and deletion;
  serialize same-path commits and publish complete replacement files without
  truncating the original on a failed write. Retain MOVE source revisions across
  approval, preserve external replacements during rollback, and publish file
  projections together with their source revisions. Existing databases retain
  their contents and rematerialize file revisions after upgrade. Preserve original
  I/O failures alongside resource-cleanup failures.
  Rollback validates the published physical file rather than a subsequently
  retargeted alias.
- 05e38b8: Resolve encoded file URLs through native filesystem interpretation without
  double-decoding stored names. Reads, mutations, client attachments, catalogs,
  packets and digest addresses share the same identity. Render ambiguous filenames
  as reusable file URLs while keeping ordinary paths project-relative.
  Keep MOVE source approval bound to the source operand after its destination lands.
- 42058d0: Teach separate status, finding, decision, and plan NOTEs and explicitly addressed
  message completion. Align continuing-turn notices with the revised NOTE instruction.
- 66fcb98: Preserve literal backslashes and escaped glob characters consistently in resource
  selection, file-URL selectors, membership scans, inspection and SQL membership
  checks. Use the standard glob engine instead of Node's fixed separator handling.
- fc84b9a: Clarify ambient credential exclusion versus explicit MCP launch bindings through
  the existing approval path. Correct reserved-environment diagnostics and reference
  documentation without changing credential admission or adding configuration.
- 63b0be8: The over-budget mandate row is shown once, in the packet it describes, then
  retired from the packet projection as a no-match KILL receipt is; it stays
  durable and readable at its coordinate, and a later packet that is over budget
  carries its own row.
- 3ddd59f: Clarify data-preservation boundaries, retention scope and database durability;
  verify that response-body retirement preserves physical-request evidence and
  accounting.
- 7163937: Document existing failure codes omitted from the owning specifications. Runtime
  behavior and failure identities are unchanged.
- ea11475: Default database commits to FULL WAL synchronization through SqlRite 6.6.1.
  Expose PLURNK_SERVICE_SQLITE_SYNCHRONOUS for explicit durability/performance choices,
  apply it before migrations and startup writes, and diagnose invalid modes through
  configuration checking.
- 8f3ed44: Preserve the source type when COPY or MOVE creates a channel at an untyped
  destination, including binary files with unknown or absent extensions. Retain
  existing and declared channel types and recognized destination-extension
  compatibility checks through proposal review, publication, and unchanged-source
  reprojection.
  Allow a dynamically typed default channel beside explicitly typed sibling channels.
- Updated dependencies [d8a45b0]
- Updated dependencies [f044435]
- Updated dependencies
- Updated dependencies [960777f]
- Updated dependencies [f3d34f1]
- Updated dependencies [0e495aa]
- Updated dependencies [0e495aa]
- Updated dependencies [05e38b8]
- Updated dependencies [f383d7d]
- Updated dependencies [0b7f8b1]
- Updated dependencies [42058d0]
- Updated dependencies [66fcb98]
- Updated dependencies [fc84b9a]
- Updated dependencies [f951f40]
- Updated dependencies [7163937]
- Updated dependencies [8f3ed44]
- Updated dependencies [c8b3bb9]
  - @plurnk/plurnk-meta@2.1.1
  - @plurnk/plurnk-providers@3.0.2
  - @plurnk/plurnk-models@3.0.1
  - @plurnk/plurnk-mimetypes@3.0.2
  - @plurnk/plurnk-mimetypes-application-xml@2.0.2
  - @plurnk/plurnk-mimetypes-text-html@2.0.2
  - @plurnk/plurnk-mimetypes-audio@2.0.2
  - @plurnk/plurnk-a2a@3.1.1
  - @plurnk/plurnk-parser@3.0.3
  - @plurnk/plurnk-contracts@3.2.0
  - @plurnk/plurnk-digest@3.2.0
  - @plurnk/plurnk-modules@3.1.0
  - @plurnk/plurnk-skills@3.0.1
  - @plurnk/plurnk-mcp@3.0.1
  - @plurnk/plurnk-schedule@3.0.1
  - @plurnk/plurnk-execs@3.1.1
  - @plurnk/plurnk-execs-jq@2.0.2
  - @plurnk/plurnk-execs-sqlite@2.0.2
  - @plurnk/plurnk-schemes@3.1.1

## 3.1.0

### Minor Changes

- 0060c82: Run each hosted A2A Task in an ordinary child worker, with related conversation
  available as a retained Context resource. Tasks can progress and be cancelled
  independently without an extra Context worker or a second execution manager.
  Each streaming request observes its own initial snapshot and the durable result.
  
  Support an exact unfinished Loop recipient on the application message boundary;
  late continuations cannot reopen completed Tasks. Make simultaneous first model
  selections reuse the same immutable route instead of failing a uniqueness check.
- 0a3b974: Warn the model before its context exceeds the budget: a packet above
  `PLURNK_SERVICE_BUDGET_PRESSURE` that stays within its budget carries one
  `budget_pressure` notice, "Context is at N% of budget. YOU MUST NOT exceed
  budget.", its share taken from the Context gauge's own figures.
- 9e0a3b2: The environment registry is an address space, the env family's own face: every
  name in effect for a Worker's commands is a resource at `env:///NAME` whose body
  is its value, so FIND lists it, READ shows it, COPY carries it into a file or an
  entry, EDIT sets it and KILL retires it. Writes land on the Worker's own layer,
  never the workspace's or the operator's: EDIT is the family's `add` for the
  Worker, KILL its `remove` for an entry the Worker owns and its `disable` for one
  it inherited. A reserved name is refused as it is at `add`. A runtime scheme
  facet may now own writable resources: `RuntimeSchemeFacet` takes `editBatch` and
  states `writableBy` in its manifest, and the writer gate reads the manifest that
  governs the coordinate.
- 6f0c86e: Render a FIND's match locations in the scope notation the model writes: each
  location reads `{"region":"<48,1,48,25>","matched":"…"}` instead of a
  four-field region object, and names its `channel` only when that is not the
  resource's default channel. A broad FIND's single-match locator reads the same
  way. The structured `results` keep their typed regions and channels.
- 9742599: Text the model writes outside its fences, beside at least one fenced operation,
  is its NOTE at that position: one NOTE per span between operations, frozen in
  the emission, landed as a NOTE row, replayed with its turn, and told nothing
  about; an echoed emission heading in that text is dropped, not annotated. A turn
  that fences no operation keeps its text as the turn's outside source and stays
  an empty turn with its one error row, which is the only thing the model hears of
  it. The `outside_text` notice is gone.
  
  The per-turn rule is the card's line, `YOU MUST emit at least one NOTE operation
  with a complete status summary and at least one other operation per turn.`, and
  the daemon's `continued_without_note` and `noted_without_operation` notices
  quote it; both are notices at warn, never strikes.
  
  A line scope on an emission row addresses its legend: the NOTEs on the selected
  lines retire and the row stays; on a row with no legend lines the scope is
  refused with `emission-curated-whole`, whose recovery names the unscoped KILL,
  the one form that retires the row.
  
  The opening survey begins by reading its own program (`READ
  (ops://<worker>/<loop>/1)`), so the log carries one program verbatim and every
  `ops://` turn is shown readable.
- 1d585b4: Render each notice in the model packet as one alert callout in the card's own
  form: the level picks the callout, an optional `directive` (`YOU MUST`,
  `YOU SHOULD`, ...) leads, then the factual message and the kind. Notices about
  the model's own output carry a directive; environment notices carry none.
- 7a678da: Replay each turn of the loop as the NOTEs it wrote, in the model's own voice:
  one assistant message between the turn's emission record and its results,
  holding every content NOTE whole and in order. Every other operation is omitted;
  its receipt in the log is its record and the program stays readable at `ops://`.
  A replayed turn's emission row carries the legend of its NOTEs, one numbered
  line per NOTE with its `log:///` path and weight, and those NOTE rows render
  nowhere else; retiring a NOTE row retires it from the replay too. A turn that is
  not replayed, an earlier loop or a program omitted at the wall, shows its NOTEs
  as ordinary rows: a NOTE's text is in the packet once, as replay or as row.
  Preserve native attachments, cache-prefix stability, capacity accounting, and
  historical request roles.
  
  Expose message roles in packet section drafts. Preserve retained packet sections
  and their content-addressed items when upgrading the database.
  
  Add a readable, ordered request artifact and show each turn's input role
  sequence in the digest, distinguishing assistant input history from newly
  emitted output.
- 9f8e27b: Add `Knob.family(prefix)`, and recap lines: each
  `PLURNK_SERVICE_RECAP_LINE_<alias>` renders as one directive callout ahead of
  the recap source, and an empty value turns a shipped line off. None ships.
- 143eb55: Treat a command's exit code as its answer: a subprocess that exits resolves
  200 with its `exitCode`, zero or not, with no Problem, so a failing test run or
  a `grep` that matched nothing no longer appears in Errors. A process ended by
  a signal nobody sent it is a `terminated-by-signal` failure.
  
  Report a failed execution once: its status and Problem ride one conclusion
  row, and its other channel rows are plain reads. A stream stopped by its
  holder's own KILL concludes 200 instead of a 499 cancellation; a cancellation
  the holder did not ask for keeps its 499. A tool named as a shell command is
  core's `404 program-is-a-tool` receipt.

### Patch Changes

- 871fcf5: Hold one calibration factor per loop: a loop's first settled response fixes the
  conversion from provider capacity into the curation budget for the rest of the
  loop, and until then its packets use the model's most recently fixed factor.
  The budget the model sees changes at most once in a loop, not on every turn.
- 81f49f6: Report refused range syntax without inventing a replacement query. Resolve
  operator grammar filenames relative to the daemon's working directory.
- 1734172: Preserve inherited-history and ambient-event provenance in forensic log exports.
- 7de7f76: Link packet and physical-request evidence through readable Markdown. Preserve
  failure and missing-evidence distinctions; support opt-in capture of final
  SDK-dispatched request bodies while omitting headers and URL details.
- 693d96a: Preserve scheme addresses, channels and literal delimiters in initial context
  reads. Validate malformed resource addresses before admitting the message.
- 7e1902e: Lead the initialization program with one NOTE when its surveys run, so the first
  example turn keeps the NOTE-per-turn teaching. Tell a continuing or parked model
  turn that carried no NOTE forward with one notice in the next packet; the notice
  never fails a turn or counts toward the strike rail.
- f919ff3: Deliver a targetless SEND with no Open Message to the loop's latest message as speech:
  it reaches the originating client and changes no message outcome. A loop with no
  published message still refuses it.
- c74b67d: Show a runtime's catalog aside as its fenced operation with real newlines, so
  the row's JSON escapes each once. Format the extent of a channel READ that
  carries its execution's failure like any other retrieval (`3 lines`). Lead an
  EDIT receipt's `change` with its unit (`lines -7 +7`).
- a1f12a9: Order the packet's status clump by what each section asks of the turn: Git
  Status, Context, Worker and Delegation, then Open Messages, then Notices and
  Errors, closing with the Recap.
- Updated dependencies [0060c82]
- Updated dependencies [a77e136]
- Updated dependencies [6769a6a]
- Updated dependencies [81f49f6]
- Updated dependencies [1734172]
- Updated dependencies [7de7f76]
- Updated dependencies [9e0a3b2]
- Updated dependencies [d6fe979]
- Updated dependencies [1d585b4]
- Updated dependencies [eb33a1f]
- Updated dependencies [7a678da]
- Updated dependencies [705eff4]
- Updated dependencies [9f8e27b]
- Updated dependencies [143eb55]
  - @plurnk/plurnk-a2a@3.1.0
  - @plurnk/plurnk-contracts@3.1.0
  - @plurnk/plurnk-providers@3.0.1
  - @plurnk/plurnk-parser@3.0.2
  - @plurnk/plurnk-digest@3.1.0
  - @plurnk/plurnk-schemes@3.1.0
  - @plurnk/plurnk-mimetypes@3.0.1
  - @plurnk/plurnk-meta@2.1.0
  - @plurnk/plurnk-execs@3.1.0
  - @plurnk/plurnk-execs-common@2.0.2

## 3.0.0

### Major Changes

- 85bcf56: Serve AG-UI only at `/agui`, removing the root endpoint. Clients must use the
  advertised URL or append `/agui` to the daemon origin. The HTTP root is available
  to an independent module; when unclaimed it returns 404 after startup. Rootless
  daemons retain the same startup-admission and mount-ownership checks.
- 69f3ffe: A family's `discover` advertises only the inputs it serves. An adapter declares
  `discovery.inputs` (and `emptyListsAll`), implements `discover` exactly when it
  does, and the coordinator builds the discover input schema from that
  declaration: any other input is refused 400 `arguments-invalid` by the shared
  schema check, naming the field. A family without discovery has no `discover`
  verb; MCP serves one only while `PLURNK_MCP_REGISTRY_URL` names a registry, and
  contains an invalid registry setting. Members discovery takes `query` alone and
  refuses a query naming no path or pattern as `query-invalid`; an empty env
  discovery is the whole catalog and needs no body. The refusals
  `query-unsupported`, `configuration-unsupported`, `source-unsupported`,
  `registry-not-configured`, `query-required` and schedule's `source-required`
  are gone.
- 8d9fb11: Retired names, settings and shapes are erased; nothing recognizes them to refuse
  or translate them, and a setting nothing reads is inert. The package exports
  `./launch` and `./evidence`; the root export is removed. `plurnk-service paths
  migrate` and the startup check for a `~/.plurnk` home are removed; operator files
  live in the XDG locations. Workspace skills state is no longer moved from its
  pre-2.0 directory. Migration 20 carries existing databases forward in place: a
  WAIT receipt's unbounded `-1` marker is dropped, and the log projection loses its
  two unread admission columns.
- 85bcf56: Bind worker approvals to durable owners, inherited by child workers. Client
  attachments declare their supported interaction tools; reconnecting owners can
  resume pending approvals. Explicit control attachment may claim runtime-owned
  work but does not silently transfer another client's ownership.
  
  Replace per-loop proposal and attendance policy with server approval settings
  and owner capabilities. A2A contexts now descend from `PLURNK_A2A_PARENT_WORKER`
  (default `_plurnk`); `PLURNK_A2A_PROPOSALS` is retired. Schedule definitions no
  longer accept loop policy. Existing databases upgrade in place.

### Minor Changes

- f1bbc46: Offer the native `question` tool only to a worker whose owner would receive
  it: an interactive owner that declares the tool. Other workers do not see it
  at turn 0 or in the reserved reference set, and a call is refused with a
  recovery saying nobody is present to answer. The tool is on by default;
  `PLURNK_EXECS_QUESTION=0` remains the operator's switch to remove it.
  Teaching now says SEND carries progress updates and WAIT yields to children
  and streams, without changing either operation's behavior.
- 503ea87: A `PLURNK_*` key the operator's configuration file sets and no installed package
  declares is named at startup and by `config check`; nothing is refused.
  Each package panel declares the key families it reads by computed name, such as
  `# PLURNK_MCP_<alias>=<definition>`.

### Patch Changes

- 85bcf56: Replace body-truncated assistant-history operations with one complete
  Previous Emission section at the end of the user packet. The most recent
  emission retains its real bodies, so examples no longer teach destructive empty
  EDIT operations. Older operation results remain in the ordinary curated log.
- e7e3b18: A loop no longer ends on a request the provider's exact count refuses while it
  could still fit: admission asks the provider to assess the exact request, then
  sheds the previous program and the newest rows by the refusal's excess. The
  context budget follows the current calibration both ways instead of holding a
  loop's high-water, so the over-budget row arrives at the provider's capacity.
- 06960fc: Diagnostics across the stack say what happened, never why. A refusal names what
  was read, what was done with it and where, and recovers with the construct's
  working form; rebuilt scopes, suggested operations, presumed causes and
  migration hints for retired forms are gone.
- 0addc81: The worker summary gains a `Room:` line: the budget the model was shown, in
  provider tokens, against the capacity, and the wall's estimate against the
  provider's count, marking requests the estimate admitted over the wall.
  `EvidencePacket` carries `weight` and `budget`; an evidence implementation must
  provide them.
- 4153042: An owner declares whether a person attends it (`interactive`), beside the
  client tools it implements. A provider-recovery park and a clarification need
  an interactive owner; approval does not, so an automatically approving client
  that nobody attends concludes on a provider failure instead of parking. AG-UI
  reads `forwardedProps.plurnk.interactive`; unstated, nobody attends.
- 69f3ffe: A tool or family input schema that requires one of several inputs previews its
  first alternative's required fields, so the taught example satisfies the schema.
- 85bcf56: Exclude runtime bookkeeping from model-call ceiling inheritance. Model trees
  beneath `_plurnk` retain their own shared cap across children, grandchildren, and
  BARE; the default remains unlimited.
- 85bcf56: Make parameterless KILL start the literal final-answer region. Everything after
  its heading belongs to the answer; an early closing fence can no longer discard
  the remainder or expose executable operations. Place operations before KILL.
  Targeted KILL and completion checks retain their existing behavior.
- Updated dependencies [4bb8114]
- Updated dependencies [5f10995]
- Updated dependencies [8d9fb11]
- Updated dependencies [85bcf56]
- Updated dependencies [85bcf56]
- Updated dependencies [06960fc]
- Updated dependencies [c053b24]
- Updated dependencies [0addc81]
- Updated dependencies [69f3ffe]
- Updated dependencies [8d9fb11]
- Updated dependencies [8d9fb11]
- Updated dependencies [8d9fb11]
- Updated dependencies [8d9fb11]
- Updated dependencies [8d9fb11]
- Updated dependencies [8d9fb11]
- Updated dependencies [4153042]
- Updated dependencies [6c33cec]
- Updated dependencies [06960fc]
- Updated dependencies [8d9fb11]
- Updated dependencies [85bcf56]
- Updated dependencies [f1bbc46]
- Updated dependencies [85bcf56]
- Updated dependencies [85bcf56]
- Updated dependencies [503ea87]
- Updated dependencies [85bcf56]
  - @plurnk/plurnk-a2a@3.0.0
  - @plurnk/plurnk-contracts@3.0.1
  - @plurnk/plurnk-agui@3.0.0
  - @plurnk/plurnk-modules@3.0.0
  - @plurnk/plurnk-meta@2.0.2
  - @plurnk/plurnk-schemes@3.0.0
  - @plurnk/plurnk-execs@3.0.0
  - @plurnk/plurnk-mcp@3.0.0
  - @plurnk/plurnk-skills@3.0.0
  - @plurnk/plurnk-schedule@3.0.0
  - @plurnk/plurnk-mimetypes@3.0.0
  - @plurnk/plurnk-parser@3.0.1
  - @plurnk/plurnk-digest@3.0.0
  - @plurnk/plurnk-models@3.0.0
  - @plurnk/plurnk-providers@3.0.0
  - @plurnk/plurnk-hooks@2.0.1
  - @plurnk/plurnk-schemes-http@2.0.1
  - @plurnk/plurnk-execs-sqlite@2.0.1
  - @plurnk/plurnk-execs-common@2.0.1
  - @plurnk/plurnk-agent-skills@2.0.1
  - @plurnk/plurnk-mimetypes-application-ipynb@2.0.1
  - @plurnk/plurnk-execs-jq@2.0.1
  - @plurnk/plurnk-mimetypes-application-json@2.0.1
  - @plurnk/plurnk-mimetypes-application-jsonl@2.0.1
  - @plurnk/plurnk-mimetypes-application-pdf@2.0.1
  - @plurnk/plurnk-mimetypes-application-xml@2.0.1
  - @plurnk/plurnk-mimetypes-audio@2.0.1
  - @plurnk/plurnk-mimetypes-image@2.0.1
  - @plurnk/plurnk-mimetypes-text-csv@2.0.1
  - @plurnk/plurnk-mimetypes-text-diff@2.0.1
  - @plurnk/plurnk-mimetypes-text-dotenv@2.0.1
  - @plurnk/plurnk-mimetypes-text-html@2.0.1
  - @plurnk/plurnk-mimetypes-text-ini@2.0.1
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.1
  - @plurnk/plurnk-mimetypes-text-plain@2.0.1

## 2.0.0

### Major Changes

- Tavily is a separately installed opt-in plugin. Users selecting `tavily-extract`
  must install `@plurnk/plurnk-tavily-plugin` beside the service; it is no longer bundled.
- Move Skills ownership to `@plurnk/plurnk-skills` and reporting to
  `@plurnk/plurnk-digest`. The service no longer exports `Skill`, `/digest`, or
  `/share`. Reporting consumers import the named `Digest` and `Share` exports from
  `@plurnk/plurnk-digest` and supply `openEvidence: EvidenceReader.open`, with
  `EvidenceReader` imported from `@plurnk/plurnk-service/evidence`.

  Rename `PLURNK_SERVICE_SKILLS_FETCH_TIMEOUT_MS` to
  `PLURNK_SKILLS_FETCH_TIMEOUT_MS`, and `PLURNK_SERVICE_REQUIEM_MAX_TOKENS` and
  `PLURNK_SERVICE_REQUIEM_RETRY_MAX_TOKENS` to `PLURNK_DIGEST_REQUIEM_MAX_TOKENS`
  and `PLURNK_DIGEST_REQUIEM_RETRY_MAX_TOKENS`. Retired names are rejected rather
  than maintained as aliases. The CLI's `share` command remains unchanged, and
  existing databases are upgraded in place.
- Establish the coordinated 2.0 baseline and independent package versioning. From
  this release onward, each package follows its own SemVer contract; compatible
  unchanged dependencies no longer force synchronized releases. Library and
  extension dependencies declare compatible ranges, while the service records its
  assembled dependency selection. Exact tested compositions accompany releases.

### Patch Changes

- Updated dependencies
  - @plurnk/plurnk-skills@2.0.0
  - @plurnk/plurnk-digest@2.0.0
  - @plurnk/plurnk-meta@2.0.0
  - @plurnk/plurnk-contracts@2.0.0
  - @plurnk/plurnk-modules@2.0.0
  - @plurnk/plurnk-parser@2.0.0
  - @plurnk/plurnk-agent-skills@2.0.0
  - @plurnk/plurnk-agent-plugins@2.0.0
  - @plurnk/plurnk-models@2.0.0
  - @plurnk/plurnk-mimetypes-application-json@2.0.0
  - @plurnk/plurnk-mimetypes-application-xml@2.0.0
  - @plurnk/plurnk-mimetypes-application-jsonl@2.0.0
  - @plurnk/plurnk-mimetypes-application-ipynb@2.0.0
  - @plurnk/plurnk-mimetypes-application-pdf@2.0.0
  - @plurnk/plurnk-mimetypes-image@2.0.0
  - @plurnk/plurnk-mimetypes-audio@2.0.0
  - @plurnk/plurnk-mimetypes-text-csv@2.0.0
  - @plurnk/plurnk-mimetypes-text-html@2.0.0
  - @plurnk/plurnk-mimetypes-text-markdown@2.0.0
  - @plurnk/plurnk-mimetypes-text-plain@2.0.0
  - @plurnk/plurnk-mimetypes-text-diff@2.0.0
  - @plurnk/plurnk-mimetypes-text-ini@2.0.0
  - @plurnk/plurnk-mimetypes-text-dotenv@2.0.0
  - @plurnk/plurnk-mimetypes@2.0.0
  - @plurnk/plurnk-schemes@2.0.0
  - @plurnk/plurnk-schemes-http@2.0.0
  - @plurnk/plurnk-execs@2.0.0
  - @plurnk/plurnk-execs-common@2.0.0
  - @plurnk/plurnk-mcp@2.0.0
  - @plurnk/plurnk-hooks@2.0.0
  - @plurnk/plurnk-execs-jq@2.0.0
  - @plurnk/plurnk-execs-sqlite@2.0.0
  - @plurnk/plurnk-providers@2.0.0
  - @plurnk/plurnk-a2a@2.0.0
  - @plurnk/plurnk-schedule@2.0.0
  - @plurnk/plurnk-agui@2.0.0
