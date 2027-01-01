# Notifications and Watch Plane

Plurnk separates read-only Watch state replication (`GET /notifications`) from interactive session control (`/acp`) and MCP resource/tool invalidation (`/mcp`).

## Channel selection

| Need | Endpoint | Mechanism |
| --- | --- | --- |
| Read-only daemon, workspace, or session Watch replication (`Snapshot ⊕ Deltas`), open gates, reply excerpts, and user-facing notices | `GET /notifications[/<workspace>[/<session>]][?event=xyz.plurnk.loop.terminated][&since=now][&passive=1]` | Server-Sent Events (`DaemonNotificationEnvelope.json`) with `xyz.plurnk.notifications.snapshot` hydration and `Last-Event-ID` replay (`@plurnk/plurnk-client-kit` `WatchStore`) |
| Interactive session control, full transcripts (`log/entry`), token/reasoning streaming, live tool progress, and gate resolution | `/acp` | ACP v2 `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call_update`, `available_commands_update`, `config_option_update`, `state_update`), `session/request_permission`, and `elicitation/create` |
| External MCP host tool/resource cache invalidation | `/mcp[/<workspace>[/<session>]]` | Streamable HTTP `subscriptions/listen` and `resources/subscribe` (`notifications/tools/list_changed`, `notifications/resources/list_changed`, `notifications/resources/updated`) |

## Routes, authentication, Watch hydration, and `Last-Event-ID` resume

| Aspect | Contract |
| --- | --- |
| Routes | `/notifications` (daemon-wide), `/notifications/<workspace>` (workspace ID or URL-encoded name), `/notifications/<workspace>/<session>` (session ID or name; subtree `xyz.plurnk.session.archived` and `xyz.plurnk.session.deleted` match descendants) |
| Query parameters | Repeatable or comma-separated `?event=<event>`, `?since=now` for tail-only streaming, and `?passive=0\|1\|true\|false` (`1` / `true` preserves `idleSince` for idle hibernation under `PLURNK_SERVICE_IDLE_EXIT_SEC`); unknown parameters or values fail `400 daemon/notifications/invalid-filter` |
| Authentication & CORS | Loopback-open by default with browser-origin CSRF check; when `PLURNK_AUTH_ISSUER` is set, requires `Authorization: Bearer <token>` (`401` / `403` RFC 9457 Problem Details); `PLURNK_SERVICE_NOTIFICATIONS_ALLOW_ORIGIN` governs `OPTIONS` `204` preflight and `Access-Control-Allow-Origin` |
| Wire frame | `id: <epoch>:<seq>\nevent: <type>\ndata: <CloudEvents 1.0 JSON>\n\n` (`application/cloudevents+json` payload) plus `: heartbeat\n\n` on open and every `PLURNK_SERVICE_NOTIFICATIONS_HEARTBEAT_MS` |
| Watch & replay | Without `?since=now`, cold connects and out-of-window `Last-Event-ID` cursors emit `event: xyz.plurnk.notifications.snapshot` (`reason: "initial" \| "restarted" \| "evicted" \| "malformed"`, bounded by `PLURNK_SERVICE_NOTIFICATIONS_SESSIONS` and `PLURNK_SERVICE_NOTIFICATIONS_EXCERPT_CHARS`) followed by transitions strictly past the snapshot watermark. In-window `Last-Event-ID: <epoch>:<seq>` replays missed transitions from the ring buffer (`PLURNK_SERVICE_NOTIFICATIONS_BUFFER`). With `?since=now`, cold connects skip the snapshot and out-of-window cursors emit `event: xyz.plurnk.notifications.resync` |

## Stream envelope alphabet (`DaemonNotificationEnvelope.json`)

Every `data:` payload is a CNCF CloudEvents 1.0 JSON event (`application/cloudevents+json`) matching `@plurnk/plurnk-contracts/schema/DaemonNotificationEnvelope.json` (`{ specversion: "1.0", id, source, type, time, datacontenttype: "application/json", workspaceid?, sessionid?, data }`) and reduces via `createWatchState`, `reduceWatchNotification`, and `projectWatchOverview`:

| Family | CloudEvents `type` | `workspaceid` | `sessionid` | `data` shape |
| --- | --- | --- | --- | --- |
| Watch control | `xyz.plurnk.notifications.snapshot` | `<id> \| null` | `<id> \| null` | `{ reason, epoch, latestId, workspaces, sessions, proposals, interactions, omitted }` |
| Watch control | `xyz.plurnk.notifications.resync` | `<id> \| null` | `<id> \| null` | `{ reason: "restarted" \| "evicted" \| "malformed", epoch, latestId }` (`?since=now` only) |
| Workspace | `xyz.plurnk.workspace.created` | `<id> \| null` | `null` | `{ id, name, projectRoot, projectLabel }` |
| Workspace | `xyz.plurnk.workspace.renamed` | `<id>` | `null` | `{ id, name }` |
| Workspace | `xyz.plurnk.workspace.archived` | `<id>` | `null` | `{ id, archivedAt }` |
| Workspace | `xyz.plurnk.workspace.deleted` | `<id> \| null` | `null` | `{ id, name, deletedFiles, reclaimedBytes }` |
| Workspace | `xyz.plurnk.workspace.file-changed` | `<id>` | `null` | `{ workspaceId, paths, source: "model" \| "client" \| "external", event: "write" \| "move" \| "delete", actor? }` |
| Workspace | `xyz.plurnk.workspace.entry-changed` | `<id>` | `null` | `{ workspaceId, target, channel?, source: "model" \| "client" \| "_plurnk", event: "create" \| "write" \| "move" \| "delete", revision: string \| null, actor? }` |
| Schedule | `xyz.plurnk.schedule.changed` | `<id>` | `null` | `{ workspaceId, alias, event: "created" \| "updated" \| "triggered" \| "status" \| "removed", status: "open" \| "review" \| "done" \| "fail", owner?, assignee?, occurrence?, actor? }` |
| Storage | `xyz.plurnk.storage.changed` | `<id> \| null` | `null` | `{ state, usedBytes, quotaBytes, percent, reclaimableBytes, workspaceId? }` |
| Service | `xyz.plurnk.service.hibernating` | `null` | `null` | `{ idleSince, nextWakeAt }` |
| Config | `xyz.plurnk.config.changed` | `<id> \| null` | `null` | `{ workspaceId, scope: "service" \| "workspace", key }` |
| Functionality | `xyz.plurnk.functionality.changed` | `<id> \| null` | `<id> \| null` | `{ workspaceId, sessionId, family }` (`personas`, `members`, `env`, `skills`, `schedule`, `mcp`) |
| Session | `xyz.plurnk.session.created` | `<id>` | `<id>` | `{ id, workspaceId, workspaceName, projectRoot, projectLabel, name, parentSessionId, origin, kind, lifecycle, persona?, visibility?, capabilityScope? }` |
| Session | `xyz.plurnk.session.archived` | `<id>` | `<id>` | `{ id, sessionIds, archivedAt }` |
| Session | `xyz.plurnk.session.deleted` | `<id>` | `<id>` | `{ id, sessionIds, reclaimedBytes? }` |
| Session | `xyz.plurnk.session.titled` | `<id>` | `<id>` | `{ id, title }` |
| Session | `xyz.plurnk.session.policy` | `<id>` | `<id>` | `{ sessionId, model, childModel, persona?, visibility?, capabilityScope? }` |
| Session | `xyz.plurnk.session.replied` | `<id>` | `<id>` | `{ workspaceId?, sessionId, workspaceName, sessionName, loopId, loopSeq, op: "send" \| "done" \| "fail", origin?: "model" \| "_plurnk", target?, uri: "log:///<coordinate>/<op>", reply: { id, coordinate, completion, at, excerpt, continued }, hasData?, attachments?: [{ uri, name, mimeType, contentHash, target? }], repliedToActors?, repliedToMessageIds?, originMessageId? }` |
| Loop & gates | `xyz.plurnk.loop.started` | `<id>` | `<id>` | `{ sessionId, loopId, loopSeq, opening?, session?, actor?, actors? }` |
| Loop & gates | `xyz.plurnk.loop.parked` | `<id>` | `<id>` | `{ sessionId, loopId, loopSeq, status }` |
| Loop & gates | `xyz.plurnk.loop.proposal` | `<id>` | `<id>` | `ProposalProjection` (`disposition.decision === "review"` opens a client review gate) |
| Loop & gates | `xyz.plurnk.loop.interaction` | `<id>` | `<id>` | `ClientInteractionProjection` |
| Loop & gates | `xyz.plurnk.loop.gate-settled` | `<id>` | `<id>` | `{ kind: "proposal", sessionId, loopId, logEntryId, decision, outcome, resolvedBy? } \| { kind: "interaction", sessionId, loopId, interactionId, action }` |
| Loop & gates | `xyz.plurnk.loop.terminated` | `<id>` | `<id>` | `{ sessionId, loopId, loopSeq, result, hitMaxTurns, turnIds, attributions, terminatedAt, usage }` |
| Streams | `xyz.plurnk.stream.concluded` | `<id>` | `<id>` | `{ sessionId, entryId, target, subscriptionId, result, scheme, summary, wakeAction, loopSeq?, turnSeq?, sequence? }` |
| Notices | `xyz.plurnk.notice.event` | `<id>` | `<id> \| null` | `{ sessionId, loopId, notice }` |
