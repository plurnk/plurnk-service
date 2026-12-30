# Contributing

Bug reports, questions, and patches are welcome through
[GitHub issues](https://github.com/plurnk/plurnk-service/issues) and
[pull requests](https://github.com/plurnk/plurnk-service/pulls). Use
[`plurnk`](https://github.com/plurnk/plurnk) for CLI/Term work and
[`plurnk-web`](https://github.com/plurnk/plurnk-web) for browser UI work.
Report security vulnerabilities privately via [SECURITY.md](./SECURITY.md).

## Setup

Use Node 26 and the pinned npm version (`.node-version` and `package.json#packageManager`).
Source is modern ESM with erasable TypeScript checked against ESNext under NodeNext resolution
({§native-source-toolchain}).

```sh
npm install
npm test
```

`npm install` (or `npm ci`) configures `.githooks` and builds every workspace. `npm test` runs deterministically on the built-in `mocktest` provider with no GPU, API keys, or network access; sibling `../plurnk` (`PLURNK_CLIENT_CHECKOUT`) and `../plurnk-web` (`PLURNK_WEB_CHECKOUT`) checkouts enable cross-repo client and web conformance.

| Command | Contract |
|---|---|
| `npm start` | Run the daemon from TypeScript source. |
| `npm run build` | Clean-build every publishable workspace into `dist/`. |
| `npm test` | Build the platform, run deterministic `lint`, `unit`, and `intg` tiers, run `test:client-conformance` (`../plurnk` / `PLURNK_CLIENT_CHECKOUT`) and `test:web-conformance` (`../plurnk-web` / `PLURNK_WEB_CHECKOUT`) when present (required on canonical `main` pushes), and run offline `deps:check` (plus live monorepo-scoped `deps:drift` on canonical `main` pushes). |
| `npm run test:<tier>` | Run one canonical `lint`, `unit`, `intg`, `client-conformance`, or `web-conformance` tier. |
| `npm run deps:check` | Offline check of dependency age budgets, `deps-waivers.json`, and manifest/lockfile invariants. |
| `npm run deps:drift` | Live npm registry freshness gate over the monorepo; `-- --universe` adds the sibling repositories, `plurnk-mimetypes-extra` and its upstream grammar pins, and distribution recipes ({§release-candidate-graph}). `ownerVeto` protocol SDK updates (`@agentclientprotocol/sdk`, `@modelcontextprotocol/*`) require diffing new protocol surfaces and adopting or filing Forge issues immediately. |
| `npm run test:live` | Real-model live smoke and digest witness; full `live` and `demo` corpora live in `../plurnk-bench/tiers/`. |
| `npm run test:benchlet -w @plurnk/plurnk-service` | Quick benchmark lane (`PLURNK_BENCH_ROOT`, default `../plurnk-bench`). |
| `npm run probe:providers` | Paid one-call probe per keyed provider, retaining sanitized response evidence outside the checkout. |
| `npm run config:defaults` | Print every installed package's `.env.defaults` catalog. |
| `npm run candidate -- …` | Run an explicit client checkout against a source-built daemon with isolated DB and retained digest ({§share}). |
| `npm run changelog` | Print pending release notes since the last tag (`-- --write` regenerates `CHANGELOG.md`; `--check` gates it). |
| `npm run audit:direction` | Clean-build workspaces and audit emitted runtime imports for cycles and owner-boundary violations. |
| `npm run audit:unused` | Report unused files, exports, and dependencies (`scripts/audit/knip.json`). |
| `npm run audit:clones` | Report cross-package code duplication. |

The deterministic gate requires Node/npm, Git, POSIX `sh`, and `pgrep`/`pkill`. Live specimens declare their external requirements (`npx`, `PLURNK_LLAMA_URL` / `PLURNK_LLAMA_RAIL_PROFILE`, `PLURNK_CLIENT_CHECKOUT`) and skip by name when absent ({§test-artifact-retention}).

| Boundary | Required evidence |
|---|---|
| Feature branch | Affected canonical tier; feature branch pushes are unhooked. |
| `main` push | Hooked `npm test` (including client and web conformance and monorepo-scoped `deps:drift`). |
| Release candidate | Applicable `test:live`, `tier:live`, `tier:demo`, and bench evidence, then `release:check`. |
| Publication | `release:publish` over qualified archives, registry-install verification, and GitHub mirror sync. |

## Development workflow

Maintainers track issues in the canonical development Forge (`repo.possumtech.com`, `(#N)` in commit subjects) and mirror `main`, tags, and releases to GitHub. Contributors do not need a Forge account: open issues and pull requests on GitHub. `.githooks` checks branch and commit conventions, enforces GPG signatures and `npm test` on canonical `main` and tag pushes, and leaves fork remotes and feature branches unblocked; all verification, signing, and release authority stays local.

## Changes

Update the owning package, cover externally meaningful behavior with `{§tag}`-cited tests, and erase superseded code and prose. Schema changes add a new migration file; released migrations are frozen ({§db-migrations}). Never commit secrets, runtime databases, transcripts, or build output. Commit subjects are one Conventional Commit line of at most 100 characters citing `(#N)`, with no body or trailers.

## Diagnostics

| Need | Canonical path |
|---|---|
| Configuration & startup | `npm run config:defaults` and [`plurnk-core/INSTALL.md`](./plurnk-core/INSTALL.md). |
| Deterministic test failure | Retained `~/benchmarks/intg-<lane>-<run>/` directory (`PLURNK_BENCHMARKS` overrides root; passing runs clean up automatically). |
| Real-model tier outcome | `~/benchmarks/tier-<live\|demo>-<stamp>/census.md` ({§test-artifact-retention}). |
| Forensic digest | `npm run share -- <plurnk.db> [folder]` exports a consistent `VACUUM INTO` copy and digest ([`plurnk-core/SPEC.md`](./plurnk-core/SPEC.md) {§share}). |
| Published type & package checks | `npm run packages:types` (ATTW `esm-only` over packed tarballs) and `npm run packages:publint`, both enforced in `release:gate` ({§packed-projection}). |
| SQL query plans | `npm run -s report:sql -- /path/to/workload.db [specimens.json]` snapshots the DB read-only and emits JSON query plans and optional query-only timings for current PREPs ({§db-durability}). |
| Candidate & orientation runs | `npm run candidate -- --help` runs a source-built client + daemon with retained digest ({§share}); `npm run orientation -- --help` runs an end-to-end multi-repo orientation audit (requiring `PLURNK_ACCEPTANCE_PROJECT_ROOT`, `PLURNK_CLIENT_CHECKOUT`, and a clean checkout, verifying terminal delivery and repository `read` evidence). |

## Release

Published runtime workspaces release in lockstep under one Changesets `fixed` group ({§package-release-contract}). `MAJOR` advances in lockstep across `plurnk-service`, `plurnk`, and `plurnk-web` (exempting development-only `@plurnk/plurnk-spec-check`, bundled WASM `@plurnk/plurnk-mimetypes-grammar-*` leaves, and standalone `plurnkbot`); within a major line, each repository derives `.MINOR.PATCH` from its commits since its last tag (`feat` -> `M.(N+1).0`, `fix`-only -> `M.N.(P+1)`, `chore`/`docs`/`test`-only or zero commits -> do not republish). Public changes in this monorepo land with a changeset (`npm run changeset`). Every external dependency across the root and workspaces must match registry `latest` unless waived in `deps-waivers.json` ({§release-candidate-graph}); `deps:drift -- --universe` runs automatically in `release:version` and `release:check`.

```sh
npm run deps:drift -- --universe
npm run changeset
npm run release:version
# Review manifests, per-package changelogs, and lockfile; land on main through the gate.
PLURNK_CLIENT_CHECKOUT=/path/to/plurnk PLURNK_WEB_CHECKOUT=/path/to/plurnk-web \
  npm run release:check -- /path/to/new-release-artifacts plurnk-contracts plurnk-core /path/to/plurnk
npm run release:publish -- /path/to/new-release-artifacts
```

Name every unpublished dependency candidate passed to `release:check`; remaining dependencies resolve from the registry. Registry versions are immutable: if `release:version` picks a previously published version, advance to the next patch across the manifest, internal ranges, and changelog heading, then run `npm install --package-lock-only`. Releases shipping SQLite migrations register their version and schema hash in `plurnk-core/test/intg/machine-process.test.ts` and head each migration `-- Released in <version> and frozen ({§db-migrations})`.

`release:check` builds and gates source, packs tarballs, and tests an installed composition, retaining exact archives and dependency provenance. `release:publish` publishes dependencies before consumers, verifies registry-installed packages, fast-forwards the GitHub mirror (`git push --no-verify github origin/main:refs/heads/main`), creates signed release tags (`v<version>` for products, `<package-name>@<version>` for monorepo packages) on both `origin` and `github`, publishes GitHub Release records with signed checksums, publishes GHCR OCI images/features, and synchronizes sibling `../homebrew-tap` and `../plurnk-omarchy` packaging recipes ({§release-finalization}). On interruption, rerun against **the same artifact directory** ({§release-candidate-graph}), or run `npm run release:finalize -- /path/to/qualified-release-artifacts` to repair missing tags, GitHub release records, GHCR OCI tags, or downstream packaging commits after registry upload. After new product tags, regenerate the root changelog with `npm run changelog -- --write`.

### Major releases

**Major-bump restraint & next-major retirement ledger:**

- Within an active major line (such as `v14.x`), public stability is an explicit requirement: fix spec-violating or broken behaviors directly as `fix` releases, land standards alignments and new capabilities additively as `feat` minors, and never cut a major release for cosmetic wire renames, harmless RFC-permitted extension properties, or ledger housekeeping.
- A major release is cut **only** on explicit operator alignment for a substantive contract change that could plausibly break an external consumer; the count of deferred items on the next-major ledger (#1854) never triggers a major on its own.
- When retaining a legacy wire property, query fallback, or environment alias avoids a gratuitous major bump, ship its canonical replacement on the active major line first and record the retained form (owner, files, canonical replacement, and grep/test witness) on the standing next-major retirement ledger (#1854) rather than leaving `TODO` comments in source.

**Major-only maintenance classes:**

- Protocol face or dependency retirements.
- SQLite migration-chain re-founding ({§db-migrations}).
- Breaking client- or model-visible wire contract removals or incompatible shape changes (envelopes, receipts, events).
- Configuration key removals or renames ({§operator-config-precedence}).
- Model-observable teaching or materialized-address removals.

**The per-major sweep** (executed in order):

1. **Retired-forms ledger drained & grep clean**: drain and close the standing next-major retirement ledger (#1854, opening the empty ledger for the following major) and verify no code, specification, doc, test, migration, comment, or diagnostic names a retired form (`AGENTS.md` § Changes).
2. **Migration baseline flattened**: baseline squashed to the previous major's terminal schema, shape hashes re-frozen, and `plurnk-core/test/intg/machine-process.test.ts` scoped to the new floor ({§db-migrations}).
3. **Clients migrated**: `test:client-conformance` and `test:web-conformance` green at the release commits ({§acp-first-party-client-conformance}).
4. **Bench lanes relocked**: `../plurnk-bench` lanes relocked to the release commits (`relock.sh`).
5. **Operator migration notes**: `CHANGELOG.md` (`npm run changelog -- --write`) and release notes document database, client, and configuration migrations.
6. **Leanness re-measured**: codebase and packet-floor numbers (`npm run report:floor`) recorded when reported publicly.
7. **Front-door prose curated**: human-facing READMEs, guides, and CLI/UI copy swept for per-change accretion and stale claims.

## Reviews and reports

State the problem, tradeoffs, verification, and compatibility impact. Bug reports require provenance, a minimal reproduction, expected vs. actual behavior, and sanitized logs. See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) and [SECURITY.md](./SECURITY.md).
