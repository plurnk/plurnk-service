# python3

Runs Python 3 via `python3 -c` (inline `text`) or `python3 <script>` (`script` with optional `args: string[]`, including `session://` and `skill://` targets).

- Examples: `{"text": "import sys; print(sys.version)"}` or `{"script": "tools/report.py", "args": ["--help"]}`.
- Native skill scripts retain sibling imports and source-relative assets; environment (including per-command `os.environ["PLURNK_ENV"]`), `cwd`, `#stdout`/`#stderr` channels, and `exitCode` follow `mcp:///plurnk/sh.json`.
