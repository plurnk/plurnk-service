# @plurnk/plurnk-schemes-http

`http(s)://` and `ws(s)://` URI scheme handlers (`https` default export, `wss` named `Ws` export) for `plurnk-service`, built against `@plurnk/plurnk-schemes`.

## Operations & channels

| Operation | Behavior |
| --- | --- |
| `read` (`http(s)://…` or `ws(s)://…`) | Ungated `GET` acquisition/revalidation (negotiating origin Markdown and optional `/llms.txt`) or WebSocket open, sliced by `range` and `#channel`. |
| `find` (`http(s)://…`) | Exact-URL materialization + body matching, or glob discovery across already-materialized web entries (never crawls). |
| `send` (`http(s)://…` or `ws(s)://…`) | Proposal-gated (`effect: "host"`) HTTP `POST` or outbound WebSocket frame. |
| `edit` (`http(s)://…` or `ws(s)://…`) | Proposal-gated (`effect: "host"`) whole-resource HTTP `PUT` or outbound WebSocket frame. |
| `kill` (`http(s)://…` or `ws(s)://…`) | Cancels an active stream / forgets cached entry locally, or sends a proposal-gated HTTP `DELETE` when `remote: true`. |

Each HTTP entry exposes independent `body` (raw text, binary bytes, or SSE stream), `header` (status, cache, and projection evidence), and `readable` (`@plurnk/plurnk-mimetypes-text-html` Markdown or binary facts/text) channels.

## Environment (`.env.defaults`)

| Variable | Default | Effect |
| --- | --- | --- |
| `PLURNK_SCHEMES_HTTP_ENABLED` | `1` | Registers `http`, `https`, `ws`, and `wss` (`0` disables all four). |
| `PLURNK_SCHEMES_HTTP_PUBLIC_ONLY` | `0` | `1` enforces public-IP SSRF guards across initial targets and redirects. |
| `PLURNK_SCHEMES_HTTP_HTTPS_ONLY` | `0` | `1` requires TLS (`https://`, `wss://`) on targets and redirects. |
| `PLURNK_SCHEMES_HTTP_HOSTS` | unset | Optional JSON hostname / `*.domain` allowlist (`[]` blocks all web hosts). |
| `PLURNK_SCHEMES_HTTP_TTL_MS` / `_LLMS_TXT` | `300000` / `1` | Cached `GET` freshness ceiling (`0` revalidates every read) and `/llms.txt` companion probe. |
| `PLURNK_SCHEMES_HTTP_FETCH_TIMEOUT_MS` / `_REDIRECTS` | `30000` / `5` | Request/handshake deadline and redirect hop limit. |
| `PLURNK_SCHEMES_HTTP_MAX_RESPONSE_BYTES` / `_MAX_CONCURRENT` | `67108864` / `32` | Decoded response/frame byte cap and per-handler concurrency limit (`-1` unbounded). |
| `PLURNK_SCHEMES_HTTP_SSE_MAX_BUFFER_CHARS` / `_ERROR_DETAIL_LIMIT` | `1048576` / `512` | Incomplete SSE event buffer limit and model-facing diagnostic preview limit. |
| `PLURNK_SCHEMES_HTTP_USER_AGENT` | `"Plurnk/1.0 (+https://plurnk.xyz)"` | Default `User-Agent` header when unset by the caller. |

See [`SPEC.md`](SPEC.md), [`.env.defaults`](.env.defaults), and [`docs/https.md`](docs/https.md).
