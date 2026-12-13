# @plurnk/plurnk-contracts

Single authority for Plurnk's session operating card ([`plurnk.md`](plurnk.md)), universal `mcp` wire tool (`MCP_WIRE_TOOL`), statement AST, shared JSON Schemas and generated TypeScript types, RFC 9457 Problems, operation results, capability/origin admission helpers, and runtime-neutral client primitives. (`@plurnk/plurnk-parser` owns `mcp` tool-call lowering and statement parsing.)

## Entry points

| Subpath / Artifact | Surface |
| --- | --- |
| `@plurnk/plurnk-contracts` | Runtime-neutral (DOM + Node >= 26) generated wire types, `Validator`, `Problems`, `MCP_WIRE_TOOL`, capability scopes, HTTP/origin admission, `WatchStore`, `NotificationsClient`, and composer helpers. |
| `@plurnk/plurnk-contracts/oauth` | Zero-dependency OAuth 2.1 PKCE `S256` client (`BrowserOAuthClient`, `generatePkcePair`, `discoverProtectedResourceMetadata`, `discoverAuthorizationServerMetadata`, `SingleFlightRefresh`). |
| `@plurnk/plurnk-contracts/port` | Node-bound `ApplicationPort` and `CredentialAuthority` consumed by daemon modules. |
| `@plurnk/plurnk-contracts/schema/*.json` | Authoritative published JSON Schemas (`npm run build` regenerates TypeScript projections). |
| [`plurnk.md`](plurnk.md), [`SPEC.md`](SPEC.md), [`.env.defaults`](.env.defaults) | Session operating card, behavioral specification, and shared listener/card defaults. |

## Key exports

| Slice | Exports |
| --- | --- |
| Validation & Problems | `Validator`, `Problems`, `PlurnkParseError`, `PathSyntax`, `TurnDisposition`, `renderJsonResult`, `formatJsonDocument` |
| Capability & HTTP admission | `parseCapabilityScope`, `evaluatePrincipalCapabilities`, `effectiveWorkspaceFileAccess`, `admitBearerRequest`, `admitBrowserOrigin`, `buildCorsHeaders`, `createInsufficientScopeRefusal` |
| Notifications & watch state | `NotificationsClient`, `parseSseByteStream`, `buildNotificationsUrl`, `createWatchState`, `hydrateWatchState`, `reduceWatchNotification`, `projectWatchOverview` |
| Client & composer helpers | `INTERACTIVE_COMMANDS`, `classifyComposerInput`, `completeInteractiveCommand`, `buildPromptBlocks`, `parseElicitationSchema`, `validateWorkspaceName`, `assertWorkspaceName`, `classifyMimetype` |

```ts
import { Problems, Validator, type OperationResult } from "@plurnk/plurnk-contracts";

const result: OperationResult = {
    status: 404,
    problem: Problems.create("scheme:file", "not-found", 404, "Missing."),
};
Validator.assertOperationResult(result);
```
