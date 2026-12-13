# @plurnk/plurnk-digest

Daemon-independent forensic Markdown/JSON reports, turn packet artifacts, WAL-safe SQLite snapshots, and optional out-of-band model interviews (`requiem`). `@plurnk/plurnk-service/evidence` supplies the canonical evidence reader.

| Artifact | Contents |
| --- | --- |
| `digest.md`, `digest.json` | Turn waterfall, cost/cache/edit ledgers, native attachment descriptors, database health, and links to every turn and physical request. |
| `<session>-<loop>-<turn>.request.md`, `.wire.json` | Ordered text-message input envelope (`.system.md` and `.user.md` are role-filtered extracts; `.packet.raw.txt` and `.packet.invalid.json` record malformed stored packets). |
| `<session>-<loop>-<turn>.assistant.md`, `.ops.md`, `.reasoning.md` | Exact turn output (`.assistant.md` on inference/init turns, `.ops.md` on maintenance turns), reasoning text, and `.assistantRaw.json` / `.response.md` provider response state. |
| `requests/<id>.md`, `requests/<id>.json` | Per-request provider disposition, accounting, and final serialized request body when `PLURNK_PROVIDERS_RAWBODY` is enabled (request headers and URLs are not captured). |
| `requiem.md`, `requiem.json` | Optional out-of-band witness interview testimony and accounting (`PLURNK_DIGEST_REQUIEM_MAX_TOKENS`, `PLURNK_DIGEST_REQUIEM_RETRY_MAX_TOKENS`). |

```ts
import { Digest, Share } from "@plurnk/plurnk-digest";
import EvidenceReader from "@plurnk/plurnk-service/evidence";

await Share.write({ dbPath: "/data/plurnk.db", folder: "./report", openEvidence: EvidenceReader.open });
Digest.run({ dbPath: "./saved.db", digestDir: "./digest", openEvidence: EvidenceReader.open });
```

Neither path overwrites existing reports; `Digest.requiem` (or `Share.write` with `requiem: provider`) runs only when an explicit witness `provider` is supplied. CLI: `plurnk-service share [database] [folder] [--workspace=<id>] [--requiem]`. See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
