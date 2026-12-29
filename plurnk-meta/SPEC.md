# plurnk-meta — Specification

Contract for facts shared across the open plurnk packages: published teaching sources, installed extension discovery, environment readers, redaction-first spans, and ambient HTTP transport.

## §teaching-corpus 1. Published Teaching Sources and Skill Boundary

The package owns the authored defaults and exact membership below. Consumers own admission, runtime projection, and model-facing placement; every teaching source, tool summary/schema, and `docs/*.md` obeys `MODEL_DOC_STYLE.md` (progressive disclosure, no pink elephants, mechanism over advice, universal example idioms, one owner per claim, knobs by name, no contract tags on a page).

| Source | Membership | Meta-owned content | Core read boundary |
| --- | --- | --- | --- |
| `docs/session.md` | Required | Session hierarchy, entries, delegation, lifecycle, and messaging | Pull-doc materialization {§tools-resource-materialization} |
| `docs/pattern.md` | Required | Operation-neutral pattern selection and literal source editing | Pull-doc materialization independent of schemes |
| `skills/plurnk/SKILL.md` | Required | Standard Plurnk skill entry and chapter directory | Service-provided skill {§tools-resource-materialization} |
| `skills/plurnk/extensibility.md` | Required | How integrations and extensions reach the model, and each kind's contract | Skill chapter (`skill://plurnk/configuration/extensibility.md`) {§tools-resource-materialization} |

- **Exact membership**: Each source is read only at its consuming boundary; missing required sources or read errors fail that boundary with the original cause. Consumers resolve exported membership without scanning `docs/` or inferring capabilities from filenames.
- **Scheme-bound vs language docs**: Exported documents declare their source and optional owning scheme. Extension `documentation` is manifest-owned and serves as fallback only when meta owns no document of that name.
- **Skill composition boundary**: Meta authors `skills/plurnk/SKILL.md`; Core composes its resource tree from package-owned references and generated resources ({§tools-resource-materialization}) and exposes it through the `skills` Functionality family ({§skills-module}) without copying skills into universal roots or invoking an installer.

## §extension-discovery 2. Installed Extension Discovery and Kinds

Enumeration (`Meta.packageDirs`) is symlink-aware across Node's ancestor resolution chain; the nearest package with a given name wins, and `Meta.resolvedPackageDirs` narrows extension scans to first-party `@plurnk/*` packages plus exact third-party npm package names authorized in host-only `PLURNK_SERVICE_EXTENSIONS` (`Meta.allowedExtensions`, default empty; wildcards and relative paths fail closed with `ConfigurationError`).

| Surface | Contract |
| --- | --- |
| Layer ownership | `plurnk-meta` owns Node package enumeration, `@plurnk/*` + `PLURNK_SERVICE_EXTENSIONS` package admission (`Meta.isAdmittedExtensionPackage`), operator extension inspection (`Meta.inspectConfiguredExtensions`), package import resolution (`Meta.importPackage` / `Meta.importPackageFromDir`), exact `kind` identity, and attribution normalization. Each kind's framework owns kind-field validation, deterministic ordering/collisions, and code loading. The composed host arbitrates cross-kind collisions. |
| `plurnk.kind` values | `"exec"` (`runtimes[]` or `runtimesModule`), `"mimetype"` (`handlers[]`), `"module"` (optional `export` subpath defaulting to `"./module"`), `"provider"` (singular `name`), `"scheme"` (`schemes[]` or singular `name` shorthand). |
| Manifest read (`Meta.readManifest(dir, kind?)`) | Reads `package.json#plurnk` for `@plurnk/*` packages and packages listed in `PLURNK_SERVICE_EXTENSIONS` (`packageName` = npm `name`). Returns `null` for missing/malformed manifests, non-objects, unadmitted or unnamed packages, absent declarations, or other kinds; propagates `AbortSignal` aborts. |
| Attribution (`plurnk.attribution` / `attributions(context)`) | Static `plurnk.attribution` (`string \| string[] \| null`) and optional synchronous runtime `attributions({ workspaceId, sessionId, primarySessionId, loop, turn, attempt })` normalize via `Meta.normalizeAttribution` / `Meta.runtimeAttribution` into readonly ordered lists (`packageAttributions`). Tags starting with `@plurnk/` are reserved to `@plurnk/*` packages; malformed declarations or thrown functions fail at the package boundary. The host flattens, deduplicates, and sorts tags as an opaque folksonomy. |

## §env-knob 3. Environment Knobs, Resource Projection, and Error Detail

`Knob` reads a declared key by name from the system environment or an explicitly supplied authoritative environment (never falling through to `process.env` or mutating either environment, and accepting no code fallback).

| Surface | Contract |
| --- | --- |
| `Knob` readers | `text`, `list`, `flag` (`0` or `1`), `choice` (vocabulary member), `percent` (`80%` $\to$ `0.8`), `integer(name, floor)` (safe integer $\ge$ floor; floor bounds operator input and is never a fallback), `family(prefix)` (every `<prefix><alias>` with non-empty value in alias order; empty value turns member off). Unset keys are internal errors (broken floor); invalid operator values raise `ConfigurationError` naming `key` ({§configuration-repair-path}). |
| `ConfigurationError` identity | Available at `@plurnk/plurnk-meta/configuration-error`. `instanceof ConfigurationError` recognizes any `Error` named `ConfigurationError` with a string `key` across duplicate package copies. |
| `ResourceEnvironment` | Reads `PLURNK_<FAMILY>_<alias>=<definition>` (`_` decodes to `-`; validated against family grammar or `[a-z][a-z0-9-]*`, preserving case and Unicode without folding into uppercase controls), `PLURNK_<FAMILY>_ENABLED=0\|1\|opt-in`, `PLURNK_<FAMILY>_<alias>_ENABLED=0\|1\|opt-in`, and declared family controls. Exposes `posture(alias)` (`FunctionalityPosture`: `"active" \| "opt-in" \| "disabled"`, with per-alias `<alias>_ENABLED` overriding family `ENABLED`) and `enabled(alias)` (`posture(alias) === "active"`). Empty/whitespace-only definitions are invalid even when disabled; `<alias>_ENABLED=0` or `opt-in` suppresses default activation without hiding the definition. |
| `ErrorDetail(knob)` | Binds `preview(value)` and `limit(environment?)` to a package's `*_ERROR_DETAIL_LIMIT` knob via `Knob`: truncates messages to at most that many characters with `...`, crashing by knob name if unset or invalid. |

## §observed-span 4. Redaction-First Spans and W3C Trace Context

`observed(tracer, name, attributes, fn, options?)` and its synchronous twin wrap one span around `fn` on the caller's tracer: attributes admit strings (capped at 300 characters), numbers, and booleans and drop everything else; a thrown error marks the span `ERROR` and records only `error.type` (the error's class name, never its message). `W3cTraceContextPropagator`, `activeTraceContext(ctx?)`, `spanContextFromCarrier(carrier)`, and `withRemoteTraceParent(carrier, fn)` implement W3C Trace Context Level 1 (`traceparent` / `tracestate`) extraction and injection on the OpenTelemetry API alone.

## §ambient-http-transport 5. Ambient Proxy, CA Transport, and Public URL Guard

`outboundFetch(input, init?)` and `syncAmbientHttp(env?)` apply the OS system CA store (`tls.getCACertificates("system")`, disabled when `NODE_USE_SYSTEM_CA=0`), extra CAs (`NODE_EXTRA_CA_CERTS`), and ambient proxy settings (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, and lowercase spellings) from the shell or `$XDG_CONFIG_HOME/plurnk/.env` to Node's OpenSSL root store, global HTTP/HTTPS agents, and global `fetch` dispatcher, leaving proxy dispatchers untouched when no proxy is set. `limitResponseBytes(response, maximumBytes, fallbackUrl?)` wraps decoded `Response.body` streams with a deterministic byte ceiling (`-1` unbounded; overflow errors the stream with `ResponseTooLargeError` preserving `response.url`).

`isPublicAddress(ip)`, `isPublicUrl(raw, { protocols? })`, `createPublicLookup(resolver?)`, `outboundWebSocket(url, { publicOnly?, headers? })`, `shouldUseAmbientProxy(rawUrl, env?)`, `parseHostPatterns(raw, envKey)`, `matchesHostPatterns(rawUrl, patterns)`, and `GuardBlockedError` supply the shared SSRF and host-allowlist guard across outbound HTTP, WebSocket, Providers, MCP, and Skills transports: rejecting credentials in URL userinfo, `localhost` / `*.localhost`, non-global or RFC-reserved IPv4/IPv6/IPv4-mapped ranges (`0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, multicast/reserved, ULA, link-local), and any hostname whose DNS `A`/`AAAA` resolution contains a non-public address, while forwarding optional opening-handshake `headers` on `outboundWebSocket` (merging duplicate header names with `", "`). When `outboundFetch` or `outboundWebSocket` runs with `publicOnly: true` on a non-proxied target, `createPublicLookup()` re-verifies every resolved IP at socket dial time before TCP connect, closing DNS-rebinding TOCTOU windows while preserving TLS SNI and hostname verification.
