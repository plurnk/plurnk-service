# @plurnk/plurnk-auth

Optional OIDC / OAuth 2.1 resource-server module for `plurnk-service`. When `PLURNK_AUTH_ISSUER` is empty, the module claims no mounts and requires no bearer token; when set, it publishes a `jose`-backed JWKS bearer verifier onto `CredentialAuthority`, serves RFC 9728 metadata at `GET /.well-known/oauth-protected-resource`, and mounts the PKCE completion shell at `/auth/callback` (when `PLURNK_AUTH_CALLBACK` is empty).

| Surface / Knob | Default | Contract |
| --- | --- | --- |
| `/.well-known/oauth-protected-resource` | Unmounted | RFC 9728 JSON (`resource`, `authorization_servers`, `scopes_supported`, `bearer_methods_supported`, `resource_name`). |
| `/auth/callback`, `/auth/callback.js` | `<origin>/auth/callback` | Mounted when `PLURNK_AUTH_ISSUER` is set and `PLURNK_AUTH_CALLBACK` is empty to complete browser OAuth 2.1 PKCE sign-in. |
| `PLURNK_AUTH_ISSUER` | empty | External `https://` OIDC / OAuth 2.1 issuer URL (or loopback `http://`); empty disables authentication. |
| `PLURNK_AUTH_CLIENT_ID` / `PLURNK_AUTH_AUDIENCE` | empty | Required JWT `aud` (`AUDIENCE` falls back to `CLIENT_ID`). |
| `PLURNK_AUTH_CALLBACK` | empty | Explicit browser PKCE redirect URI advertised in `/auth/client-metadata.json` (defaults to `<resource-origin>/auth/callback`). |
| `PLURNK_AUTH_SCOPES` | `"openid profile email"` | Advertised scopes; including any capability scope (`acp`, `files:read[:<ws>]`, `files:write[:<ws>]`) fails tokens without a matching capability closed with `403 insufficient_scope`. |
| `PLURNK_AUTH_USERS` / `PLURNK_AUTH_DELEGATES` | empty | Optional `sub` / verified-`email` admission allowlist, and `sub` allowlist permitted to delegate exterior `_meta.plurnk.actor` speakers. |
| `PLURNK_AUTH_ALLOW_ORIGIN` | `*` | `Access-Control-Allow-Origin` on `/.well-known/oauth-protected-resource` (empty omits CORS). |

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
