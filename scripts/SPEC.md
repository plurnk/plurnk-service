# Repository tooling

## §native-source-toolchain Native ECMAScript source

| Surface | Contract |
| --- | --- |
| Runtime | Node 26 or newer; source execution uses native type stripping, and published execution uses built ESM. ESNext is a compiler target, not permission to require an API absent from the supported runtime. |
| Compiler | TypeScript 7, ESNext target and libraries, NodeNext module semantics. Workspaces inherit `tsconfig.base.json`; browser checks add DOM libraries without Node globals. |
| Source | Verbatim imports and erasable-only syntax keep direct and built execution aligned. Preserve useful type abstractions; do not require transformation-only TypeScript syntax. |
| Lint | No `var`, explicit `any`, deprecated APIs, or unprefixed Node built-ins in handwritten source. `const` for every binding assigned once, tests included; a binding a closure reads before its one assignment stays `let`. |

## §lint-gate Lint and the deterministic drill

`oxlint` runs beside `tsc` in the lint tier (`npm run source:check`, part of `root:lint`), over every workspace's sources, tests and `scripts/`, from `.oxlintrc.json`. Type-aware rules read every file through a `tsconfig.json` whose program contains it (`plurnk-core/test/tsconfig.json` for core tests; root `tsconfig.json` for root scripts and fixtures). An `oxlint-disable-next-line` names its rule and states its reason on the same line.

`scripts/drill.mjs` (`npm test`, run by the pre-push hook in a throwaway worktree) builds the platform once, runs `root:lint`, `direction:check`, `audit:clones`, and `root:unit`, then runs every workspace's `test:lint` and `test:unit`, then scopes `test:intg` to the changed workspaces (or full integration when a root or framework package changes; skipped on Markdown-only pushes outside `plurnk.md`), then runs `test:client-conformance` and `test:web-conformance` (skipped outside `PLURNK_GATE_HEAD` when the respective sibling `../plurnk` / `PLURNK_CLIENT_CHECKOUT` or `../plurnk-web` / `PLURNK_WEB_CHECKOUT` checkout is absent; required unconditionally under `PLURNK_GATE_HEAD`) and offline `deps:check` (plus live `deps:drift` under `PLURNK_GATE_HEAD`, {§release-candidate-graph}). Parallelism is bounded by the host's available cores and memory at the measured per-process footprint, distributed across lanes via `PLURNK_TEST_CONCURRENCY`, with ephemeral `TMPDIR` scratch scoped under one per-drill directory removed on exit, and each lane runs in its own process group under a bounded watchdog that reaps the group on timeout or signal termination. Every `node --test` tier prints native coverage as report-only output before `--test` with no coverage threshold and sets a positive `--test-timeout`.

| Policy / Audit | Enforced Rule |
| --- | --- |
| Package graph (`scripts/dependency-policy.mjs`) | Frameworks never depend on their extensions ({§core-extension-composition}); packages never depend on a less stable layer; no cycles; every `@plurnk/*` import in shipped `src/` (including erased `import type`) is declared in `dependencies`, `peerDependencies`, or `optionalDependencies`; devDependencies are not graph edges; install scripts must be reviewed in `allowScripts`; npm config lives only at the root; `.changeset/config.json` places all published runtime `@plurnk/*` workspaces (excluding development-only `@plurnk/plurnk-spec-check`) in one sorted `fixed` lockstep group, `@plurnk/plurnk-service` (`plurnk-core`) pins co-released monorepo packages and bundled `grammar-*` leaves exact (`x.y.z`) while using `^x.y.z` for standalone optional HTTP surface modules (`@plurnk/plurnk-web`), non-core workspaces use `^x.y.z` for `@plurnk/*` dependencies and single-major `^x.y.z` for `peerDependencies` ({§package-release-contract}), and external dependencies use `^x.y.z` except watched protocol/substrate entries (`@agentclientprotocol/*`, `@earendil-works/*`, `@modelcontextprotocol/*`) matching their declared pin requirement and lockfile resolution in `deps-waivers.json` and root build/audit CLIs ({§release-candidate-graph}). |
| Environment surface (`scripts/env-surface-policy.mjs`) | Every number and choice read in shipped source is declared on `.env.defaults` ({§operator-config-precedence}); no inline defaults, `DEFAULT_*` constants, or fallback readers; duration/size/limit constants require a mechanism-register entry; the allowance ratchet only shrinks. |
| Model-facing communication (`scripts/model-doc-policy.mjs`) | Every workspace `docs/*.md` and `skills/**/*.md` file has a live runtime projection owner (`PlurnkSkill`, `FunctionalityAdapter.docsDir`, or executor runtime {§teaching-corpus}, {§tools-resource-materialization}), every `PLURNK_*` identifier in model-facing pages resolves in `.env.defaults` or the declared runtime-injected variable set, and model-facing pages and core tool projections contain zero `{§tag}` / `(#N)` provenance leaks, zero banned soft-advice phrases, and zero `"..."` / `"placeholder"` / `"<slot>"` JSON string values (`MODEL_DOC_STYLE.md`). |
| Executable doc examples (`scripts/doc-examples-policy.mjs`) | Every universal `mcp` wire-tool JSON example in `MANIFESTO.md`, `README.md`, `plurnk-contracts/plurnk.md`, `plurnk-*/docs/**/*.md`, and `plurnk-*/skills/**/*.md` lowers cleanly on the strict `"statements"` tier via `PlurnkParser.lowerMcpCall` and preserves canonical `{ server, tool, aside, arguments }` key order ({§teaching-corpus}, {§reno}). |
| Package lifecycle (`scripts/package-lifecycle-policy.mjs`) | Each workspace's `test` composes its `test:lint`, `test:unit`, and `test:intg` tiers in canonical order with no synonym or no-op tiers, no consumer `prepare`, and quoted recursive globs. |
| Commit provenance & conventions (`scripts/commit-provenance.mjs`, `scripts/conventional.mjs`) | Commits pushed to `refs/heads/main` or `refs/tags/*` on canonical `github.com/plurnk/*` remotes (or when `remote-ref` is omitted) carry a valid signature (`G`), while fork remotes and WIP feature branches (`refs/heads/<type>/<slug>`) do not require maintainer GPG keys; configured local clone `plurnk.allowedAuthor` / `plurnk.allowedCommitter` identities are enforced across pushes; commit subjects are one conventional line ≤ 100 chars citing `(#N)` with no body; branches are `main` or `<type>/<kebab-slug>`, non-merge commits on `main` are forbidden, and merge commits on `main` begin with `Merge` (`Merge branch '<type>/<slug>' (#N)`). |
| Unused exports & dependencies (`npm run audit:unused`) | `knip` (`scripts/audit/knip.json`) verifies zero unreferenced files, unused exported values or types, and undeclared or unused dependencies across all workspaces and `scripts/`. |
| Runtime import direction (`npm run direction:check`, `npm run audit:direction`) | Over built `dist` output: erased type imports are not edges, side-effect imports are; cross-package owner boundaries and runtime cycle freedom hold on emitted imports; intra-`plurnk-core` modules strictly obey the downward VM organ order (`Paths.ts` → `observe` → `sql` → `config` → `build-info.ts` → `content` → `launch` → `teaching` → `session` → `schemes` → `packet` → `loop` → `evidence` → `server` → `service.ts`); unresolved imports or missing build output fail. |
| Cross-package code clones (`npm run audit:clones`) | `jscpd` over `plurnk-*/src/**/*.{ts,mts,js,mjs}` enforces zero cross-package clone pairs (`>= 50` tokens). |

## §packed-projection Package build and tarball projection

Every publishable workspace carries a `LICENSE` file identical to the repository root `LICENSE`, and every publishable workspace whose package projection includes `dist` owns one `build:clean` (`rm -rf dist`), begins `build` with it, keeps emission-only work in `build:dist`, runs the complete `build` from `prepack`, and embeds `inlineSources` whenever `tsconfig.build.json` emits `sourceMap` (`scripts/package-build-policy.mjs`).

The published tarball is a projection of the source (`scripts/lib/package-projection.mjs`, `scripts/lib/package-artifacts.mjs`, `scripts/package-provenance.mjs`): every workspace manifest carries canonical `homepage`, `bugs`, and `repository` fields plus non-empty `description` and `keywords`, the packed manifest strips the `plurnk-dev` export condition, every remaining export target (including subpath patterns) must exist in the archive, every packed `.js.map` referencing unshipped source paths must inline `sourcesContent`, required runtime-loaded files and teaching assets must be present, and test helpers or fixture builders are refused. `npm run packages:types` (`scripts/package-types.mjs`) verifies packed public exports with ATTW under `esm-only`.

## §scripts-layout Directory layout and the field guide

Every code file at the top of a `scripts/` directory (and under `scripts/audit/`) is an entry point named by a `package.json` script or git hook, and nothing in `package.json` or `.githooks/` names a module under `scripts/lib/`. `scripts/anatomy/` holds manual refactoring and audit helpers; `scripts/fixtures/` holds test fixture servers and inputs.

`AGENTS.md` holds the operating rules and a map of the repository. Every `npm` command it spells must be a script of the package it names, every `name:name` script it mentions must exist in some `package.json`, and every repository path it names must exist (`scripts/layout.test.mjs`).

## §environment-layers Layered real-model environment and launchers

Real-model runs (`test:live`, `tier:live`, `tier:demo`, provider probes, `candidate`) layer configuration from highest to lowest precedence (`scripts/lib/environment.mjs`):

| Layer | Source | Purpose |
| --- | --- | --- |
| Shell | Login shell via `scripts/operator-environment.sh` | Provider credentials and per-run `PLURNK_MODEL=<selector>` |
| Gate profile | `plurnk-core/.env.test` | Deterministic gate posture (no authentication, no schedules, no personal policy) |
| Local operator file | `$XDG_CONFIG_HOME/plurnk/.env.local` | Machine-local overrides above the shared operator file |
| Operator file | `$XDG_CONFIG_HOME/plurnk/.env` | Reusable model aliases and standing model selection |
| Package defaults | `plurnk-*/.env.defaults` | Every shipped knob and its default |
| Floor | `plurnk-core/test/floor.ts` | Installed package defaults, set-if-unset |

`scripts/candidate.mjs` boots a source-built daemon from a pinned runtime copy and an explicit `PLURNK_CLIENT_CHECKOUT`, parses `PLURNK_CANDIDATE_CLIENT_ENV` without allowing daemon-routing overrides, reaps the daemon on client signal termination, and snapshots the project root at the grade deadline ({§share}). `scripts/orientation.mjs` (`scripts/lib/orientation-verdict.mjs`) accepts an orientation run only when it is terminal, inspected repository files via model `READ` operations rather than archived issue URLs, published workspace documentation cleanly, and covered the platform topology and current forge state.

## §package-release-contract Lockstep runtime package versions and cross-repository SemVer

All published runtime monorepo workspaces (`@plurnk/*` excluding development-only `@plurnk/plurnk-spec-check`) belong to one sorted Changesets `fixed` group (`.changeset/config.json`) and advance in lockstep to one shared SemVer version (`scripts/release-version.mjs`, `scripts/dependency-policy.mjs`). Across the first-party repositories:

| Axis | Rule |
| --- | --- |
| `MAJOR` lockstep | `MAJOR` advances in lockstep across `@plurnk/plurnk-service` (its `fixed` runtime workspaces), `plurnk` (CLI/Term), and `plurnk-web` (browser UI), naming one shared wire and virtual-machine contract generation. Development-only `@plurnk/plurnk-spec-check` (`0.x`), bundled WASM `@plurnk/plurnk-mimetypes-grammar-*` leaves, and standalone integrations (`plurnkbot`) carry independent SemVer. |
| Within-major `.MINOR.PATCH` | Derived independently per repository from `git log <last-tag>..HEAD` without cross-repository minor forcing: one or more `feat(...)` commits bump `M.(N+1).0`; one or more `fix(...)` commits (with zero `feat`) bump `M.N.(P+1)`; only `chore` / `docs` / `test` commits (or zero commits) are not republished. |
| Internal dependency ranges | `@plurnk/plurnk-service` (`plurnk-core`) pins co-released monorepo packages and bundled `@plurnk/plurnk-mimetypes-grammar-*` leaves exact (`x.y.z`) so each service version names a deterministic VM, parser, and grammar image, while standalone optional HTTP surface modules (`@plurnk/plurnk-web`) use `^x.y.z` so compatible UI bugfix patches install without cutting a service release; all non-core workspaces use `^x.y.z` on `@plurnk/*` dependencies and single-major `^x.y.z` on `peerDependencies`. |

## §release-candidate-graph Selected publication graph

The release workflow selects named packages at their committed `major.minor.patch` versions, verifies local `deps-waivers.json` schema/expiry/`whileLatest` SemVer predicate/`ownerVeto`/lockfile invariants and watched verification age budgets offline (`npm run deps:check`, `scripts/deps-preflight.mjs --offline`, run on every `scripts/drill.mjs` invocation) and live npm registry + upstream git release freshness across the monorepo, standalone `@plurnk/plurnk-mimetypes*` packages, and sibling repositories (`plurnk`, `plurnk-web`, `plurnk-bench`, enforcing `^x.y.z` standard SemVer ranges, single-major `@plurnk/*` peer ranges, zero unwaived `||` direct-dependency unions, self-expiring `whileLatest` waiver predicates, and manifest floor + lockfile `latest` alignment via `npm run deps:drift` / `scripts/deps-preflight.mjs` on canonical `main` pushes, `release:version`, and `release:gate`), qualifies packed archives in a clean consumer install with production `npm audit` and an authenticated daemon probe ({§acp-http-authorization}), and uploads layers in dependency order after verifying registry visibility and immutable artifact integrity (`scripts/release-check.mjs`, `scripts/release-gates.mjs`, `scripts/release-publish.mjs`). Shared npm JSON readers (`scripts/lib/npm-json.mjs`) normalize `npm pack --json` and `npm view --json` output and reject empty or ambiguous responses.

## §standards-watcher Upstream standards ledger and drift gate

`deps-waivers.json` carries a `watchedStandards` ledger pinning upstream specification repositories, official MCP extension organizations (`modelcontextprotocol/ext-*`), Final/Accepted MCP v2 SEPs, ACP `schema-v2.*` releases and `acp-tck`, and Agent Skills independent of npm SDK release cadences (#662). `scripts/standards-check.mjs` enforces three boundaries:

| Mode | Command | Contract |
| --- | --- | --- |
| Offline verification | `npm run standards:check` (`--offline`, wired into `root:lint` and `deps:check`) | Enforces `watchedStandards` schema, `budgetDays` (`1..30`) freshness age, required proof witnesses (`adopted` requires resolving `specTags` and existing `testWitness`; `implementing` requires a canonical GitHub issue URL; `excluded` requires non-empty `rationale` and `reevaluateOn`), and byte-identical parity with root `STANDARDS.md`. |
| Matrix generation | `npm run standards:write` (`--write`) | Deterministically writes root `STANDARDS.md` from `deps-waivers.json` (`watched` + `watchedStandards`). |
| Live upstream drift | `npm run standards:drift` (wired into `release:gate`) | Queries GitHub API for new non-archived repos matching watched org prefixes (`modelcontextprotocol/ext-*`), new Final/Accepted SEPs at or above `minNumber`, and upstream branch SHA or release tag drift, failing on any unclassified standard or unreviewed upstream movement (falling back gracefully when GitHub is unreachable). |

## §release-finalization Publication records and signed tags

Before creating release records, `scripts/release-finalize.mjs` verifies canonical `github.com/plurnk/*` repository authority (`origin`), signed commits on `main`, npm registry visibility, and GitHub release-write permission. Each package release receives a signed Git tag (`v<version>` for products, `<package-name>@<version>` for modules) pushed to `origin`, and a GitHub Release with notes extracted from `CHANGELOG.md` at the verified commit plus deterministic `SHA256SUMS`, detached GPG-verified `SHA256SUMS.asc`, and the repository's verified `.tgz` archives. Retries repair only missing remote tags, missing release records, or missing release assets without overwriting existing assets.
