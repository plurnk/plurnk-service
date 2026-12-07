# js

Runs JavaScript via `node -e` (inline `text`) or `node <script>` (`script` with optional `args: string[]`, including `session://` and `skill://` targets).

- Examples: `{"text": "console.log(process.version)"}` or `{"script": "tool.js", "args": ["--dry-run"]}`.
- Relative `import` / `require` resolves from the script; relative filesystem paths resolve from `cwd` (project root by default).
- Environment (including per-command `process.env.PLURNK_ENV`), `cwd`, `#stdout`/`#stderr` channels, and `exitCode` follow `mcp:///plurnk/sh.json`.
