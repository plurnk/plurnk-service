# @plurnk/plurnk-contracts

The single authority for PLURNK's session operating card, universal `mcp` wire
tool (`MCP_WIRE_TOOL`), statement AST, shared schemas and types,
runtime-neutral Problems, operation results, Notices, and text coordinates. See
SPEC {§contract-representations}.

## Install

```sh
npm install @plurnk/plurnk-contracts
```

Requires Node.js 26 or newer.

## Contract surfaces

| Surface                         | Authority or public artifact                         |
|---------------------------------|------------------------------------------------------|
| Session operating card          | [`plurnk.md`](plurnk.md)                             |
| Stable behavioral contract      | [`SPEC.md`](SPEC.md)                                 |
| Wire `mcp` tool & statement AST | `SPEC.md` ({§mcp-expressions}); implemented by `@plurnk/plurnk-parser` |
| Shared wire shapes              | `schema/*.json`                                      |
| JavaScript and TypeScript API   | `@plurnk/plurnk-contracts`                           |
| Browser / Node OAuth 2.1 PKCE   | `@plurnk/plurnk-contracts/oauth` ({§client-oauth-pkce}) |
| Application module port         | `@plurnk/plurnk-contracts/port` ({§whitespace-contract}) |
| Published JSON Schemas          | `@plurnk/plurnk-contracts/schema/*.json`             |

JSON Schema owns shared wire shapes, generated TypeScript projects those
shapes, and `@plurnk/plurnk-parser` owns `mcp` tool-call lowering, statement
parsing, and canonical serialization. See SPEC {§contract-representations}.

## Client primitives

Runtime-neutral client primitives (DOM + Node >= 26, zero Node globals) ship at the package root and `/oauth`:

| Export | Contract |
| --- | --- |
| `NotificationsClient`, `parseSseByteStream`, `buildNotificationsUrl` | Streaming `GET /notifications[/<workspace>[/<session>]]` SSE client (`Last-Event-ID` resume, `401` `onUnauthorized` recovery, `?passive=1`, and `service/hibernating` state, {§application-session-observation}). |
| `createWatchState`, `reduceWatchNotification`, `projectWatchOverview` | Deterministic `WatchStore` reducer maintaining workspace/session overview state from `DaemonNotification` envelopes. |
| `BrowserOAuthClient`, `generatePkcePair`, `discoverProtectedResourceMetadata`, `discoverAuthorizationServerMetadata` | Zero-dependency `@plurnk/plurnk-contracts/oauth` PKCE `S256` discovery, callback exchange, bounded `timeoutMs` HTTP/Web-Lock single-flight `refresh_token` rotation across tabs, and `returnTo` normalization ({§client-oauth-pkce}). |
| `validateWorkspaceName`, `assertWorkspaceName`, `parseElicitationSchema`, `buildPromptBlocks` | Canonical workspace identifier validation, MCP/ACPv2 form-elicitation JSON Schema field extraction, and inline `$<skill>` prompt-block splitting ({§client-composer-sigils}). |

## Parser

[`@plurnk/plurnk-parser`](https://github.com/plurnk/plurnk-service/tree/main/plurnk-parser) exports
`PlurnkParser` and `parsePath` and depends on this package for the AST and wire types. A consumer that
validates or presents the wire needs only `@plurnk/plurnk-contracts`.

## Wire validation

```ts
import {
    Problems,
    Validator,
    type OperationResult,
} from "@plurnk/plurnk-contracts";

const problem = Problems.create("scheme:file", "not-found", 404, "Missing.");
const result: OperationResult = { status: 404, problem };

Validator.assertOperationResult(result);
```

Generated wire types, constructors, and validators share the package root entry
point described by SPEC {§text-region}. Owning JSON Schemas use the published
`@plurnk/plurnk-contracts/schema/*.json` subpaths. The root is runtime-neutral, so
a browser type-checks it without Node; the application port that modules consume,
which names Node's HTTP types, is `@plurnk/plurnk-contracts/port` ({§whitespace-contract}).

## Development

```sh
npm run build
npm test
npm run test:installation
```

Generated schema-type and distribution artifacts are rebuilt by `npm run build`.
Change the owning schema rather than editing generated output directly; `mcp`
tool-call lowering and statement parsing live in `@plurnk/plurnk-parser`.

## License

MIT
