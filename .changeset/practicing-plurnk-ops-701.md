---
"@plurnk/plurnk-meta": minor
"@plurnk/plurnk-execs": patch
"@plurnk/plurnk-providers": patch
"@plurnk/plurnk-service": minor
---

Add host-only `PLURNK_SERVICE_EXTENSIONS` third-party plugin admission across
all five extension seams (`mimetype`, `exec`, `scheme`, `provider`, `module`)
and `.env.defaults` floor discovery with bind-time startup diagnostics, add
`plurnk-service backup [<source.db>] <dest.db> [--force] [--json]` for
permission-hardened (`0600`) online `VACUUM INTO` database snapshots with
`quick_check` verification, enforce `docker-compose.yml` major-tag parity in
`package-provenance`, and publish multi-arch GHCR OCI daemon and Dev Container
Feature artifacts during `release:finalize` (#701).
