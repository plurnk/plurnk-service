# plurnk-execs — Specification

Author contract for `@plurnk/plurnk-execs-*` runtime packages. Core consumes the framework; executor extensions implement it.

## §executor-role Role, ownership, and module slice

An executor owns one declared runtime-specific invocation shape, its mapping from that invocation body and realized target to work, declared output channels, environment availability, and effect classification. The consumer owns dispatch, invocation-shape enforcement and target realization, proposal policy, storage, subscriptions, deadlines, polling, cancellation delivery, packet projection, and all reads of stored output.

```mermaid
flowchart LR
    Manifest["package runtime declarations"] --> Discover["framework discovery"]
    Discover --> Registry["runtime-tag registry"]
    Registry --> Probe["consumer instantiates and probes each tag"]
    Request["mcp tool call with runtime tag"] --> Effect["executor effect fact"]
    Effect --> Admission["consumer proposal policy"]
    Admission --> Stream["consumer creates exec-addressed stream"]
    Stream --> Run["executor run with consumer sinks"]
    Run --> Channels["stored output channels"]
    Channels --> Packet["consumer observation and READ/FIND"]
```

- **Consumer composition:**
  1. Discovers declared tags, instantiates and probes each tag, and caches the verdict.
  2. Arbitrates each admitted, available tag in the scheme namespace and binds any declared resource facet.
  3. Resolves the invocation runtime to exactly one tag and obtains its effect fact.
  4. Applies proposal policy, creates the stream entry, and supplies sinks plus cancellation.
  5. Validates the terminal result and closes every declared channel and subscription coherently.
  6. Projects stream observations and later reads without calling back into the executor.
- **Module slice:** A host binds to `Executor` (the contract `BaseExecutor` implements), not to the class. A daemon module contributes runtimes as `RuntimeRegistration`s: a namespace owner, the runtime declaration ({§executor-discovery}), the executor (with optional `forContext(workspaceId, sessionId, writer?)` when a module or core runtime binds caller context on invocations), its availability, and an optional scheme facet ({§resource-tree-scheme}). The host arbitrates the namespace ({§core-extension-composition}) and publishes each registration ({§module-seam-slices}).
- **Forbidden in executor extensions:** Direct database, subscription, packet, or wake access; imports from `@plurnk/plurnk-service/*`; mutation of `ExecArgs` or state retained across runs; output through `console.*` instead of declared channels; writes or state transitions for undeclared channels; ignoring `args.signal` at a cancellable boundary; a process or network mechanism unrelated to the executor's declared runtime domain.

## §executor-contract Author surface, sinks, argv, and channels

```ts
abstract class BaseExecutor {
    readonly runtime: string;
    readonly glyph: string;

    abstract get channels(): Readonly<Record<string, ChannelDecl>>;
    get defaultChannel(): string;
    prepare(input: ExecInput): Promise<ExecPreparation>;
    abstract run(args: ExecArgs): Promise<ExecResult>;
    probe(signal?: AbortSignal): Promise<RuntimeAvailability>;
    effect(target: string | null): Effect;
    toolRegistry?(): RuntimeToolRegistry;
}
```

- `ExecArgs` carries **no Session identity**: an executor is a session-agnostic capability. A runtime whose behavior depends on a workspace is published per workspace by its module ({§functionality-model-projection}). The framework constructs one executor per matched runtime tag with `{ runtime, glyph }`. The derived addressable runtime scheme retains `glyph` for client discovery ({§resource-tree-scheme}); runtime aliases remain excluded from scheme model-teaching because the execution invocation directory owns that hot-path surface.

| `ExecArgs` field | Contract |
| --- | --- |
| `runtime` | The matched tag. |
| `body` | The authored invocation body, interpreted according to the runtime's invocation declaration. |
| `cwd` | Consumer-selected project working directory, or `null` for a runtime that has none. |
| `target` | Consumer-realized optional execution target. Its representation and role come from the invocation declaration. |
| `env` | Exact child environment when supplied. A subprocess must use it instead of reconstructing host policy. |
| `signal` | Consumer cancellation. Every executor must honor it at each cancellable boundary. |
| `write(channel, chunk, mimetype?)` | Append to a declared channel. An optional mimetype replaces that channel's per-call output type. |
| `setState(channel, state)` | Move a declared channel from `active` to terminal `closed` or `errored`. |
| `emit(notice)` | Publish a transient, nonterminal Notice. |
| `interact(request, signal?)` | Await one contracts-owned client interaction ({§provider-request-accounting}). An optional signal narrows, never replaces, the execution's cancellation scope. Core owns identity, pending-state durability, client presentation, and settlement; the executor owns the request and returned payload's meaning. |
| `entry?(path, content, opts)` | Optionally request consumer-owned entry materialization and receive its canonical model-facing address ({§executor-output-address}). |

- **Preparation:** Optional `prepare(input)` receives `runtime`, `body`, logical `target`, and default `cwd` before effect admission or source acquisition. Validates inputs without executing the program and returns `200` with a concrete `cwd` or `null`, or one universal failure. `run()` receives prepared `cwd`, realized `target`, and unchanged `body`.
- **`tokenizeArgv`:** Splits a command line into argv by shell quoting alone. Plain words split on whitespace; quoted multi-word and quoted empty arguments stay whole; escapes are honoured; nothing is expanded (no variables, command substitution, or metacharacters); unterminated quoting is refused as `CommandSyntaxError`.
- **Channels:** The executor declares every channel it may write (`ChannelDecl: { mimetype, defaultState? }`). `defaultChannel` is the fragmentless READ channel and defaults to the first declared channel. Subprocess executors declare `stdout` and `stderr` (`stdout` first); logical runtimes commonly declare `results`. Incremental vs atomic publication derives from the channel's mimetype ({§exec-stream}). Generated JSON values use `renderJsonResult` ({§operation-results}) so a top-level result array has one addressable item per physical line.

## §executor-results Results, failures, notices, effect, and availability probe

- **Terminal results:** `run()` resolves one terminal channel-producer result (`ExecResult`, with optional subprocess `exitCode`). Nonterminal statuses and consumer-owned projection fields are invalid. A result with `status >= 400` carries one RFC 9457 Problem with matching status, leaving affected channels `errored`. Rejection by an aborted signal reason or `AbortError` is cancellation; other throws and invalid results become durable contract failures.
- **Invocation Problems:** `invalid-command` (`400`) when a command could not be parsed (detail includes a bounded cause). Third-party diagnostic text entering a Problem is bounded with `ErrorDetail` and `PLURNK_EXECS_ERROR_DETAIL_LIMIT` (default `512`). Missing or invalid configuration is `invalid-configuration`.
- **Page receipt:** When a tool result is a JSON array — or a JSON object containing one top-level array property — whose array length equals the requested page size or the tool schema's default (`per_page`, `page_size`, `pageSize`, `page_limit`, `pageLimit`, `max_results`, `maxResults`, `limit`, first match), the result carries `page: { size, returned }` ({§exec-stream}). A shorter or longer array, an object with zero or multiple top-level array properties, another JSON value, or a call with no page size carries nothing.
- **Subprocess exit code:** A subprocess that exits resolves `200` with its integer `exitCode` (zero or non-zero), closes its channels, and carries no Problem. A subprocess that did not run to an exit is a failure: `spawn-failed` when it could not start, `cancelled` under the consumer's abort ({§executor-subprocess}), and `terminated-by-signal` when an unsent signal ended it (with `signal` name and `exitCode: -1`).
- **Notices:** `emit` is only for transient progress or nonterminal observations; runtime-neutral Notice types are re-exported from `@plurnk/plurnk-contracts`.
- **Effect (`effect(target)`):** Pure, synchronous, cheap, and target-classified (`"host" | "read" | "pure"`), called once before proposal policy. Unknown or unclassifiable work defaults to `host` (human proposal gate); `read` and `pure` are automatically accepted. After acceptance, external execution uses the background stream path ({§exec-stream}).
- **Availability (`probe(signal?)`):** Reports `{ available: boolean, detail?: string }` per runtime tag at boot under a per-probe timeout (`{ available: true }` default). Probe rejection, timeout, or typed `ConfigurationError` during loading/construction/probing marks only that tag unavailable without publishing an executable or output scheme ({§operator-config-workspace-settings}).

## §executor-output-address Execution output addressing and optional materialization

Every execution claims a workspace stream under `exec:///<tag>/<id>` with the executor's declared channels and default channel:

| Output | Model-facing address |
| --- | --- |
| Workspace execution stream | `exec:///<tag>/<id>#<channel>` |
| Fragmentless read | `exec:///<tag>/<id>` $\to$ the declared default channel |
| Example subprocess stdout / structured result | `exec:///sh/ab3d5678#stdout`, `exec:///mcp/c2d45678#results` |

- `publishedChannel` selects one declared channel for automatic stream observations; absent/null selects all channels. Non-published channels remain READ-addressable ({§exec-stream}, {§resource-tree-scheme}).
- **`entry(path, content, { mimetype?, name? })` sink:** Consumer-implemented materialization returning the canonical address of an ordinary resource:
  - **Absolute resource URL:** Materialize or update that resource through its scheme owner.
  - **`path: null`:** Publish beneath this invocation's output address in `resources/`. Preserve `name` as one URI-encoded component; otherwise allocate an 8-character hex identifier. Duplicate names receive a hash suffix and never overwrite another publication. The returned address is workspace-stable and carries no Session selector.
  - **Content:** String content + mimetype preserves source layout; `Uint8Array` + mimetype retains raw bytes; `content: null` acquires bytes from an absolute HTTP(S) URL.

## §executor-discovery Discovery, declarations, invocation, tool registries, and documents

`discover(options?)` scans admitted `@plurnk/*` and `PLURNK_SERVICE_EXTENSIONS` packages under `node_modules` for `plurnk.kind === "exec"`, returning `{ registry, packageAttributions, disabled }` ({§extension-discovery}). Unadmitted non-`@plurnk/*` packages are ignored without reading or importing code. Tag collisions across packages fail hard naming both packages.

| Package state | Effective policy and probe | Runtime result |
| --- | --- | --- |
| Absent | Any configuration | Not discovered, registered, advertised, or dispatchable. |
| Installed | Tag disabled in any policy layer | Listed in `Discovery.disabled`; not registered or advertised. |
| Installed | Tag admitted; probe unavailable | Registered as unavailable; not advertised or dispatchable. |
| Installed | Tag admitted; probe available | Registered, advertised through `availableRuntimes()`, dispatchable. |

- **Runtime declaration (`RuntimeDecl`):** Closed to `name` (`[a-z][a-z0-9+._-]*`, excluding reserved `only`), `glyph` (optional), `summary` (required one-line description or `{ from: "tools", description?: string }`), `invocation` (required), `details` (optional supplemental Markdown; `docs/<tag>.md` wins over inline and strips leading `# <tag>`), and `packageName`.
- **Dynamic declarations (`plurnk.runtimesModule`):** Exported subpath whose `runtimes` or default export returns `RuntimeDecl[] | Promise<RuntimeDecl[]>`. Static `runtimes[]` wins when both are present. Imported only for admitted exec packages; unadmitted non-`@plurnk/*` packages execute no code.
- **Invocation contract (`RuntimeInvocation`):**
  - `body`: `{ role: string, required: boolean, mimetype?: string }` (malformed body media type counts as an expression-boundary repair under {§expression-boundaries}).
  - `target` (optional): `{ role: string, required: boolean, kind: "literal" | "path" | "resource" | "script" }` ({§op-shapes}).
  - `exclusive?: true`: body and target are mutually exclusive (requires `target`). Every execution must supply at least a body or target.
  - Exactly one of `example` (`{ body?, target? }`), `signature` (`string`), or `inputSchema` (JSON Schema object) is required.
  - **Blank invocation:** A refusal of an absent required body/target (or neither supplied) carries in `recovery` the invocation's compact tool entry (`` `<tool>` `<json-preview>` ``, or every enabled target's entry for a registry runtime) ({§functionality-coordinator}).
- **Tool registry (`toolRegistry(workspaceId?)`):** Returns `{ tools: readonly { target, summary, invocation, details?, definition?, traits? }[] }`. Each entry has a required `literal` target and nonempty one-line summary. Replaces the generic invocation for model presentation and admission (empty set exposes and admits no target). If `definition` is present, it must be supplied for every tool or none, and renders as an on-demand sibling `.json` catalog `{"tools":[...definitions]}`.
- **Tool documents and schema previews:**
  - General runtime: H2 `Summary` and `Invocation` sections with compact tool-name and JSON-preview entry.
  - Exact registry: H2 `Tools` with one `` `<tool>` `<json-preview>` — <note> `` paragraph per tool.
  - Schema-backed invocation: links from its note (`Schema: ...`) to a `.json` child document containing full description and original `inputSchema` (always on single-tool runtimes, and on multi-tool pull-tier runtime pages whenever `inputSchema` constraints, extra multi-paragraph tool details, or truncated parameter descriptions are elided). The preview skeleton emits explicitly required top-level fields plus the first `anyOf`/`oneOf` branch's required fields (`""`, `0` or numeric `default`/clamped bound, `false`, `[]`, `{}`, `null`, `const`, or first `enum` value). The note omits unconstrained scalar fields already shown in the preview skeleton, renders alternative `anyOf`/`oneOf` required branches (`or name: type`), and summarizes 2–12 string enum choices (`"a"|"b"|…`), numeric bounds (`[min..max]`, `[>=min]`, `[>min]`, `[<=max]`, `[<max]`, `[>min..max]`, `[min..<max]`, eliding IEEE-754 safe-integer sentinels) including on constrained required numeric fields, one-level nested object/array shapes (up to 4 union branches and 6 fields per branch, `… +N opt`), up to 16 optional top-level properties (`name?: type`, `… +N opt`), and explicit scalar `default` literals (`= <json>`, for `number`, `integer`, `boolean`, `null`, and single-line `string` defaults of at most 32 characters) on optional properties. When parameter description projection is enabled (`propertyDescriptionChars > 0`), non-trivial property descriptions (omitting descriptions that merely restate the property identifier) render as ``- `<param>`: <description>`` sub-bullets (including `<parent>.<field>` / `<parent>[].<field>` for one-level structured objects and object arrays) bounded to `propertyDescriptionChars` Unicode code points (`…` on truncation).

## §executor-policy Subtractive runtime policy, spawn account, and default inventory

| Variable / API | Enforced effect |
| --- | --- |
| `PLURNK_EXECS_<TAG>=0` or `false` | Remove that tag (case-insensitive key match). |
| `PLURNK_EXECS_ONLY=<list>` | When present, remove every unlisted tag; empty removes all (`only` is reserved). |
| `Policy.isKey(key)` / `Policy.enabledAcross(tag, layers)` | Admit only `ONLY` or a canonical runtime-tag suffix; keep tag iff enabled in every layer. |
| `PLURNK_EXECS_PIPE_DRAIN_MS` | Post-exit pipe-drain grace in milliseconds (default `50`, `pipe_drain_ms` reserved in `RuntimeTag`) once `-pid` exits or is reaped while a detached session outside `-pid` still holds inherited `stdout`/`stderr` pipe FDs open ({§executor-subprocess}). |
| `PLURNK_EXECS_SPAWN_USER` | Account each subprocess runtime's child and availability probe runs as: account name resolved once via `getent passwd`, or `uid[:gid]` as written; unset uses the daemon's own account. Sets child `HOME`, `USER`, and `LOGNAME` for named accounts. Unresolvable account fails as `invalid-configuration` (`names no account on this host` or `was not resolved`). |
| `PLURNK_EXECS_LAUNCHER` | Optional host-only argv prefix (`tokenizeArgv`, no shell expansion; `launcher` reserved in `RuntimeTag`) prepended to every subprocess runtime availability probe (`probe()`, `Shell.version()`) and execution (`run()`), read strictly from the daemon's host environment so per-statement `env` cannot alter confinement. Inherits resolved `cwd`, `SpawnAccounts`, and detached process-group (`-pid`) cancellation (`bwrap` wrappers pass `--die-with-parent` without `--new-session`, and bind `PLURNK_SERVICE_EXEC_SCRATCH` when `/tmp` is private); malformed quoting fails with `ConfigurationError("PLURNK_EXECS_LAUNCHER")`. |
| Default installed inventory (`@plurnk/plurnk-execs-common`) | Declares `sh`, `js`, `python3` (`effect: "host"`, channels `stdout`, `stderr` with `text/stream`). |

## §executor-subprocess Subprocess routing, shell resolution, and cancellation

`SubprocessExecutor` translates a runtime, body, and optional target into `SpawnArgs { cmd, args, useShell, stdin? }`:

| Runtime | No-target spawn | File target (`target` is program, `body` tokenized via `tokenizeArgv` into argv) |
| --- | --- | --- |
| `sh` | `<shell> -c <body>`, where `<shell>` is `$SHELL` if an absolute executable path, else `/bin/sh`, resolved once per daemon process and named with its `--version` in the `sh` summary (`Run shell commands or scripts in the workspace with <name> (v<ver>).`, or without `(v<ver>)` when `--version` reports none). | `<shell> <target> ...argv` |
| `js` | `node -e <body>` | `node <target> ...argv` |
| `python3` | `python3 -c <body>` | `python3 <target> ...argv` |
| Other default-base | `<runtime> -c <body>` | `<runtime> <target> ...argv` |

- **Cancellation and orphaned-pipe settlement:** Executors know only the supplied `AbortSignal` ({§exec-stream}). Subprocess cancellation signals the process group: a caller-supplied kill code is delivered once; ordinary cancellation uses `SIGHUP`; housekeeping / explicit stream termination escalates to `SIGKILL` onto `-pid` after the consumer-provided grace period. When the direct child exits (naturally or under abort), once `-pid` has no live members (`ESRCH`) and `PLURNK_EXECS_PIPE_DRAIN_MS` elapses without `close` firing (or after grace-period `SIGKILL` + `PLURNK_EXECS_PIPE_DRAIN_MS`), `SubprocessExecutor` drains readable pipe buffers, destroys `stdout` and `stderr` without signalling detached sessions outside `-pid`, and settles with the child's exit status or cancellation result.
