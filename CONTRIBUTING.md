# Contributing

Questions, bug reports, and patches are welcome through
[GitHub issues](https://github.com/plurnk/plurnk-service/issues) and
[pull requests](https://github.com/plurnk/plurnk-service/pulls). For client-specific
work, use the [client repository](https://github.com/plurnk/plurnk).
Report vulnerabilities through [SECURITY.md](./SECURITY.md), not a public issue.

## Setup

Use the Node 26 line and the pinned npm version.

Source is modern ESM with erasable TypeScript, checked against ESNext using
NodeNext resolution ({§native-source-toolchain}). Prefer native ECMAScript
mechanisms without replacing useful type abstractions or assuming APIs beyond
the supported Node runtime.

```sh
npm install
npm test
```

`npm install` (or `npm ci`) activates the repository Git hooks and builds the workspaces. `npm test` runs 100% deterministically on the built-in `mocktest` provider with no GPU, no API keys, no network access, and no sibling repositories required (`../plurnk` or `PLURNK_CLIENT_CHECKOUT` enables cross-repo `test:client-conformance`, and `npm run deps:drift` checks live upstream registries). The root lifecycle is:

| Command | Contract |
|---|---|
| `npm start` | Run the daemon from TypeScript source. |
| `npm run build` | Build every publishable workspace from a clean `dist`. |
| `npm test` | One build of the platform, then the deterministic lint, unit and integration gate, cross-repo client conformance when `../plurnk` (or `PLURNK_CLIENT_CHECKOUT`) is present (unconditional on canonical `main` pushes), and offline `deps:check` (plus live `deps:drift` on canonical `main` pushes). |
| `npm run deps:check` | Hermetic offline check of watched dependency age budgets, `deps-waivers.json` rules, and manifest/lockfile invariants. |
| `npm run deps:drift` | Live npm registry and upstream git release freshness gate ({§release-candidate-graph}). `ownerVeto` protocol SDK updates (`@agentclientprotocol/sdk`, `@modelcontextprotocol/*`) require diffing new protocol surfaces and adopting or filing concrete Forge issues rather than bumping versions passively. |
| `npm run test:<tier>` | Run one canonical `lint`, `unit`, or `intg` tier. |
| `npm run test:live` | Real-model live smoke and digest witness; the full `live` and `demo` corpora live in `plurnk-bench/tiers/`. |
| `npm run changelog` | Print the notes pending since the last release tag. `CHANGELOG.md` is generated from tags (`-- --write`) and gated by `--check`, never edited by hand. |
| `npm run test:benchlet -w @plurnk/plurnk-service` | The bench's quick lane from this checkout. `PLURNK_BENCH_ROOT` names the bench checkout (`../plurnk-bench` by default) and `PLURNK_CLIENT_CHECKOUT` the client. |
| `npm run probe:providers` | Paid one-call probe of each keyed provider; retains sanitized response evidence outside the checkout. |
| `npm run config:defaults` | Validate and list configuration ownership and source classes without values. |
| `npm run candidate -- …` | Run an explicit client checkout against the source-built daemon. |
| `npm run audit:direction` | Clean-build the workspaces, then audit emitted runtime imports, unresolved dependencies and cycles. |
| `npm run audit:unused` | Find unused files, exports, and dependencies. |
| `npm run audit:clones` | Find duplicated code across packages. |

The three `audit:*` commands run on demand, outside the ordinary gates. Their
configuration lives in `scripts/audit/`. Import-direction checks use built
JavaScript with normal package exports; the compiler owns type erasure. The
root lint separately checks the declared package dependency graph. Unused-code
and clone findings require review: runtime discovery and generated grammars can
hide genuine uses from static analysis, and similar adapters need not share policy.

The deterministic gate requires Node/npm, Git, POSIX `sh`, and `pgrep`/`pkill`.
Every other surface is a live specimen that declares what it
requires and skips by name ({§test-artifact-retention}): the third-party MCP composition (`npx`, the npm
registry, the remote server), the llama-server rails (`PLURNK_LLAMA_URL`, `127.0.0.1:11435` unless
set, with `PLURNK_LLAMA_RAIL_PROFILE` naming the template, `qwen` or `gemma`) and the
terminal client's real-model Term tier (`PLURNK_CLIENT_CHECKOUT`).

| Boundary | Required evidence |
|---|---|
| Local or feature branch | The affected canonical tier; feature pushes are not hooked gates. |
| Main push | Hooked `npm test`; root changes run full integration. |
| Release candidate | Preserved applicable live/demo/bench evidence, then `release:check`. |
| Publication | `release:publish` uses the qualified archives, verifies the registry-installed composition, and records the release. |
| Model or benchmark campaign | Explicit `test:live` or canonical `plurnk-bench` (`tier:live`, `tier:demo`, `deepswe`, `swebench`); never the hot path. |

## Development workflow

Maintainers track day-to-day work in a private development forge and mirror
`main` and releases to GitHub — our apologies that `(#N)` issue numbers in
commit subjects and changelogs do not resolve publicly. Contributors do not need
a forge account: open bug reports, questions, and pull requests directly on
GitHub. There is no hosted CI; local hooks check branch and commit conventions
across pushes, enforce GPG commit signatures and run `npm test` on canonical
`main` (and tag) pushes, and leave fork remotes and feature branches unblocked
for contributors without PossumTech GPG keys.

## Changes

Change the owning package, cover externally meaningful behavior, and remove
superseded paths and prose. A schema change is the next migration version;
released migrations are never edited. Never commit secrets, private
state, transcripts, or generated artifacts. A commit is one Conventional subject
line of at most 100 characters citing its issue as `(#N)`, with no body or trailers.

## Diagnostics

| Need | Canonical path |
|---|---|
| Configuration/startup | `npm run config:defaults`, then [`plurnk-core/INSTALL.md`](./plurnk-core/INSTALL.md); startup failure is authoritative for route-dependent credentials. |
| Deterministic test failure | The reported `~/benchmarks/intg-<lane>-<run>/` directory (`PLURNK_BENCHMARKS` overrides the root). Successful suites remove their own artifacts; failed suites retain them. |
| Real-model tier outcome | `~/benchmarks/tier-<live\|demo>-<stamp>/census.md`: one row per specimen with its verdict, skip reason, evidence directories and cost, and the aliases that would satisfy each unmet requirement ({§test-artifact-retention}). |
| Runtime state/telemetry | [`plurnk-core/README.md`](./plurnk-core/README.md) for database, digest, and OpenTelemetry surfaces. |
| Candidate/model forensics | `candidate` prints its retained artifact directory; `npm run share -- <plurnk.db> [folder]` writes any database's digest from a consistent copy ([`plurnk-core/SPEC.md`](./plurnk-core/SPEC.md) {§share}). |
| Published type resolution | `npm run packages:types` (or `-- --only plurnk-contracts`): pinned ATTW 0.18.6 checks actual packed packages, invoking their normal prepack builds; also runs beside publint in `release:gate` ({§packed-projection}). |

The type-resolution audit uses ATTW's `esm-only` profile and leaves its findings
visible. The checker is an exact-pinned root
development dependency and runs in `release:gate` (`release:check`) beside publint
as well as on demand. Its nonzero exit means the selected audit failed, not an
advisory green result. ATTW skips packages with no declarations; it complements,
rather than replaces, the existing package-content and publint checks.

An in-process test timeout does not contain synchronous allocation or native
work. Run suspected resource-exhaustion cases under OS memory and swap limits;
retain their output outside `/tmp`. On Linux with a systemd user manager, for
example:

```sh
systemd-run --user --scope -p MemoryMax=1G -p MemorySwapMax=0 \
  node --test path/to/focused.test.mjs > focused-test.log 2>&1
```

Choose a limit for the focused workload, not the entire machine. For binary
equality, assert `actual.equals(expected)` rather than deep-diffing large
Buffers; the byte comparison remains exact and failure diagnostics stay bounded.

### Native coverage and profiling

Use Node's [coverage](https://nodejs.org/api/test.html#collecting-code-coverage)
and [profilers](https://nodejs.org/api/cli.html#--cpu-prof) on a focused
reproduction. Keep the owning package's test preloads and environment flags;
place diagnostic options before the test filenames.

| Question | Node options | Evidence |
|---|---|---|
| Which paths did this test exercise? | `--experimental-test-coverage --test-coverage-include-all --test-coverage-include=<source-glob>` (before `--test`) | Text summary (emitted by the deterministic tiers as report-only); `--test-reporter=lcov` produces LCOV. |
| Where is CPU time spent? | `--cpu-prof --diagnostic-dir=<directory>` | `.cpuprofile` per participating process/thread. |
| Where are sampled JavaScript allocations retained? | `--heap-prof --diagnostic-dir=<directory>` | `.heapprofile`; not total RSS, native memory, or proof of a leak. |

For example, from the repository root:

```sh
mkdir -p "$HOME/benchmarks"
diagnostics_dir=$(mktemp -d "$HOME/benchmarks/node-diagnostics-XXXXXX")
node --conditions=plurnk-dev --env-file=plurnk-meta/.env.defaults \
  --cpu-prof --heap-prof --diagnostic-dir="$diagnostics_dir" \
  --test --test-concurrency=1 --test-timeout=30000 plurnk-meta/src/Knob.test.ts
```

Run coverage and timing investigations separately: instrumentation affects the
workload. Keep Node version, command, source identity, and test outcome with the
artifacts. Compare like workloads; coverage describes only the selected tests,
and profile files must not be mistaken for a whole-process-tree memory total.
Coverage is report-only in the deterministic tiers and never a gate; profilers
remain on-demand diagnostics, not live-run defaults.

For SQL, `npm run -s report:sql -- /path/to/workload.db [specimens.json]` snapshots
the explicitly selected database and emits JSON plans for the current source PREPs
({§db-durability}). It never boots a daemon or upgrades the database. Optional
specimens are an array of `{ "statement": "prep_name", "parameters": { ... } }`:
choose actual bindings for the workload under investigation. Only those queries are
timed, under SQLite's query-only guard, without retaining result bodies. A failed
plan or measurement exits nonzero; scan hints alone do not. Keep the source revision
with the report, and do not mistake snapshot timings for whole-daemon latency.

## Source-built candidate

```sh
PLURNK_CLIENT_CHECKOUT=/path/to/plurnk \
PLURNK_MODEL=<configured-alias> npm run candidate -- <client arguments>
```

The launcher builds the explicitly selected client and service, creates an
isolated database, and reports their provenance. It preserves a digest under
`../benchmarks` unless `PLURNK_BENCHMARKS` selects another path.
For repeated experiments, build both checkouts once and set
`PLURNK_CANDIDATE_SKIP_BUILD=1`. Each run pins its own copy of that build for
execution and digest export ({§share}).

## Metaproject readiness

`npm run orientation -- --model <selector> [--requiem] [--preserve]` asks
a model, through the outside client, to inspect an assembled open-project forest
and deliver an evidence-bearing orientation report. It is expensive and runs only
after the package, integration, live/demo, candidate and bench layers are healthy;
it is not a release gate.

- **Preconditions**, each a failure when missing, never a skip:
  - `PLURNK_ACCEPTANCE_PROJECT_ROOT`, the assembled forest with its root `AGENTS.md`;
  - `PLURNK_CLIENT_CHECKOUT`, the built outside client;
  - a clean service checkout.
- **Verdict** (`scripts/lib/orientation-verdict.mjs`): the report must be terminal and
  must have inspected the repository, including a READ. It must cover the service,
  the contracts, the client and ACP, the repository topology, current work (or the
  forge's unavailability) and its own gaps.
- **Evidence**: each preserved run claims `benchmarks/run<N>-orientation/` with the
  prompt, the client and service logs, `phases.json`, `verdict.json`, `plurnk.db`, and
  its share in `digest/` (with the requiem under `--requiem`). A failing run is always
  preserved.

## Release

Packages have independent versions ({§package-release-contract}). Every public
change lands with its changeset, written by whoever lands the change; describe the
service's outward effect explicitly when it also needs a release. Compatible,
unchanged packages do not need new versions. Standalone repositories use their own
version preparation and dependency ranges.

Every external dependency across the root and workspaces must resolve at its
registry `latest` unless waived in `deps-waivers.json` ({§release-candidate-graph});
`npm run deps:drift` runs automatically at `release:version` and `release:check`.

```sh
npm run deps:drift
npm run changeset
npm run release:version
# Review the manifests, per-package changelogs and lockfile; land through the gate.
PLURNK_CLIENT_CHECKOUT=/path/to/plurnk npm run release:check -- \
  /path/to/new-release-artifacts plurnk-contracts plurnk-core /path/to/plurnk
npm run release:publish -- /path/to/new-release-artifacts
```

The package directories above are an example selection, not a fixed train. Name
every unpublished dependency candidate; all other dependencies resolve normally.
Only selected repositories are prerequisites. Each must be clean, signed and
accepted on canonical `main`, with npm and GitHub publication authority.

`release:version` does not consult the registry. A version the registry has ever
accepted cannot be reused: move a collision to the next patch by hand (the version,
every range naming it, the changelog heading), then `npm install --package-lock-only`.
A release that ships migrations adds its version, release and shape to
`plurnk-core/test/intg/machine-process.test.ts` in the same landing and heads each
shipped migration `-- Released in <version> and frozen ({§db-migrations})`.

`release:check` builds and gates source, projects archives, and tests a fresh
installed composition. It retains those exact archives, source identities, and
resolved dependency evidence. `release:publish` changes no source: it publishes
dependencies before consumers, verifies registry-installed products, carries each
released commit to the GitHub mirror's `main`, and records the release. Registry
errors stop publication; only an explicit missing version permits a new upload. A
mirror that cannot fast-forward stops publication before any record
({§release-finalization}). On interruption, retry **the same artifact directory**;
already-served artifacts must match byte-for-byte ({§release-candidate-graph}).

GitHub is a mirror of the canonical forge with no automation of its own. After any
gated landing, mirror it the same way the release stage does:

```sh
git push --no-verify github origin/main:refs/heads/main
```

Products and standalone packages use signed `v<version>` tags; other monorepo
packages use `<package-name>@<version>`. Service releases gather their concurrent
modules into one GitHub record; independent module releases get their own records.
Preserve applicable live/demo and benchmark evidence in the issue. Regenerate the
root product changelog after new product tags: `npm run changelog -- --write`.

To repair missing tags or release records after successful registry verification,
without republishing packages:

```sh
npm run release:finalize -- /path/to/qualified-release-artifacts
```

Existing signed tags and published release records are verified and preserved
({§release-finalization}).

### Major releases

**Major-only maintenance classes** — changesets that must wait for or drive a major:

- A protocol face or dependency retirement.
- The migration-chain re-founding ({§db-migrations}).
- Wire contracts visible to clients or models: envelopes, receipts, events.
- Configuration key removals or renames ({§operator-config-precedence}).
- Teaching or materialized-address removals the model can observe.

**The per-major sweep** — the release-window checklist, executed in order:

1. **Retired-forms grep clean**: no code, specification, doc, test, migration, comment, or diagnostic names a retired form (`AGENTS.md` § Changes).
2. **Migration baseline flattened**: baseline squashed to the previous major's terminal schema, shape hashes re-frozen, and `plurnk-core/test/intg/machine-process.test.ts` scoped to the new floor ({§db-migrations}).
3. **Clients migrated**: the drill's `test:client-conformance` phase (`scripts/test-client-conformance.mjs`) is green at the release commits ({§acp-first-party-client-conformance}).
4. **Bench lanes relocked**: `../plurnk-bench` lanes relocked to the release commits (`relock.sh`).
5. **Operator migration notes**: `CHANGELOG.md` (`npm run changelog -- --write`) and the release notes carry the operator migration section (old database path, old client path, renamed or removed configuration keys).
6. **Leanness re-measured**: codebase and packet-floor numbers (`npm run report:floor`) recorded for the release notes whenever the anti-bloat posture is reported publicly.

## Reviews and reports

State the problem, tradeoffs, verification, and compatibility effect. Reports need
provenance, a minimal reproduction, expected/actual behavior, and sanitized logs.
See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) and [SECURITY.md](./SECURITY.md).
