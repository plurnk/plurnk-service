# Plurnk: An Agentic Virtual Machine

## Abstract

Language models have outpaced the paradigms for using them. Most agent harnesses treat a language model as a subroutine inside an append-only chat loop: the harness sends a transcript, executes one tool call, appends the raw output, and summarizes or truncates history behind the model's back when the window fills. Plurnk inverts that arrangement. It provides a small virtual machine — one universal `mcp` wire tool paired with Reflective Emission Normalization (RENO), one URI address space in which the model's own past can be named, model-owned working memory, demand-paged results, one selection algebra, and orthogonal parts whose capabilities multiply under a strict teaching budget — operated jointly by stochastic models, human clients, and deterministic schedules. At its exterior boundaries, that contrarian interior pairs directly with open ecosystem standards (ACP v2, MCP v2, Agent Skills, OAuth 2.1, and OpenTelemetry). Watch the user, and Plurnk looks like an ordinary terminal or browser agent. Watch the model, and it looks like nothing else.

## 1. The inversion: one shared machine, three principals

An agentic system cannot remain a chat transcript bolted onto legacy shell pipelines and captive browser DOMs; it is an **agentic operating environment** whose address space, instruction set, memory, consent gate, and scheduler are co-designed for three first-class principals inhabiting the same workspace state machine, statement AST, and SQLite journal:

| Principal | Role |
|---|---|
| `model` | Stochastic reasoning: spends tokens and attention only where ambiguity, synthesis, and judgment live. |
| `client` | Human operators and external applications driving the workspace directly over ACP v2 (`@plurnk/plurnk` CLI and Term, `@plurnk/plurnk-web`, IDEs) or `/mcp`, even with no model configured. |
| `_plurnk` | Deterministic kernel schedules, sentinels, stream settlements, and structural derivations executing at zero inference cost through the same statement AST, waking a `model` turn only when intelligence is warranted. |

A workspace need not wrap a Git checkout on disk (`project_root` is optional): code repositories, research dossiers, operational playbooks, and recurring obligations are simply different populations of the same entries, sessions, skills, personas, MCP mounts, and schedules. In the lineage of Plan 9's mountable URI namespaces, Smalltalk's persistent image, and Emacs's uniform selection algebra, storage, processes, and history obey one set of laws.

**What this forbids:** Designing any subsystem, scheme, or workflow that assumes a local Git repository, requires a model turn where deterministic `_plurnk` or `client` dispatch suffices, or forces agents into shell/browser escape hatches to compensate for missing VM semantics.

## 2. The interior (six claims)

### 2.1 The native instruction set and Reflective Emission Normalization (RENO)

Every modern model already arrives with an instruction set drilled in by post-training: native parallel tool calls, URIs, JSON objects, shell commands, and HTTP status codes. Fighting post-training costs twice — once in prompt tokens spent teaching bespoke syntax, and again on every turn where trained habits collide with rigid validation. Plurnk exposes **one universal `mcp` wire tool** across every provider, placing the terse intent `aside` ahead of `arguments` so intent commits before payload:

```json
{
  "server": "plurnk",
  "tool": "read",
  "aside": "inspect request entry point",
  "arguments": { "path": "src/server.py", "range": "1,80" }
}
```

Fourteen workflow verbs (`note`, `find`, `read`, `edit`, `copy`, `move`, `kill`, `work`, `fork`, `bare`, `wait`, `send`, `done`, `fail`), installed executors (`sh`, `js`, `python3`), six workspace Functionality families (`env`, `mcp`, `members`, `personas`, `schedule`, `skills`), built-in interaction and quota tools (`question`, `storage`), and external MCP servers all dispatch through the exact same envelope:

```json
{
  "server": "github",
  "tool": "list_issues",
  "aside": "check open bug queue",
  "arguments": { "repo": "owner/repo", "state": "open" }
}
```

Results return as paired `tool` messages carrying HTTP status codes (`200`, `202` proposed, `404` missing, `409` stale anchor or edit conflict, `413` over curatable room, `416` range out of bounds). Free-form assistant prose alongside tool calls lowers automatically into a durable `note`.

Holding `tools[]` fixed to this single schema-free signature (`arguments.additionalProperties: true`) buys three physical advantages — **constant ~90-token `tools[]` overhead** regardless of whether zero or four hundred MCP tools are attached, **prefix KV-cache stability** when servers connect or authenticate mid-session, and **zero union-schema grammar-compilation overhead** on local constrained-decoding engines (`llama.cpp`, `vLLM`) — *provided* the lowering boundary absorbs the schema-free variance that `tools[]` no longer constrains at decode time.

Plurnk closes that loop with **Reflective Emission Normalization (RENO)**:

1. **Deterministic better-response admission:** Models arrive carrying conflicting post-training reflexes — vendor XML/DSML boundary leaks, cold discovery probes (`describe`, `help`, `list`), file/search verb habits (`write`, `glob`, `ls`, `grep`), parameter synonyms (`file_path` vs. `path`, `old_string` vs. `oldText`, `cmd` vs. `text`), URI/glob near-misses, and coordinate shorthands (`"@a1b2c,1"` or `"3,1"` on `edit` for column-1 whole-line insertion). Rather than punishing the model with a `400` error that burns a full-context retry turn and derails the user's workflow, RENO normalizes every near-miss whose safe canonical operation is deterministic in verb context.
2. **Canonical reflection (`toMcpCall` and `ops://`):** Every admitted call is re-projected into canonical `{ server, tool, aside, arguments }` form in the replayed assistant `toolCalls` history and frozen as canonical statement source in `ops://`. The model executes immediately without a retry turn or scolding advisory notice, and its subsequent context window sees only pure canonical syntax — preventing formatting drift from compounding across turns.
3. **Refusal as last resort:** A `400` refusal is reserved strictly for calls where intent is genuinely underdetermined across incompatible runtime effects, cross-verb collisions, or missing required targets — never to enforce stylistic orthodoxy when a safe lowering exists, and never silently guessing a destructive overwrite when a non-destructive reflex competes.

A turn is a declarative batch of operations rather than a Turing-complete DSL: statements evaluate in order without variables or branches. Branching happens between turns in the model; general computation runs inside `sh`, `python3`, or `js`.

**What this forbids:** Dynamic `tools[]` mutation across turns, punitive `400` errors on deterministically normalizable model emissions, silent destructive mis-normalizations on mutating verbs, and RENO advisory spam in the packet.

### 2.2 Addressability is the precondition of agency

What cannot be named cannot be acted upon. An append-only transcript is a tape: an agent can read it from the start, and it can do nothing else with it. It cannot cite one result from an hour ago, copy twenty lines of a command stream straight to disk without flooding context, or retire one large read while keeping the rest. In Plurnk, every resource and past event has a URI:

| Address | Resource |
|---|---|
| `src/server.py` | Project file on disk |
| `workspace:///plan.md` | Cross-session Extended Storage entry |
| `log:///1/4/2/read` | Observation from loop 1, turn 4, operation 2 |
| `ops://main/1/4` | Canonical reflected statement program for loop 1, turn 4 |
| `exec:///sh/ab3d5678#stderr` | Error channel of a background shell stream |
| `session://tests` | Sibling or child session in the workspace |
| `reasoning://cc2b614d/1/7` | Recorded reasoning trace from a prior turn |
| `skill://plurnk/SKILL.md` | Installed Agent Skill tree |
| `https://example.com/feed.xml` | Web resource (when HTTP scheme is enabled) |

Once everything has an address, ordinary verbs compose across storage, history, and processes:

```json
[
  {
    "server": "plurnk",
    "tool": "copy",
    "aside": "save full stream to disk without flooding context",
    "arguments": { "from": "exec:///sh/ab3d5678", "to": "build.log" }
  },
  {
    "server": "plurnk",
    "tool": "read",
    "aside": "check prior turn hypothesis",
    "arguments": { "path": "reasoning://cc2b614d/1/7", "pattern": "/hypothesis/" }
  }
]
```

Two consequences follow. Memory becomes random-access rather than sequential, and consent attaches to addresses and effect classes rather than a static allowlist of tool names: pure reads run freely, while host-affecting mutations (`edit`, subprocesses, non-read HTTP or MCP calls) propose (`202`) when policy requires owner approval. Sessions are addressable processes too: `work` spawns a fresh child session, `fork` clones a quiescent donor's journal and scratch, `send` delivers messages, and `wait` yields until streams or delegated work settle.

**What this forbids:** Unaddressable ephemeral tool outputs, tool-name-only permission gates disconnected from target URIs and effect classes, and opaque subagents that outlive or hide their transcripts outside the session graph.

### 2.3 Memory belongs to the model

When a context window fills, conventional harnesses compact or summarize old turns — garbage collection by a collector that cannot see which facts the live task still depends on. It evicts by age and summarizes by guess without consulting the mind doing the work.

Plurnk places working-memory management inside the session itself. Every journal row carries its `log:///` address and `chars/2` curation weight in the packet. When curatable room tightens, the model distills conclusions and retires stale observations with the same verbs it uses on files:

```json
[
  {
    "server": "plurnk",
    "tool": "note",
    "aside": "persist verified contract before curating reads",
    "arguments": { "text": "exampleModule.py: exampleFunction() returns 42 on empty input (lines 12-40); both callers in exampleTest.py rely on it." }
  },
  {
    "server": "plurnk",
    "tool": "move",
    "aside": "archive excerpt into workspace storage",
    "arguments": {
      "from": { "path": "log:///1/4/2/read", "range": "12,40" },
      "to": { "path": "workspace:///excerpt.py", "range": "-1" }
    }
  },
  {
    "server": "plurnk",
    "tool": "kill",
    "aside": "free early exploration rows",
    "arguments": { "path": "log:///1/[2-7]/*/{read,emission}" }
  }
]
```

Curation is reversible: `kill` removes rows (or line slices) from active packet projection while preserving the underlying record in SQLite at its `log:///` address, readable again on demand. Forgetting becomes non-destructive organization.

**What this forbids:** Daemon-initiated context compaction, silent summarization, automatic row folding, or behind-the-scenes eviction that the model did not emit.

### 2.4 Pull, not push

In a push harness, a command that prints ten thousand lines dumps all ten thousand into the transcript, turning every loose inspection into an irreversible attention tax. Plurnk offers instead of imposing — **demand paging for attention**:

- **Explicit selections** (`range` or `pattern`) return the exact requested slice within available room.
- **Loose or unscoped reads and settled streams** return a bounded preview plus total extent (`<1,100> of 4812 lines` on a file read; `<4713,4812> of 4812 lines` on settled command output).
- **Oversized results** exceeding remaining curatable room settle as `413` receipts reporting their address and size, leaving the active packet intact so the model can curate room or pull a narrower slice.
- **The world is paged; the author is not:** model-authored `note`s, inbound messages, and canonical `ops://` emissions stand whole and unpaged.

Pull-not-push applies equally to **teaching**: every token pushed into the system card ([`plurnk.md`](plurnk-contracts/plurnk.md)) or Turn-0 initialization taxes every turn of every session and competes for finite model attention. The card holds only the universal loop invariant; Turn 0 holds a gated, minimal tool index (`mcp:///plurnk.md`); complete per-tool JSON Schemas (`mcp:///plurnk/<tool>.json`) and reference chapters (`skill://plurnk/**`) wait at addressable URIs until pulled.

**What this forbids:** Unbounded output floods into the packet, unbudgeted Turn-0 prompt bloat, and repeating Tier-3 reference manuals or defensive workflow lectures in the hot path.

### 2.5 Selection is how attention gets spent

Context is an agent's scarcest resource, and everything it does well depends on selecting the few dozen lines or nodes that matter out of millions. Rather than offering only whole-file reads or a dozen incompatible search tools, Plurnk gives every verb one `pattern` field backed by six dialects:

| Prefix | Dialect | Target |
|---|---|---|
| none | Literal, glob, extglob | Substrings and lines |
| `/` or `^` | Regular expression | Text matches and captures |
| `//` | XPath 1.0 | XML, HTML, Markdown, and AST projections |
| `$` | JSONPath (RFC 9535) | JSON, YAML, TOML, and symbol outlines |
| `~` | FTS5 full-text | BM25-ranked indexed content |
| `&` | Symbol graph | Tree-sitter definitions (`&sym`), callers (`&<sym`), and callees (`&>sym`) |

A selection means the same thing across every verb (`find` locates, `read` extracts, `edit` replaces, `copy` and `move` carry, `kill` trims) and across every scheme (project files, `workspace:///` entries, `exec:///` streams, `log:///` history, `skill://` docs, and `http(s)://` responses). Programmable selection is programmable attention: the model queries the machine instead of reading it end to end.

**What this forbids:** Per-resource search silos or verb-specific query syntaxes that break uniform `pattern` and `range` semantics.

### 2.6 Orthogonality under a teaching budget

A machine built from $N$ specialized tools pays $O(N)$ prompt tokens to teach them separately, and its tools still do not combine: a tool that searches files and a tool that reads process logs do not yield a tool that searches process logs. A machine built from orthogonal primitives — verbs, URI schemes, scopes, and pattern dialects — teaches each axis once: **its teaching cost grows with the sum of its parts while its expressive power grows with their product.**

- Adding a `scheme` makes its resources addressable by every verb and every pattern dialect at once.
- Adding a Tree-sitter `mimetype` grammar gives `find` and `read` structural outlines, XPath/JSONPath AST queries, and `&symbol` call graphs for that language everywhere it appears.
- Attaching an MCP server exposes its tools through `mcp` and mounts its resources, prompts, skills, and events under `<server>:///`.

**What this forbids:** Ad-hoc single-purpose built-in verbs when an existing verb composed with a URI scheme, mimetype projection, or Functionality family expresses the capability orthogonally.

## 3. Conventional edges, radical interior

MCP v2, ACP v2, OAuth 2.1, Agent Skills, and OpenTelemetry govern the exterior boundaries between systems while saying nothing about an agent's internal context model. Plurnk's contrarian bets live strictly in that open interior while its exterior adopts community standards symmetrically and declines single-vendor configuration dialects (`CLAUDE.md`, `.claude/`, `.cursor/`):

```mermaid
flowchart LR
    MCP["MCP v2<br/>outbound host · /mcp server"] --- core
    SKILLS["Agent Skills · Personas<br/>.agents/skills · .agents/personas"] --- core
    ACP["ACP v2 · OAuth 2.1<br/>CLI · Term · Web · IDEs"] --- core
    OTEL["/notifications SSE · OTel"] --- core
    MODELS["Model APIs<br/>hosted · local"] --- core
    core["Plurnk VM<br/><br/>mcp + RENO · URI space<br/>selection · journal · sessions"]
```

| Standard object | Projection inside Plurnk |
|---|---|
| Outbound MCP tool | Invoked via `{ "server": "<mcp>", "tool": "<tool>", "aside": "...", "arguments": { ... } }`; schema demand-paged at `mcp:///<mcp>/<tool>.json` |
| Outbound MCP resource / prompt / event | Addressable under `<mcp>:///` by every verb and pattern dialect |
| Agent Skill (`SKILL.md`) | Mounted as a searchable file tree under `skill://<alias>/` and exported via SEP-2640 over `/mcp` |
| ACP v2 client | Connects over WebSocket, Streamable HTTP, or `stdio` passthrough to durable sessions that outlive any single client connection |

Every standard Plurnk adopts becomes another factor in Claim 2.6's product, while solo local installs run unencumbered on loopback (`acp://operator`) and enterprise deployments bind verified OAuth 2.1 / workload identities without changing the VM interior.

## 4. Walkthrough: one turn, one batch, one journal

Suppose a test is failing around `handle_request`. Each turn, the model receives the system card, its surviving journal rows, its prior canonical `mcp` calls (`ops://`) paired with `tool` receipts, and active pressure/obligation gauges (omitted at `0` tokens when nominal).

On Turn 1, the model batches structural lookup and test execution in parallel:

```json
[
  {
    "server": "plurnk",
    "tool": "find",
    "aside": "locate definition",
    "arguments": { "path": "src/**/*.py", "pattern": "&handle_request" }
  },
  {
    "server": "plurnk",
    "tool": "read",
    "aside": "read call sites",
    "arguments": { "path": "src/**/*.py", "pattern": "&<handle_request" }
  },
  {
    "server": "plurnk",
    "tool": "sh",
    "aside": "run failing test module",
    "arguments": { "text": "python -m pytest tests/test_server.py -x -q" }
  }
]
```

When `pytest` settles, its output streams to `exec:///sh/ab3d5678` and surfaces as a bounded tail preview (`<4713,4812> of 4812 lines`). On Turn 2, the model extracts only failing lines and edits `src/server.py` by the 5-character content anchor (`@k3x9a`) printed in its earlier `read` gutter — guaranteeing a `409` conflict rather than corrupting the wrong line if the file changed underneath it:

```json
[
  {
    "server": "plurnk",
    "tool": "read",
    "aside": "inspect failure lines",
    "arguments": { "path": "exec:///sh/ab3d5678#stdout", "pattern": "/FAILED|Error/" }
  },
  {
    "server": "plurnk",
    "tool": "edit",
    "aside": "fix early return",
    "arguments": { "path": "src/server.py", "range": "@k3x9a", "text": "        return response" }
  }
]
```

Once tests pass, it records the conclusion and resolves the caller's message:

```json
[
  {
    "server": "plurnk",
    "tool": "note",
    "aside": "record root cause and fix",
    "arguments": { "text": "handle_request is called from router.dispatch; fixed early return at src/server.py." }
  },
  {
    "server": "plurnk",
    "tool": "done",
    "aside": "deliver final answer",
    "arguments": { "text": "Fixed the early return in `src/server.py` (`handle_request`); `tests/test_server.py` passes." }
  }
]
```

## 5. Measuring the bet

A richer virtual machine must justify every token of its fixed envelope. Plurnk gates its fresh-session Turn-0 floor mechanically (`report:floor` and integration ceiling witnesses), holds `tools[]` fixed at ~90 tokens across arbitrary MCP topologies, and curates old `log:///` rows in place without rewriting surviving prefix blocks — sustaining high KV-cache reuse even on 32K local VRAM slots and quantized capability-floor models.

Whether model-owned curation, RENO reflection, pull-on-demand schemas, and structural selection outperform append-only harnesses — and which teaching wordings earn their tokens — is measured empirically in [`plurnk-bench`](https://github.com/plurnk/plurnk-bench) across task resolution, silent-corruption rates, token spend, and KV-cache telemetry. Because Plurnk persists every packet, physical request, and log transition in SQLite, every run is auditable through deterministic forensic digests (`plurnk-service share`).

## Availability

Plurnk is open source under the MIT license:

- Daemon, contracts, and bundled extensions: <https://github.com/plurnk/plurnk-service>
- Terminal client and CLI: <https://github.com/plurnk/plurnk>
- Browser interface module: <https://github.com/plurnk/plurnk-web>
- Reproducible benchmarks and teaching matrices: <https://github.com/plurnk/plurnk-bench>

## References

1. D. M. Ritchie and K. Thompson. *The UNIX Time-Sharing System.* Communications of the ACM 17(7), 1974.
2. R. Pike, D. Presotto, S. Dorward, B. Flandrena, K. Thompson, H. Trickey, and P. Winterbottom. *Plan 9 from Bell Labs.* Computing Systems 8(3), 1995.
3. C. Packer, S. Wooders, K. Lin, V. Fang, S. G. Patil, I. Stoica, and J. E. Gonzalez. *MemGPT: Towards LLMs as Operating Systems.* arXiv:2310.08560, 2023.
4. X. Wang, Y. Chen, L. Yuan, Y. Zhang, Y. Li, H. Peng, and H. Ji. *Executable Code Actions Elicit Better LLM Agents.* ICML 2024. arXiv:2402.01030.
5. J. Yang, C. E. Jimenez, A. Wettig, K. Lieret, S. Yao, K. Narasimhan, and O. Press. *SWE-agent: Agent-Computer Interfaces Enable Automated Software Engineering.* NeurIPS 2024. arXiv:2405.15793.
6. Model Context Protocol. <https://modelcontextprotocol.io>
7. Agent Client Protocol (ACP). <https://agentclientprotocol.com>
8. Agent Skills. <https://agentskills.io/specification>
