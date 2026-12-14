# Package release intent

Add a Changeset with each change that needs a package release:

```sh
npm exec changeset -- --patch @plurnk/plurnk-otel -m "Describe the correction."
```

Choose `--minor` for compatible functionality and `--major` for an incompatible
public contract. Name the service too when the assembled platform gains a
feature or breaks its public contract; dependency-only bumps cannot infer that
intent. Tests and repository tooling alone do not require an npm release.

Changesets owns version calculation and per-package changelogs. All published
runtime `@plurnk/*` workspaces belong to one `fixed` group in
`.changeset/config.json` and advance in lockstep, while development-only
`@plurnk/plurnk-spec-check` versions independently; our pinned CLI's behavior is
exercised by `scripts/release-finalize.test.mjs` and
`scripts/dependency-policy.test.mjs`.

See {§package-release-contract} for the contract and `AGENTS.md` for the release
workflow. Preparation and publication are separate steps.
