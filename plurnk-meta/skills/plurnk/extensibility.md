# Extending Plurnk

## Summary

Plurnk integrates and extends through configuration, personas, Agent Skills, MCP servers, passive streams, ACP v2 clients, inbound `/mcp` hosts, notification consumers, and `@plurnk/*` or operator-authorized (`PLURNK_SERVICE_EXTENSIONS`) extension packages and daemon modules.

## Choosing a surface

Surfaces run from least to most code and trust:

- **Configuration**: when a setting in the `.env` / `conf.d/*.conf` cascade or a root tier in `PLURNK_SERVICE_ROOTS` suffices.
- **Operating policy** (`AGENTS.md` / `AGENTS.local.md`): when standing instructions apply across a user environment, project, or session (`session://<session>/AGENTS.md`).
- **A persona** (`persona://<name>/PERSONA.md`): when a reusable identity, optional model/effort route, and instruction body are bound to a session (`work`/`fork` `persona`, `schedule` `persona`, or client session options).
- **A skill** (`<root>/.agents/skills/<name>/SKILL.md`): when a task needs reference docs or scripts run with existing runtimes (`sh`, `js`, `python3`).
- **An MCP server** (`.agents/mcp.json`, `mcp.d/*.json`, or `mcp` tool on `plurnk`): when Plurnk calls external tools, resources, or prompts from a `stdio` process or `streamable-http` endpoint without modifying the daemon (`{"discover": "sqlite"}` on `plurnk` `mcp` searches `PLURNK_MCP_REGISTRY_URL` up to `PLURNK_MCP_REGISTRY_LIMIT`; `mcp:///plurnk/mcp.json`).
- **A passive stream** (`stream.append` / `stream.close` on `/acp`): when an external bridge or webhook pushes continuous events into a durable, line-segmented read-only `<scheme>:///` entry without waking idle sessions.
- **An ACP v2 client or inbound `/mcp` host** (`/acp` or `/mcp`): when an external application, IDE, or chat bridge drives sessions, prompts, tool calls, or permission gates from outside the daemon.
- **A notification consumer** (`GET /notifications`): when an external watcher replicates workspace/session Watch state or reacts to `DaemonNotification` SSE events (`skill://plurnk/configuration/notifications.md`).
- **An extension package** (`package.json#plurnk`): when adding a built-in runtime (`exec`), address scheme (`scheme`), media-type reader (`mimetype`), model provider (`provider`), or daemon module (`module`) discovered from the daemon's own `node_modules` at startup (`@plurnk/*` automatically; third-party package names when listed in host-only `PLURNK_SERVICE_EXTENSIONS`).
- **A `DaemonModule`** (`@plurnk/plurnk-modules`): when composing a functionality family, listener mount (`mounts` + optional `surfaces`), or lifecycle observer via `@plurnk/plurnk-service`.

## Surfaces and wire shapes

| Surface | Location / wire shape | Model or client surface | In-daemon code |
| --- | --- | --- | --- |
| Persona | `<name>.md`, `<name>/PERSONA.md`, or `personas` tool | `persona://<name>/PERSONA.md` | none |
| Skill | `<root>/.agents/skills/<name>/SKILL.md` or `skills` tool | `skill://<name>/` | none |
| MCP server | `.agents/mcp.json`, `mcp.d/*.json`, or `mcp` tool (`stdio` or `streamable-http`) | `server: "<server>"`, `mcp:///servers/<server>`, and `<server>://` | none |
| Passive stream | ACP `stream.append` / `stream.close` (`?passive=1` preserves `idleSince`) | Read-only `<scheme>:///<path>[#<channel>]` (FIFO rotation via `PLURNK_SERVICE_RETAIN_STREAM_*`) | none |
| Inbound `/mcp` | Streamable HTTP at `/mcp[/<workspace>[/<session>]]` | MCP `tools/list`, `tools/call`, `resources/read`, `resources/subscribe`, `subscriptions/listen` | none |
| ACP v2 client | WebSocket or Streamable HTTP JSON-RPC 2.0 at `/acp` (`PLURNK_HOST`:`PLURNK_PORT`; loopback-open by default, or `Authorization: Bearer <jwt>` when `PLURNK_AUTH_ISSUER` is set) | `conn.agent.request`: `initialize` (`{ protocolVersion: 2, info }`), `session/new` (`{ cwd, mcpServers? }` or `_meta.plurnk.workspace` → `{ sessionId: "<workspaceId>#<name>", configOptions?, availableCommands? }`), `session/resume` (`{ sessionId, cwd, mcpServers? }`), `session/prompt` (`{ sessionId, prompt: [{ type: "text", text }] }` → `{ messageId }`; completion arrives via `state_update`), `session/close`; `conn.agent.notify`: `session/cancel` (`{ sessionId }`); client handlers: `session/update` (`agent_message_chunk`, `agent_thought_chunk`, `tool_call_update`, `state_update`), `session/request_permission`, `elicitation/create` | none |
| Notification stream | `GET /notifications[/<workspace>[/<session>]][?event=loop/terminated][&since=now][&passive=1]` SSE | `notifications/snapshot`, `notifications/resync`, and 22 `DaemonNotificationEvent`s in `DaemonNotificationEnvelope.json` (`skill://plurnk/configuration/notifications.md`) | none |
| Extension package | `package.json#plurnk` in daemon `node_modules`: `kind: "exec"`, `"scheme"`, `"mimetype"`, `"provider"`, or `"module"` (`@plurnk/*` or listed in `PLURNK_SERVICE_EXTENSIONS`) | built-in runtime, scheme, media-type reader, model provider, or daemon module | in-process |
| `DaemonModule` | `@plurnk/plurnk-modules` `./module` export: `mounts`, `surfaces?`, `setup(seam)`, `start(port)`, `stop()`, `close()` | daemon functionality family or listener mount | in-process |

## Examples

ACP v2 client (`@agentclientprotocol/sdk` over WebSocket at `/acp`; `createHttpStream` from `@agentclientprotocol/sdk/experimental/http-client` connects over HTTP):

```js
import { WebSocket } from "ws";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { createWebSocketStream } from "@agentclientprotocol/sdk/experimental/ws-client";
const headers = bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {};
const app = client()
    .onNotification(methods.client.session.update, ({ params: { sessionId, update } }) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") onChunk(sessionId, update.content.text);
        if (update.sessionUpdate === "state_update" && update.state === "idle") onIdle(sessionId, update.stopReason);
    })
    .onRequest(methods.client.session.requestPermission, async ({ params }) => ({ outcome: { outcome: "selected", optionId: params.options[0]?.optionId ?? "allow_once" } }))
    .onRequest(methods.client.elicitation.create, async () => ({ action: "cancel" }));
const conn = app.connect(createWebSocketStream(acpWsUrl, { WebSocket, headers }));
await conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, info: { name: "acme-client", version: "1.0.0" } });
const { sessionId } = await conn.agent.request(methods.agent.session.new, { cwd: "/srv/acme", mcpServers: [] });
const { messageId } = await conn.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: "text", text: "Hello." }] });
```

Notification SSE consumer (`GET /notifications?event=loop/terminated&since=now` for tail-only terminal events, or omit `since=now` for an initial `notifications/snapshot`):

```js
const res = await fetch(`${httpOrigin}/notifications?event=loop/terminated&since=now`, { headers });
let buffer = "";
for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    for (let idx; (idx = buffer.indexOf("\n\n")) !== -1; buffer = buffer.slice(idx + 2)) {
        const dataLine = buffer.slice(0, idx).split("\n").find((line) => line.startsWith("data: "));
        if (!dataLine) continue;
        const { event, workspaceId, sessionId, data } = JSON.parse(dataLine.slice(6));
        if (event === "loop/terminated") onLoopTerminated({ workspaceId, sessionId, status: data.result.status, problem: data.result.problem });
    }
}
```

First-party `@plurnk/*` scheme `package.json` and static `DaemonModule` `./module` export:

```json
{ "name": "@plurnk/plurnk-schemes-notes", "type": "module", "exports": { ".": "./dist/index.js" }, "plurnk": { "kind": "scheme", "name": "notes" } }
```

```js
export default () => ({ mounts: ["/events"], setup(seam) {}, start(port) { port.registerHttpRoute("/events", (req, res) => res.writeHead(202).end()); }, stop() {}, async close() {} });
```

## Contracts

`skill://plurnk/packages/<package name>/SPEC.md` and sibling `dist/**/*.d.ts` hold each installed `@plurnk/*` package's contract (`@plurnk/plurnk-acp`, `@plurnk/plurnk-auth`, `@plurnk/plurnk-mcp`, `@plurnk/plurnk-modules`, `@plurnk/plurnk-execs`, `@plurnk/plurnk-schemes`, `@plurnk/plurnk-mimetypes`, `@plurnk/plurnk-providers`, and `@plurnk/plurnk-contracts/dist/src/{ApplicationNotifications,ApplicationPort}.d.ts`), and `skill://plurnk/packages/@agentclientprotocol/sdk/{package.json,dist/**}` holds the ACP v2 SDK declarations; `find` searches headings and symbols across `skill://plurnk/packages/**`.
