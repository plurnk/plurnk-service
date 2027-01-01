# Architecture

Plurnk is an agentic operating environment built around a small virtual machine (in the lineage of
Plan 9's mountable URI namespaces, Smalltalk's persistent image, and Emacs's uniform selection
algebra). Three principals — `model` (stochastic reasoning), `client` (humans and external
applications), and `_plurnk` (deterministic schedules, sentinels, and derivations) — share one
workspace address space, statement AST, consent gate, and causal journal, whether or not a filesystem
`project_root` or an active model route is configured. At its exterior boundaries, Plurnk speaks
standard ACPv2, MCPv2, Agent Skills, OAuth 2.1, OpenTelemetry, and CloudEvents 1.0 over SSE (`/notifications`). Package
specifications own behavior; design history lives in Git and Forge issues.

## Specification-first constitution

| Law | Contract |
| --- | --- |
| **Falsification-Fence Law** | `plurnk-service`, `plurnk`, `plurnk-web`, `plurnkbot`, `funishments`, and `plurnk-bench` are adversarial falsification witnesses against the Plurnk Specification (in the lineage of Plan 9, SQLite, RFCs, and TeX's `TRIP` test), never downstream customers appeased with local workarounds. Fix the owning primitive or algebra; never patch a wrapper, smuggle state into synthetic strings, or tack an `if` branch onto an overlay. |
| **Two-Zone Firewall** | Only `plurnk-parser` (RENO, {§reno}) absorbs empirical LLM mess — and only for recurring structural equivalence classes. Everything behind `plurnk-parser` (`plurnk-contracts`, `plurnk-core`, `plurnk-acp`, `plurnk-mcp`, `plurnk-schedule`) is the specification zone: minimal, orthogonal, single-authority, and under unconditional *damnatio memoriae*. |
| **Anti-Bondo Veto** | Never propose "quick workaround now, real primitive later" — even mid-release or mid-benchmark. A held release or paused benchmark costs nothing; a single leaked workaround degrades the specification's interlocking symmetry. |

## The seven virtual-machine claims

| Claim | VM contract | What this forbids |
| --- | --- | --- |
| **1. One shared machine, three principals** | `model` (stochastic reasoning), `client` (human operators and external applications over ACPv2 or `/mcp`, even with no model configured), and `_plurnk` (zero-inference schedules, sentinels, stream settlements, and derivations) share one workspace state machine, statement AST, and SQLite journal (`project_root` optional). | Subsystems, schemes, or UI workflows that assume a local Git repository on disk, wake a `model` turn where deterministic `_plurnk` or `client` dispatch suffices, or drop to shell/browser escape hatches for missing VM semantics. |
| **2. Fixed `mcp` instruction set + RENO (`{§reno}`)** | Built-in verbs, executors, workspace Functionality families, `question`/`storage`, and external MCP servers all dispatch through one fixed `mcp` wire tool (for example, `{"server": "plurnk", "tool": "read", "aside": "inspect entry point", "arguments": {"path": "src/server.py", "range": "1,80"}}`), keeping `tools[]` overhead constant and prefix KV caches stable; RENO deterministically normalizes `"model"`-tier near-misses and reflects canonical syntax back through `toMcpCall` and `ops://` ({§parse-recovery}). | Dynamic `tools[]` mutation across turns, punitive `400` refusals on deterministically normalizable emissions, silent destructive mis-normalizations on mutating verbs, and RENO advisory spam in the packet ({§diagnostic-observation}). |
| **3. Universal URI addressability** | Project files, `workspace:///` storage, `log:///` receipts, `ops://` programs, `exec:///` streams, `session://` peers, `reasoning://` traces, `skill://` and `persona://` trees, `<mcp>:///` resources, and `http(s)://` targets share one URI space; consent gates attach to target URIs and effect classes ({§proposal}). | Unaddressable ephemeral tool outputs, tool-name-only permission gates disconnected from target URIs and effect classes, and opaque subagents hiding transcripts outside the session graph. |
| **4. Model-owned working memory (`{§tokenomics}`)** | Every journal row carries its `log:///` address and `chars/2` curation weight; the model distills `note`s, archives excerpts (`copy`, `move`), and retires stale observations (`kill`) non-destructively while SQLite retains the underlying `log:///` record ({§log-history-projection}, {§log-kill-scope}). | Daemon-initiated context compaction, silent summarization, automatic row folding, or behind-the-scenes eviction that the model did not emit. |
| **5. Pull, not push (`{§teaching-corpus}`)** | Explicit `range`/`pattern` selections return requested slices; unscoped reads and settled streams return bounded previews with total extent; oversized results settle as `413` receipts without mutating the active packet; the operating card and Turn-0 tool index stay minimal while full schemas (`mcp:///`) and manuals (`skill://plurnk/**`) wait until pulled. | Unbounded output floods into the packet, unbudgeted Turn-0 prompt bloat, and repeating Tier-3 reference manuals or defensive workflow lectures in the hot path. |
| **6. Uniform selection algebra** | Every verb shares one `pattern` field across six dialects — literal/glob, `/regex/`, `//xpath`, `$jsonpath`, `~fts5`, and `&symbol` (`&sym`, `&<sym`, `&>sym`) — with identical semantics across every verb and URI scheme. | Per-resource search silos or verb-specific query syntaxes that break uniform `pattern` and `range` semantics. |
| **7. Orthogonality under a teaching budget** | Verbs, URI schemes, mimetype projections, and Functionality families compose multiplicatively while teaching cost grows additively: adding a `scheme`, Tree-sitter `mimetype`, or MCP server immediately composes with every existing verb and pattern dialect. | Ad-hoc single-purpose built-in verbs when an existing verb composed with a URI scheme, mimetype projection, or Functionality family expresses the capability orthogonally. |

## Standards and substrate

```mermaid
flowchart TB
    subgraph FOR["What we build FOR (Agent & Capability Standards)"]
        ACP["ACPv2 Specification<br/>client protocol · session lifecycle"]
        MCP["MCP Specification<br/>tools · resources · prompts · tasks · SEP-2640 skills"]
        SKILLS["Agent Skills Specification<br/>SKILL.md"]
    end

    subgraph DEFEND["What we DEFEND (The Plurnk Virtual Machine)"]
        VM["Universal mcp wire tool + RENO · Statement AST · Curated log · Packet (chars/2)<br/>Session graph (work · fork · wait · send · done · fail)<br/>Proposals · Environment cascade · Extension frameworks"]
    end

    subgraph WITH["What we build WITH (Implementation Substrates)"]
        SUB["@earendil-works/pi-ai · @earendil-works/pi-tui<br/>@agentclientprotocol/sdk · @modelcontextprotocol/sdk<br/>@possumtech/sqlrite · Tree-sitter"]
    end

    subgraph UPON["What we build UPON (Host & Web Bedrock)"]
        BED["POSIX / GNU / Unix (XDG · NO_COLOR · env · man · completions · signals · stdio)<br/>RFC 3986 URIs · RFC 9457 Problems · OAuth 2.1 · JSON Schema · SARIF · OTel · SQLite"]
    end

    FOR <--> DEFEND
    DEFEND --> WITH
    WITH --> UPON
```

1. **Convergence on ACPv2.** Wherever ACPv2 names or structures an agent-client concept (sessions, archiving, deletion, status, titles, cursors, rewind, cancellation, gates, updates, capabilities), `plurnk-contracts`, `plurnk-core`, SQLite, `plurnk-acp`, and clients adopt ACPv2's vocabulary and semantics directly. `ApplicationPort` exists strictly for package dependency direction; `_plurnk/action` holds only workspace and VM operations ACPv2 does not yet define.
2. **Symmetrical standards leadership.** Every `ownerVeto` protocol SDK release (`@agentclientprotocol/sdk`, `@modelcontextprotocol/*`) and emerging open specification (MCP SEP extensions, Agent Skills, OAuth 2.1 / RFC 9728 / workload authorization) is diffed on arrival and adopted symmetrically across client/host and agent/server faces, or tracked immediately as a Forge issue. Single-vendor file conventions (`CLAUDE.md`, `.claude/`, `.cursor/`) are not supported.
3. **Defend the VM's organs; standardize everything else.** One universal `mcp` wire tool paired with Reflective Emission Normalization (RENO, {§reno}), one canonical statement AST, one URI address space, the curated log, the packet, proposals, the environment cascade, and the session graph define the VM. Outside those organs, custom protocols, custom lifecycle nouns, and adapter shims are defects.
4. **One system, multiple standard sources.** Standard files (`SKILL.md`, `mcp.json`, `mcp.d/*.json`), ACP session admission options (`mcpServers`, `additionalDirectories`, `systemPrompt`), the cascading environment, and live workspace mutations feed the same owning contracts without silently rewriting user-global or committed project files.

### Judgment seams: where the VM and exterior standards meet

| Seam | Standard assumption (ACPv2 / MCP) | Plurnk VM reality | Standing resolution |
| --- | --- | --- | --- |
| **Fixed `mcp` wire tool vs. Flat tool-schema injection** | MCP hosts serialize `tools/list` schemas directly into `tools[]`, growing prompt prefixes and invalidating KV caches when servers connect or authenticate. | Built-in verbs, executors, Functionality families, and external MCP servers all dispatch through one fixed `MCP_WIRE_TOOL` (`{ server, tool, aside, arguments }`). | Keep `tools[]` constant across the session; materialize tool summaries and JSON Schemas as pull-on-demand `mcp:///` resources; normalize deterministic model-tier near-misses via Reflective Emission Normalization (RENO, {§reno}) and reflect canonical `mcp` calls through `toMcpCall` and `ops://`, reserving `400` refusals for underdetermined or conflicting shapes ({§parse-recovery}, {§diagnostic-observation}). |
| **Workspace vs. Session** | ACPv2 is session-scoped (`cwd` on `session/new`) without a workspace entity. | A workspace owns shared Functionality (MCP, skills, members, personas, schedules, env) and a multi-session graph. | Bind `cwd` to workspace attachment; keep workspace-wide management in `_plurnk/action` (`list \| discover \| add \| replace \| enable \| disable \| remove`) only where ACPv2 has no native equivalent. |
| **Context curation vs. Append-only chat** | Clients expect an append-only `session/update` stream and harness-side context compaction. | The model curates its own address space (`read`, `edit`, `kill`); bodies live at addressable entry URIs; the daemon never compacts. | Project log operations as `tool_call_update` with `resource_link` references and ignore `compaction_*`. |
| **First-class session graph vs. Opaque subagents** | Subagents are opaque child tasks (`subagent_update`) or `session/fork` clones. | Every `work` / `fork` child is a durable session (`<workspaceId>#<sessionName>`) with its own loops and inbox (`send` / `wait`). | Emit standard `subagent_update` and `session_message` for ACPv2 clients while preserving full session addressability. |
| **Environment cascade vs. Imperative mutation** | Tools often rewrite user-global or project-committed config files directly. | The cascading environment (`.env.defaults` → user → workspace → session) owns choices; standard files are input sources, not persistence targets. | Ingest standard files and ACP admission options into the cascade/workspace without rewriting user-global or committed project files. |
| **Native VM primitives vs. Escape hatches** | Harnesses shell out (`jq`, `nohup`, `curl`) or drive browsers for structured queries, background polling, state inspection, and API auth. | Every resource, stream, schedule, and subsystem is a typed URI under one 14-verb + 6-pattern ISA shared by `model`, `client`, and `_plurnk`. | Reserve executors (`sh`, `js`, `python3`) for Turing-complete compute and host toolchains; complete the owning `scheme`, `mimetype`, or Functionality family when structured semantics are missing. |

## Ecosystem

```mermaid
flowchart LR
    contracts["plurnk-contracts<br/>card + AST + shared wire"] --> parser["plurnk-parser<br/>mcp lowering + statements"] & core
    parser --> core
    meta["plurnk-meta<br/>discovery + teaching"] --> core
    modules["plurnk-modules<br/>module contract"] --> core
    skills["plurnk-agent-skills · plurnk-skills · plurnk-personas<br/>skill:// + persona:// resource trees"] --> core
    providers["plurnk-providers · aliases · models"] --> core
    frameworks["Scheme / exec / mimetype frameworks"] --> core
    mcp["plurnk-mcp<br/>outbound host + /mcp server"] <--> core
    schedule["plurnk-schedule<br/>schedules + obligations"] --> core
    auth["plurnk-auth<br/>OAuth 2.1 authority"] <--> core
    otel["plurnk-otel<br/>OTEL_* traces + metrics"] --> core
    core["plurnk-service<br/>composed daemon (:1066)"]
    core --> acp["plurnk-acp (/acp)"]
    core --> web["plurnk-web (/)"]
    core --> notifications["GET /notifications SSE"]
    acp & web --> clients["CLI · Term · Browser · plurnkbot · IDEs"]
```

## Package ownership

| Contract area | Owner | Normative source |
| --- | --- | --- |
| Session operating card, universal `mcp` wire tool, shared types/wire | `@plurnk/plurnk-contracts` | [`plurnk.md`](./plurnk-contracts/plurnk.md), [`SPEC.md`](./plurnk-contracts/SPEC.md) |
| Interactive slash/schedule/family commands, browser OAuth PKCE, SSE watch/notifications, session UI projection | `@plurnk/plurnk-client-kit` | [`plurnk-client-kit/SPEC.md`](./plurnk-client-kit/SPEC.md) |
| `mcp` tool-call lowering, RENO (`{§reno}`), statement parser, and AST serializer (`{§parse-recovery}`, `{§expression-boundaries}`) | `@plurnk/plurnk-parser` | [`plurnk-parser/SPEC.md`](./plurnk-parser/SPEC.md) |
| Package discovery, knobs, teaching bytes, outbound fetch | `@plurnk/plurnk-meta` | [`plurnk-meta/SPEC.md`](./plurnk-meta/SPEC.md) |
| Agent Skills documents and resource trees | `@plurnk/plurnk-agent-skills` | [`plurnk-agent-skills/SPEC.md`](./plurnk-agent-skills/SPEC.md) |
| Agent Skills workspace management | `@plurnk/plurnk-skills` | [`plurnk-skills/SPEC.md`](./plurnk-skills/SPEC.md) |
| Workspace personas and `persona://` resource trees | `@plurnk/plurnk-personas` | [`plurnk-personas/SPEC.md`](./plurnk-personas/SPEC.md) |
| Provider adaptation, aliases, and model catalog | `@plurnk/plurnk-providers`, `@plurnk/plurnk-aliases`, `@plurnk/plurnk-models` | [`plurnk-providers/SPEC.md`](./plurnk-providers/SPEC.md), [`plurnk-aliases/SPEC.md`](./plurnk-aliases/SPEC.md), [`plurnk-models/SPEC.md`](./plurnk-models/SPEC.md) |
| Scheme framework | `@plurnk/plurnk-schemes` and installed scheme extensions | [`plurnk-schemes/SPEC.md`](./plurnk-schemes/SPEC.md) |
| Executor framework | `@plurnk/plurnk-execs` and installed executor extensions | [`plurnk-execs/SPEC.md`](./plurnk-execs/SPEC.md) |
| Content detection and projection | `@plurnk/plurnk-mimetypes` and installed handler packages | [`plurnk-mimetypes/SPEC.md`](./plurnk-mimetypes/SPEC.md) |
| Persistence, sessions, turns, dispatch | `@plurnk/plurnk-service` | [`plurnk-core/SPEC.md`](./plurnk-core/SPEC.md) |
| Daemon module contract | `@plurnk/plurnk-modules` | [`plurnk-modules/SPEC.md`](./plurnk-modules/SPEC.md) |
| OIDC / OAuth 2.1 resource server | `@plurnk/plurnk-auth` | [`plurnk-auth/SPEC.md`](./plurnk-auth/SPEC.md) |
| External WebSocket/HTTP ACP v2 client protocol | `@plurnk/plurnk-acp` | [`plurnk-acp/SPEC.md`](./plurnk-acp/SPEC.md) |
| MCP host/client and `/mcp` server | `@plurnk/plurnk-mcp` | [`plurnk-mcp/SPEC.md`](./plurnk-mcp/SPEC.md) |
| Durable schedules and obligations | `@plurnk/plurnk-schedule` | [`plurnk-schedule/SPEC.md`](./plurnk-schedule/SPEC.md) |
| OpenTelemetry SDK module | `@plurnk/plurnk-otel` | [`plurnk-otel/SPEC.md`](./plurnk-otel/SPEC.md) |
| Forensic reports, snapshots, and interviews | `@plurnk/plurnk-digest` | [`plurnk-digest/SPEC.md`](./plurnk-digest/SPEC.md) |

Framework packages define extension contracts; first-party `@plurnk/*` extensions implement them; core
composes them without absorbing domain logic. Frameworks never depend on extensions of their kind; the
service manifest owns the default bundled set ({§bundled-set}). Protocol compatibility and version
negotiation belong to the client-interface module publishing each protocol.

### `plurnk-core/src/` organ hierarchy

Runtime imports inside `plurnk-core/src/` flow strictly downward across VM organs (`observe` → `sql` → `config` → `content` → `launch` → `teaching` → `session` → `schemes` → `packet` → `loop` → `evidence` → `server` → `service.ts`):

| Organ directory | Exclusive responsibility |
| --- | --- |
| [`plurnk-core/src/observe`](./plurnk-core/src/observe) | OpenTelemetry API spans, metrics, and GenAI semantic conventions |
| [`plurnk-core/src/sql`](./plurnk-core/src/sql) | SQLite connection types, UDF modules (`content_weight`, `glob_match`, `sha256`), hashing, URI/file addressing, and operation Results |
| [`plurnk-core/src/config`](./plurnk-core/src/config) | Cascading environment, `HostPaths`, `ConfigPolicy`, workspace settings, and project-root policy |
| [`plurnk-core/src/content`](./plurnk-core/src/content) | Line anchors, byte/line selection, pattern edits, FTS/graph search index, and log-body projection |
| [`plurnk-core/src/launch`](./plurnk-core/src/launch) | Public `./launch` shared-daemon readiness helper |
| [`plurnk-core/src/teaching`](./plurnk-core/src/teaching) | Model-facing tool specifications (`CoreOperationTools`, `QuestionTool`, `StorageTool`), `ToolResources`, `PlurnkSkill`, and `FunctionalityManager` |
| [`plurnk-core/src/session`](./plurnk-core/src/session) | Session graph, `fork`, capability scopes, client interactions, proposal policies, and turn/loop records |
| [`plurnk-core/src/schemes`](./plurnk-core/src/schemes) | Internal URI schemes (`file`, `workspace`, `session`, `log`, `exec`, `storage`, `env`, `plurnk`), capability facets, `SchemeRegistry`, and `ExecutorRegistry` |
| [`plurnk-core/src/packet`](./plurnk-core/src/packet) | `PacketBuilder`, log writing, context-fit/pressure/storage gauges, `TurnOps`, and `StoredPacket` |
| [`plurnk-core/src/loop`](./plurnk-core/src/loop) | `Engine`, `LoopDriver`, `TurnRunner`, `Dispatcher`, `ProposalLifecycle`, `StrikeRail`, and provider call orchestration |
| [`plurnk-core/src/evidence`](./plurnk-core/src/evidence) | Public `./evidence` consistent forensic reader consumed by `@plurnk/plurnk-digest` |
| [`plurnk-core/src/server`](./plurnk-core/src/server) | `Daemon`, `HttpListener`, `Functionality` coordinator, `ModuleHost`, endpoints, and service CLI subcommands |

### Project perimeter

| Boundary | Scope | Integration contract |
| --- | --- | --- |
| **Daemon & VM platform** (`plurnk-service`) | Core VM, parser, contracts, protocol modules (`/acp`, `/mcp`, `/notifications`, OAuth 2.1, OTel, schedule, skills, personas), bundled extensions, and forensic digest | First-party monorepo (`@plurnk/*` packages and OCI container image) |
| **Terminal & `stdio` client** (`@plurnk/plurnk`) | One-shot CLI, scrollback-native Plurnk Term (`pi-tui`), POSIX man/completions/desktop installer, and `plurnk acp` `stdio` NDJSON passthrough | First-party repository driving `/acp` over Streamable HTTP, WebSocket, or `AF_UNIX` |
| **Web client** (`@plurnk/plurnk-web`) | Browser and installable PWA workbench mounted at `/` | First-party `DaemonModule` consuming `/acp` and `/notifications` |
| **Messaging & webhook bridge** (`plurnkbot`) | Multi-channel chat and webhook ingress/egress gateway | First-party exterior client driving `/acp` and `/notifications` |
| **Packaging & protocol registries** | `npm` packages, `ghcr.io` OCI images, `install.sh` / distro / Dev Container staging, and declarative ACP / MCP registry manifests (`agent.json`, `server.json`) | First-party release artifacts |
| **Third-party IDEs, editors & switchboards** (Zed, JetBrains, VS Code, Neovim, Emacs, MCP hosts, custom dashboards) | Out of first-party scope: zero bespoke editor plugins, vendor harnesses, or auxiliary UI surfaces | Attach directly to `/acp` (or spawn `plurnk acp` over `stdio`), `/mcp`, and `GET /notifications` |

### Package principles

Robert C. Martin's six component principles govern package placement and dependency direction. A
package's instability is its Plurnk dependencies divided by its Plurnk dependencies plus dependents (`0`
when everything depends on it, `1` when nothing does):

| Principle | Rule |
| --- | --- |
| Reuse/Release Equivalence | Code reused together is released together. |
| Common Closure | Code that changes for the same reason lives in one package. |
| Common Reuse | No consumer depends on code it does not use. |
| Acyclic Dependencies | The package graph has no cycles. |
| Stable Dependencies | A package depends only on packages at least as stable as itself. |
| Stable Abstractions | The more stable a package, the more abstract it is. |

`root:lint` enforces Acyclic and Stable Dependencies across workspace `dependencies` and
`peerDependencies`; the other four govern design review. Published runtime workspaces release in
lockstep under one Changesets `fixed` group while standalone repositories and tools carry independent
SemVer ({§package-release-contract}, {§release-candidate-graph}); `@plurnk/plurnk-service` assembles
the platform product. Declarative mechanisms own the contracts they naturally express —
grammar productions for syntax, JSON Schema for wire shapes, SQL for relational invariants — while
TypeScript owns orchestration and integration without duplicating parser, schema, or database checks.

## Extensibility

Plurnk is extended through typed standard seams, never by altering its VM organs (see
[`plurnk-meta/skills/plurnk/extensibility.md`](./plurnk-meta/skills/plurnk/extensibility.md)):

```mermaid
flowchart TD
    Q{{"Which way does it point?"}}
    Q -->|"X watches plurnk"| H["notifications: GET /notifications SSE or observer module"]
    Q -->|"X drives plurnk"| F["client of a face: ACP, /mcp, or Web"]
    Q -->|"plurnk uses X"| U{{"data or code?"}}
    U -->|data| D["definition: skill, persona, MCP server, member rule, env entry, schedule rule"]
    U -->|code| E["admitted extension (@plurnk/* or PLURNK_SERVICE_EXTENSIONS): exec, scheme, mimetype, provider, module"]
```

| Surface | What it is | Code in the daemon |
| --- | --- | --- |
| Configuration | Cascade settings and definition files: `.env`, `conf.d`, `mcp.json`, `mcp.d`, skill and persona roots | none |
| Definition | A skill, persona, MCP server, member rule, env entry, or schedule rule managed via shared Functionality verbs | none; MCP servers run out-of-process or remotely |
| Notifications | `GET /notifications[/<workspace>[/<session>]]` SSE stream of discrete `DaemonNotification` envelopes (`Last-Event-ID` replay; [guide](./plurnk-core/docs/notifications.md)); sub-turn streaming rides `/acp` and `/mcp` `subscriptions/listen` | none |
| Client | An application or agent driving `/acp`, `/mcp`, or `/` | none |
| Extension | First-party `@plurnk/*` or operator-authorized (`PLURNK_SERVICE_EXTENSIONS`) package of one kind: `exec`, `scheme`, `mimetype`, `provider` | in-process |
| Module | First-party or operator-authorized (`PLURNK_SERVICE_EXTENSIONS`) `DaemonModule` composed statically in the daemon lifecycle as a family, face, or observer | in-process, lifecycle-bound |

A project root never contributes executable daemon code; third-party plugin packages in the daemon's own `node_modules` remain inert unless explicitly listed in host-only `PLURNK_SERVICE_EXTENSIONS` ({§extension-discovery}).

### Vocabulary

| Term | Meaning |
| --- | --- |
| `Workspace` → `Session` → `Loop` → `Turn` → `Op` | Core lifecycle hierarchy ({§lifecycle-terms}); unqualified `run` names no internal entity. Operator, wire, and storage surfaces use ACPv2 or open-standard nouns wherever one exists. |
| `packet`, `curationWeight` / `curationBudget`, `costUsd` | Model-facing address-space projection, model-agnostic `chars/2` curation units ({§tokenomics}), and exact decimal USD accounting string. |
| `extension` / `kind` / `framework` | First-party `@plurnk/*` package declared in `package.json#plurnk` of one `kind` (`exec`, `scheme`, `mimetype`, `provider`), loaded by its owning `framework` (`plurnk-modules` for `DaemonModule`s). Tree-sitter WASM grammar packages declare no `kind`. |
| `family` / `definition` / `runtime` | Shared workspace Functionality manager (`skills`, `personas`, `mcp`, `schedule`, `members`, `env`), one managed datum within it, and an executable `mcp` tool target documented under `mcp:///`. |

## Documentation authority

| Document | Role |
| --- | --- |
| `README.md` | Listener map (`:1066`), quickstart entry points, and repository overview. |
| `ARCHITECTURE.md` / `ASSURANCE.md` / `STANDARDS.md` | The seven VM claims and what each forbids, system boundaries, package ownership, configuration law, state authority, security controls, and upstream standards dispositions. |
| `AGENTS.md` / `MODEL_DOC_STYLE.md` / `CONTRIBUTING.md` | Contributor and agent operating rules, organ-to-contract routing, model-communication tiers, gates, and release procedures. |
| `SPEC.md` (per package) | Normative behavioral contracts anchored by `§tag` headings; code, panels, tests, and guides cite `{§tag}`, verified mechanically by `@plurnk/plurnk-spec-check`. |

`plurnk.md` and model-facing skill/reference pages are runtime surfaces read by models, enforced by `MODEL_DOC_STYLE.md`.

## Configuration authority

**The cascading environment is the only home for a behavioral choice.** Code holds mechanism only:

| Surface | Owns | Litmus test |
| --- | --- | --- |
| [`plurnk.md`](./plurnk-contracts/plurnk.md) & contracts | Session card, wire tool, and AST shapes | Changing it changes the VM contract. |
| Turn 0 | Initial session orientation | Changing it changes what a fresh session is taught. |
| Each package's `.env.defaults` | Limits, timeouts, policies, postures | Changing it changes deployment behavior under the same contract. |

- **Guaranteed floor, zero inline fallbacks:** Each `@plurnk/*` package declares its prefixed keys in `.env.defaults`, assembled beneath operator sources ({§operator-config-precedence}). Code readers carry no fallback literals; unset means disabled or upstream default.
- **Non-fatal repair path:** Invalid settings fail at the owning capability boundary and surface through client/model inspection ({§configuration-repair-path}) without crashing unrelated capabilities.
- **Knobs vs. mechanism:** Deployment levers live in `.env.defaults`; protocol constants and algorithmic invariants stay in code (`scripts/env-surface-policy.mjs` and `scripts/env-surface-mechanism.json`).
- **Narrowing rings and sources:** Narrower scopes (alias, workspace, session, CLI flags) override within outer-ring ceilings. Standard files (`mcp.json`, `SKILL.md`) supply definitions; live workspace mutations persist in SQLite without rewriting user or project files.
- **Three-plane trust & unencumbered solo defaults:** Plurnk separates host compute sandboxing (`1 daemon = 1 OS UID / container`, {§execution-output-identity}), VM capability horizons (`Principal ⊓ Workspace ⊓ Session`, {§session-capability-scope}), and principal identity & outbound delegation ({§credential-authority}, {§workload-identity}, {§oauth-continuation}). Unauthenticated local installs (`PLURNK_AUTH_ISSUER` empty, `seam.credentials.face() === null`) admit loopback requests as `acp://operator` ({§http-host}) with zero ceremony or single-user friction; when `plurnk-auth` is active ({§auth-oauth}, {§auth-wag}), prompts, capability-bounded proposal approvals, and user-delegated outbound MCP hops bind strictly to the invoking verified `subject` with zero cross-user ambient authority ({§acp-http-authorization}). JSON Schema validates external wire inputs; SQLite `STRICT` tables and foreign keys enforce persisted invariants ({§db-migrations}).

## Runtime composition and turn flow

`@plurnk/plurnk-service` runs as a single process loading extensions and `DaemonModule`s in-process ({§module-lifecycle}, {§module-seam-slices}), while thin clients own presentation and interactive user consent:

```mermaid
sequenceDiagram
    participant Client
    participant ACP as ACP
    participant Core
    participant Store as SQLite
    participant Provider
    participant Parser
    participant Owner as Operation owner

    Client->>ACP: user prompt
    ACP->>Core: ApplicationPort call
    Core->>Store: persist input and loop state
    Core->>Provider: rendered packet ({§packet-assembly})
    Provider-->>Core: normalized response + usage
    Core->>Parser: lower mcp calls + assistant prose
    Parser-->>Core: statements or diagnostics ({§turn-source-resources})
    loop dispatched statements
        Core->>Owner: execute via owning seam
        Owner-->>Core: operation result ({§operation-results})
        Core->>Store: commit result and evidence
    end
    Core->>Store: commit turn and loop state ({§emission-history})
    Core-->>ACP: lifecycle, proposal/question, result, and terminal events
    ACP-->>Client: protocol projection
```

Proposals and interactive `question` calls route through the session's durable owner ({§session-ownership}) independently of transient client connections. External executions (`sh`, `js`, `python3`, async streams) resolve `200 started` ({§exec-target-routing}), stream into `<scheme>:///<id>` channels ({§exec-stream}, {§execution-output-identity}), and deliver settled output on a subsequent turn ({§exec-lifetime}). Gating follows effect class: `read` and `pure` run directly, while `host` effects (subprocesses, file writes, mutating outbound HTTP/MCP calls, {§http-manifest}) propose (`202`) under review policy ({§proposal}). Workspace Functionality mutations settle synchronously under an exclusive workspace gate ({§functionality-model-projection}).

## State authority and lifetime

| State | Authority and lifetime |
| --- | --- |
| Workspaces, sessions, loops, turns, journal | Durable SQLite records under WAL durability ({§db-durability}, {§workspace-horizon}, {§session-external-reference}); `kill` changes packet visibility without deleting underlying `log:///` events ({§log-history-projection}, {§log-kill-scope}). |
| Messages, operations, proposals, turn sources | Committed to SQLite before dispatch or settlement ({§message-arrival}, {§turn-source-resources}, {§proposal}); pending human `review` proposals and `question` interactions survive restarts ({§session-ownership}). |
| Provider requests, usage, and retained payloads | One immutable accounting row per physical request ({§tokenomics}, {§provider-request-accounting}); packet compositions and raw payloads expire under `PLURNK_SERVICE_RETAIN_*` ({§content-store}). |
| Content bodies, stream segments, indexes | Interned and reference-counted by SHA-256 across channels, messages, and retained packets ({§content-store}, {§stream}). |
| Project files and Git working tree | Filesystem-authoritative with collaborative `/acp/<workspaceId>/files` access ({§workspace-files}), revision-checked `edit` commits ({§file-snapshot-revision}), and physical quota tracking ({§storage-quota}). Excluded from SQLite backups. |
| Configuration, schedules, and secrets | Cascade floor from `.env.defaults` ({§operator-config-precedence}); session model selection and workspace definitions in SQLite ({§session-model-selection}, {§functionality-coordinator}); schedules rearm on boot ({§schedule-residency}, {§schedule-delivery}); service secrets and MCP OAuth grants persist encrypted on disk outside `plurnk.db` ({§oauth-continuation}). |
| Active drains, streams, residency, client ops | Process-local actors, HTTP mounts, and warm workspace caches ({§session-loop-lifecycle}, {§module-contract}, {§module-workspace-residency}, {§connection-lifecycle}, {§methods}, {§machine-processes}); startup recovery settles interrupted work without fabricating unobserved results ({§session-causal-admission}, {§operation-results}). |
| Forensic digests and restorable backups | `plurnk-service share` exports retained evidence snapshots ({§share}, {§share-packet-names}); `VACUUM INTO` creates restorable SQLite backups ([`INSTALL.md`](./plurnk-core/INSTALL.md#backup-and-restore)). |
