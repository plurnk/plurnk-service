# https:// and wss://

Plain `http://` and `ws://` are accepted as well, for endpoints that require them.

## Summary

Read and modify web resources through addressable http, https, ws, wss, and sse entries.

| Tool & arguments | Remote action | Effect |
| --- | --- | --- |
| `read` `{"path": "https://example.com/docs", "range": "1,80", "headers": {"Accept": "text/markdown"}}` | GET if needed | Acquire/reuse the complete response (or inspect an active SSE stream in place), then return the selected scoped text (`#readable` for HTML Markdown) |
| `find` `{"path": "https://example.com/docs", "pattern": "foo"}` | GET if needed | Return matching text regions for a scoped `read` (queries active SSE streams in place; glob paths search only already-materialized workspace entries) |
| `send` `{"target": "https://example.com/api", "text": "{\"count\":42}", "headers": {"Content-Type": "application/json"}}` | POST | Submit the body and stream the response (`102` for `text/event-stream` SSE responses) |
| `edit` `{"path": "https://example.com/items/42", "text": "{\"name\":\"foo\"}", "headers": {"Content-Type": "application/json"}}` | PUT | Replace the whole remote resource (without `range`) |
| `edit` `{"path": "https://example.com/items/42", "text": "{\"name\":\"bar\"}", "headers": {":method": "PATCH", "Content-Type": "application/json"}}` | PATCH | Partially modify the remote resource (without `range`; `:method` is stripped before wire transmission) |
| `kill` `{"path": "https://example.com/docs"}` | none | Cancel a live acquisition or SSE stream of the address, or forget its stored response |
| `kill` `{"path": "https://example.com/items/42", "remote": true}` | DELETE | Delete the remote resource and stream the response |

## Channels

| Response | `body` | Other channel |
| --- | --- | --- |
| Negotiated origin Markdown | Exact origin Markdown | Status and headers in `#header`; nothing else |
| GET HTML | Original server HTML | Local HTML-reader projection in `#readable` |
| `text/event-stream` (SSE, any method) | One `application/jsonl` `{event?, id?, data}` line per event after `102` | Initial response in `#header` |
| Configured textual response | Complete decoded text under its declared type and charset | Status and headers in `#header` |
| Origin HTTP `4xx`/`5xx` | Preserve available origin text or bytes | Exact `http-response-status` Problem on origin-backed channels; `#header` remains readable |
| Binary response | Original bytes (concise summary on `read`; native media attached when supported) | Facts/text in `#readable` when available; evidence in `#header` |

- `422 no-readable-projection` on `#readable` means the local reader produced no readable text; `413 projection-input-limit` means the response exceeded the byte ceiling; `404 channel-not-found` lists the available channels.
- For SSE (`text/event-stream` from GET, POST, PUT, or PATCH), opening returns `102` while events stream as `application/jsonl` lines (`{"event":"tick","id":"7","data":"payload"}`); while open, `read` (for example `"range": "-10,-1"`) and `find` (for example `"pattern": "$[?(@.event == 'tick')]"`) inspect the live channel in place (`409` if conflicting `headers` are supplied), and origin close settles at `200` (`499` on cancellation, `502` on transfer failure).
- Re-reading an exact settled URL reuses a cached complete GET within TTL unless `headers` were supplied, the response carried `Vary` or `206`, or the entry came from POST/PUT/PATCH/DELETE. GET of a GitHub `.../blob/...` URL fetches `raw.githubusercontent.com`.
- Settled GET requests with explicit `headers` (for example `{"Accept": "application/json"}` or `{"Content-Type": "application/json"}`) bypass cache reuse.

## WebSocket (`wss://` and `ws://`)

| Tool & arguments | Effect |
| --- | --- |
| `read` `{"path": "wss://example.com/socket", "headers": {"Authorization": "Bearer sk-example"}}` | Claim the address with optional handshake `headers`, connect, mark `messages` active on `open` (`102`), and stream inbound text frames |
| Second `read` of the same address | Read the retained representation on the existing connection without reconnecting (`409` if conflicting `headers` are supplied) |
| `edit` `{"path": "wss://example.com/socket", "text": "{\"ping\":42}"}` | Propose one whole text frame through an open connection, sent on acceptance |
| `send` `{"target": "wss://example.com/socket", "text": "{\"ping\":42}"}` | Propose one whole text frame, sent on acceptance (may follow the opening `read` in the same turn) |
| `kill` `{"path": "wss://example.com/socket"}` | Close or cancel the connection (`404` when no connection exists) |

| Connection state | Meaning | `edit` or directed `send` |
| --- | --- | --- |
| `claimed` | Address reserved while setup runs | `409`; single connection per address |
| `connecting` | Socket exists before `open` | `409`; wait for the active stream event |
| `open` | `open` observed and socket is open | Proposes one whole text frame, sent on acceptance |
| `settling` | Terminal transition owns cleanup | `409`; wait for cleanup before another `read` |

- Close before `open` returns `502`; after `open`, close, cancellation, or error settles the subscription without rewriting the initial `read`.
- Connection identity is `(workspace, protocol, host, port, path, query)`; `messages` is the single text-frame channel (`415` on binary frames), handshake `headers` apply only on the opening `read`, and a new `read` after settlement opens a fresh connection.
