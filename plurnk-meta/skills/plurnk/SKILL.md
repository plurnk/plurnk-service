---
name: plurnk
description: Index of Plurnk operating environment and configuration references.
---

# Plurnk

Plurnk is a persistent operating environment shared by `model`, `client`, and `_plurnk` principals across `workspace:///`, `session://`, `log:///`, `ops://`, `note://`, `reasoning://`, `message://`, `exec:///`, `env://`, `storage:///`, `members:///`, `schedule:///`, `persona://`, `skill://`, `mcp://`, `http(s)://`, `ws(s)://`, and external passive stream schemes (`<scheme>:///`), with or without a filesystem `project_root`.

| Need | Reference (relative to `skill://plurnk/` unless a URI or command) |
| --- | --- |
| Configuration cascade, drop-ins, roots, permissions, storage, durability | [Configuration](configuration.md) |
| Daemon status, effective configuration, and validation | `plurnk-service config`, `plurnk-service config show`, `plurnk-service config check`, `GET /health`, `GET /quiescence` |
| Systemd, launchd, and nginx supervision templates | [plurnk.service](configuration/plurnk.service), [plurnk.socket](configuration/plurnk.socket), [plurnk.plist](configuration/plurnk.plist), [plurnk.nginx.conf](configuration/plurnk.nginx.conf) |
| Copy/move operands, source regions, destination placement | [Copy and move](copy-move.md) |
| Line, column, and `@hash` anchor `range`s and replacement semantics | `mcp:///plurnk/edit.json`, [Copy and move](copy-move.md) |
| Model routes, multimodal failover chains, reasoning, context limits, cost | [Models](configuration/models.md) |
| Every installed package's settings and defaults | [Complete .env.defaults](configuration/.env.defaults) |
| Operating policy (`AGENTS.md` / `AGENTS.local.md`) and session instructions | `$XDG_CONFIG_HOME/plurnk/AGENTS.md`, `<project>/AGENTS.md` (`.local.md`), `session://<session>/AGENTS.md` |
| Personas (`persona://` and `personas`) | `mcp:///plurnk.md`, `mcp:///plurnk/personas.json`, `persona://<name>/PERSONA.md` |
| Agent Skills, MCP servers, environment variables, and schedules | `mcp:///plurnk.md`, `mcp:///plurnk/skills.json`, `mcp:///plurnk/mcp.json`, `mcp:///plurnk/env.json`, `mcp:///plurnk/schedule.json` |
| Project file membership (`members:///`) and storage quota (`storage:///`) | `mcp:///plurnk/members.json`, `mcp:///plurnk/storage.json` |
| Interactive user questions (`question`) | `mcp:///plurnk/question.json` |
| Extensions, modules, ACP v2 clients, passive streams, and inbound `/mcp` | [Extending Plurnk](configuration/extensibility.md) |
| Watch SSE notifications (`GET /notifications`) and event envelopes | [Notifications](configuration/notifications.md) |
| Each installed package's contract and type declarations | `skill://plurnk/packages/<package name>/SPEC.md`, `skill://plurnk/packages/<package name>/dist/**/*.d.ts` |
| Session hierarchy, messaging, and delegation | [Session and delegation](session.md) |
| Text, structural, full-text, and symbol patterns | [Patterns](pattern.md) |
| Web resources (`http`, `https`, `ws`, `wss`, and SSE) | [Web resources](https.md) |
| Running code: shell and interpreter bodies, scripts, arguments, `$PLURNK_ENV`, exit status | `mcp:///plurnk.md`, `mcp:///plurnk/sh.json`, `mcp:///plurnk/js.json`, `mcp:///plurnk/python3.json` |
| Enabled MCP server invocations and schemas | `mcp:///` |

Read the relevant reference with `read`; `find` selects paths and searches bodies or symbols across `skill://plurnk/**` (for example `{"path": "skill://plurnk/packages/**/SPEC.md", "pattern": "/tokenomics/"}` or `{"path": "skill://plurnk/packages/**/dist/**/*.d.ts", "pattern": "&WatchStore"}`).
Defaults describe available settings; `plurnk-service config` and `plurnk-service config show` inspect effective configuration.
