# Model-Facing Communication Style (`MODEL_DOC_STYLE.md`)

Every token Plurnk sends to a model belongs to one communication surface with one voice: the session card (`plurnk-contracts/plurnk.md`), Turn-0 catalog summaries (`mcp:///plurnk.md`), tool JSON Schemas and examples (`mcp:///plurnk/<tool>.json`), package `docs/*.md` and `skill://plurnk/**` reference chapters, operation receipts, and `Problem` / `Notice` diagnostics.

The owning `SPEC.md` is the sole contract authority ({§teaching-corpus}); model-facing surfaces project that contract for an agent acting inside the virtual machine and never create a second specification.

## 1. Progressive Disclosure Tiers

Place every fact at the cheapest recurrence tier where a capable or weak model can succeed without guessing. Telling a weak model more than it needs at an early tier degrades attention and invites unasked actions.

| Tier | Surface | Recurrence Cost | Scope |
| --- | --- | --- | --- |
| 0. Uncached volatile tail | `## Members`, `## Log Curation`, `## Storage Quota`, `## Session`, `## Open Work`, `## Notices` | Re-tokenized uncached on every turn | Live coordinates, active obligations, and active pressure gauges only; omitted (`0` tokens) when nominal or empty. Zero static prose or resource inventories. |
| 1. System card | `plurnk-contracts/plurnk.md` | Prefix-cached once per loop | Universal loop invariant only. Zero tool, scheme, or workflow tutorials. |
| 2. Turn-0 index | `mcp:///plurnk.md`, `done.json#$.examples`, `pattern.md#//table[1]` | Prefix-cached once per session (ceiling-gated) | One-line tool index and irreducible address/range primitives that cannot be inferred from field names (per-command `$PLURNK_ENV`, fixed turn-1 initialization). Zero edge cases or admin guides; every added hot-path token must justify its rent against the Turn-0 floor ceiling. |
| 3. Pull schemas & chapters | `mcp:///plurnk/<tool>.json` (`docs/*.md`), `skill://plurnk/**` | Paid only when pulled by `read` | Complete argument table, address forms, lifecycle states, and status codes for that surface, ordered most-common first. |
| 4. Just-in-time feedback | `Problem.detail`, `Notice`, settled operation receipts | Paid only when that event occurs | Exact recovery for the specific refusal ({§diagnostic-observation}) and closed-loop confirmation of non-obvious state mutations. Never pay Tier 1–2 tokens to warn against mistakes Tier 4 recovers in one turn. |

## 2. Cognitive and Behavioral Rules

| Rule | Contract |
| --- | --- |
| Canonical English control plane | Every VM control-plane surface (`plurnk.md`, `mcp:///`, `skill://plurnk/**`, `docs/*.md`, operation receipts, and `Problem` / `Notice` diagnostics) is canonical English and never localized, preserving token compression, instruction fidelity, and shared KV-cache prefixes across turns and multiplayer principals while user conversations, member files, personas, and external skills use arbitrary UTF-8 natural languages. |
| No pink elephants | Never suggest failure modes, workarounds, or edge-case temptations a model would not have invented on its own. Never place an invalid invocation in backticks or code blocks, even to forbid it: weak models copy token patterns out of backticks regardless of surrounding negation. State boundaries positively by what is accepted, and ensure every snippet is a valid, working form. |
| Terse, plain, and dry | Every token competes for context budget and attention. Eliminate filler, enthusiasm, grading adjectives, and descriptions that merely repeat a property name. |
| Mechanism, not advice (second- and third-order effects) | State deterministic cause and effect (`"0"` prepends; `"-1"` appends; `"@a1b2c,1,@a1b2c,1"` inserts before `@a1b2c`), never soft imperatives or grading (`prefer`, `recommended`, `best practice`, `reach for`, `be careful to`). Soft advice causes second-order hesitation spirals in reasoning traces (extra turns spent second-guessing valid moves) and third-order rigidity when a task requires another legal form. Only `extensibility.md` ("Choosing a surface", ordered least-to-most code and trust) and `plurnk.md` (`YOU MUST` on `note`) state selection conditions or imperatives. |
| Motive-, role-, and task-agnostic | Assume nothing about the model's task, domain, or topology. Examples demonstrate argument shapes, never workflows, personas, or roles (`reviewer`, `planner`, `auditor`, `scribe`). |
| Universal example idioms over `"..."` or `"placeholder"` | Use universally recognized metasyntactic and RFC-2606 example idioms (`example.com`, `example.ts`, `exampleSession`, `exampleSkill`, `foo`, `bar`, `42`, `John Doe`, `acme`) rather than `"..."`, `"placeholder"`, `"todo"`, or `"<value>"` inside JSON string values. Weak models copy `"..."` or `"<name>"` verbatim as valid string literals; universal example idioms force models to recognize an example slot and substitute the task's actual subject. |
| One home (cross-reference, never repeat) | Teach each mechanism on one authoritative page; sibling pages point to its URI in one line (for example `js.md` and `python3.md` pointing to `mcp:///plurnk/sh.json` for environment and channels). Duplication guarantees drift. |
| One vocabulary & output-input symmetry | Spell every term, URI scheme, and field name identically across schemas, pages, packet headers, and receipts. Whenever a read or list receipt prints a structure (`{"alias": "foo", "definition": {"source": "/srv/skills/foo"}}` or `12<@a1b2c>`), models will echo it back: teach one canonical input form, and normalize deterministic echoes and post-training reflexes on admission via Reflective Emission Normalization (RENO, {§reno}, {§parse-recovery}) so `toMcpCall` and `ops://` reflect pure canonical calls without burning a retry turn. |
| Closed-loop receipts for non-obvious mutations | When an operation mutates durable state outside its primary output body (such as `$PLURNK_ENV` admitting session or workspace variables on subprocess settlement), record the mutated keys on the settled receipt; when nothing mutated, emit `0` extra tokens. |
| Observation-only diagnostics | `Problem.detail` and `Notice` messages report only what was read, what constraint it violated, and the single working form (`directive`) for that exact construct ({§diagnostic-observation}). Never speculate on intent, lecture on workflow, or emit a fallback directive for a different verb. |
| Knobs by name, audience separation | Cite configurable behavior by knob name (`PLURNK_SERVICE_READ_MAX_TOKENS`), never by hardcoded default numbers that rot when `.env.defaults` changes. Files under `docs/` and `skills/` speak strictly to an agent inside the session and carry zero `{§tag}` spec citations, zero `(#N)` issue numbers, and zero contributor or build prose. |

## 3. Mechanical Enforcement (`root:lint`)

`scripts/model-doc-policy.mjs` enforces the checkable invariants of this style guide in `npm run root:lint` ({§lint-gate}, {§teaching-corpus}):

1. **No orphaned model docs**: Every `docs/*.md` and `skills/**/*.md` across workspaces has a live runtime projection owner (`PlurnkSkill`, `TEACHING_CORPUS`, a `FunctionalityAdapter.docsDir`, or an executor runtime).
2. **No retired or undeclared `PLURNK_*` identifiers**: Every `PLURNK_*` name in model-facing pages resolves in `.env.defaults` or the declared runtime-variable / family-prefix grammar.
3. **No contributor provenance leaks**: Zero `{§tag}` / `§tag` specification markers and zero `(#N)` forge issue citations appear in model-facing pages or tool summaries/details.
4. **No soft-advice words or `"..."` JSON string placeholders**: Model-facing pages and tool summaries/examples contain zero banned grading words (`prefer`, `recommended`, `best practice`) and zero `"..."` or `"placeholder"` JSON property values.
