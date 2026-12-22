# Notifications and Watch Plane

Plurnk separates read-only Watch state replication (`GET /notifications`) from interactive session control (`/acp`) and MCP resource/tool invalidation (`/mcp`).

## Channel selection

| Need | Endpoint | Mechanism |
| --- | --- | --- |
| Read-only daemon, workspace, or session Watch replication (`Snapshot ⊕ Deltas`), open gates, reply excerpts, and user-facing notices | `GET /notifications[/<workspace>[/<session>]][?event=loop/terminated][&since=now][&passive=1]` | Server-Sent Events (`DaemonNotificationEnvelope.json`) with `notifications/snapshot` hydration and `Last-Event-ID` replay (`@plurnk/plurnk-client-kit` `WatchStore`) |
| Interactive session control, full transcripts (`log/entry`), token/reasoning streaming, live tool progress, and gate resolution | `/acp` | ACP v2 `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call_update`, `available_commands_update`, `config_option_update`, `state_update`), `session/request_permission`, and `elicitation/create` |
| External MCP host tool/resource cache invalidation | `/mcp[/<workspace>[/<session>]]` | Streamable HTTP `subscriptions/listen` and `resources/subscribe` (`notifications/tools/list_changed`, `notifications/resources/list_changed`, `notifications/resources/updated`) |

## Routes, authentication, Watch hydration, and `Last-Event-ID` resume

| Aspect | Contract |
| --- | --- |
| Routes | `/notifications` (daemon-wide), `/notifications/<workspace>` (workspace ID or URL-encoded name), `/notifications/<workspace>/<session>` (session ID or name; subtree `session/archived` and `session/deleted` match descendants) |
| Query parameters | Repeatable or comma-separated `?event=<event>`, `?since=now` for tail-only streaming, and `?passive=0\|1\|true\|false` (`1` / `true` preserves `idleSince` for idle hibernation under `PLURNK_SERVICE_IDLE_EXIT_SEC`); unknown parameters or values fail `400 daemon/notifications/invalid-filter` |
| Authentication & CORS | Loopback-open by default with browser-origin CSRF check; when `PLURNK_AUTH_ISSUER` is set, requires `Authorization: Bearer <token>` or `?access_token=<token>` (`401` / `403` RFC 9457 Problem Details); `PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN` governs `OPTIONS` `204` preflight and `Access-Control-Allow-Origin` |
| Wire frame | `id: <epoch>:<seq>\nevent: <event>\ndata: <DaemonNotificationEnvelope JSON>\n\n` plus `: heartbeat\n\n` on open and every `PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS` |
| Watch & replay | Without `?since=now`, cold connects and out-of-window `Last-Event-ID` cursors emit `event: notifications/snapshot` (`reason: "initial" \| "restarted" \| "evicted" \| "malformed"`, bounded by `PLURNK_SERVICE_NOTIFICATIONS_SESSIONS` and `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`) followed by transitions strictly past the snapshot watermark. In-window `Last-Event-ID: <epoch>:<seq>` replays missed transitions from the ring buffer (`PLURNK_SERVICE_NOTIFICATIONS_BUFFER`). With `?since=now`, cold connects skip the snapshot and out-of-window cursors emit `event: notifications/resync` |

## Stream envelope alphabet (`DaemonNotificationEnvelope.json`)

Every `data:` payload matches `@plurnk/plurnk-contracts/schema/DaemonNotificationEnvelope.json` (`{ id, event, timestamp, workspaceId, sessionId, data }`) and reduces via `createWatchState`, `reduceWatchNotification`, and `projectWatchOverview`:

| Family | Event | `workspaceId` | `sessionId` | `data` shape |
| --- | --- | --- | --- | --- |
| Watch control | `notifications/snapshot` | `<id> \| null` | `<id> \| null` | `{ reason, epoch, latestId, workspaces, sessions, proposals, interactions, omitted }` |
| Watch control | `notifications/resync` | `<id> \| null` | `<id> \| null` | `{ reason: "restarted" \| "evicted" \| "malformed", epoch, latestId }` (`?since=now` only) |
| Workspace | `workspace/created` | `<id>` | `null` | `{ id, name, projectRoot, projectLabel }` |
| Workspace | `workspace/renamed` | `<id>` | `null` | `{ id, name }` |
| Workspace | `workspace/archived` | `<id>` | `null` | `{ id, archivedAt }` |
| Workspace | `workspace/deleted` | `<id>` | `null` | `{ id, name, deletedFiles, reclaimedBytes }` |
| Workspace | `workspace/file-changed` | `<id>` | `null` | `{ workspaceId, paths, source: "client" \| "model" \| "external", event: "create" \| "write" \| "move" \| "delete" }` |
| Storage | `storage/changed` | `null` | `null` | `{ state, scope, quotaBytes, pressureThreshold, headroomBytes, usedBytes, percent, reclaimableBytes, breakdown, measuredAt }` |
| Config | `config/changed` | `<id> \| null` | `<id> \| null` | `{ workspaceId, sessionId?, scope: "service" \| "workspace" \| "session", key }` |
| Functionality | `functionality/changed` | `<id> \| null` | `<id> \| null` | `{ workspaceId, sessionId, family }` (`personas`, `members`, `env`, `skills`, `schedule`, `mcp`) |
| Session | `session/created` | `<id>` | `<id>` | `{ id, workspaceId, workspaceName, projectRoot, projectLabel, name, parentSessionId, origin, kind, lifecycle, persona? }` |
| Session | `session/archived` | `<id>` | `<id>` | `{ id, sessionIds, archivedAt }` |
| Session | `session/deleted` | `<id>` | `<id>` | `{ id, sessionIds }` |
| Session | `session/titled` | `<id>` | `<id>` | `{ id, title }` |
| Session | `session/policy` | `<id>` | `<id>` | `{ sessionId, model, childModel, persona? }` |
| Session | `session/replied` | `<id>` | `<id>` | `{ workspaceId, sessionId, workspaceName, sessionName, loopId, loopSeq, op: "send" \| "done" \| "fail", origin?: "model" \| "_plurnk", target?, uri: "log:///<coordinate>/<op>", reply: { id, coordinate, completion, at, excerpt, continued }, hasData?, attachments?: [{ uri, name, mimeType, contentHash, target? }], repliedToActors?, repliedToMessageIds?, originMessageId? }` |
| Loop & gates | `loop/started` | `<id>` | `<id>` | `{ sessionId, loopId, loopSeq, opening?, session? }` |
| Loop & gates | `loop/parked` | `<id>` | `<id>` | `{ sessionId, loopId, loopSeq, status }` |
| Loop & gates | `loop/proposal` | `<id>` | `<id>` | `ProposalProjection` (`disposition.decision === "review"` opens a client review gate) |
| Loop & gates | `loop/interaction` | `<id>` | `<id>` | `ClientInteractionProjection` |
| Loop & gates | `loop/gate-settled` | `<id>` | `<id>` | `{ kind: "proposal", sessionId, loopId, logEntryId, decision, outcome } \| { kind: "interaction", sessionId, loopId, interactionId, action }` |
| Loop & gates | `loop/terminated` | `<id>` | `<id>` | `{ sessionId, loopId, loopSeq, result, hitMaxTurns, turnIds, attributions, terminatedAt, usage }` |
| Streams | `stream/concluded` | `<id>` | `<id>` | `{ sessionId, entryId, target, subscriptionId, result, scheme, summary, wakeAction, loopSeq?, turnSeq?, sequence? }` |
| Notices | `notice/event` | `<id>` | `<id> \| null` | `{ sessionId, loopId, notice }` |
