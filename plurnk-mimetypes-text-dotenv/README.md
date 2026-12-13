# @plurnk/plurnk-mimetypes-text-dotenv

`text/x-dotenv` (`.env`, `.env.local`, `.env.development`, `.env.production`, `.env.test`, `.env.example`) handler built on Node's `util.parseEnv` ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `extractRaw(content)` | Emits each recognized variable assignment as a `constant` symbol spanning its source lines. |
| `deepJson(content)`, `deepXml(content)` | Unredacted `{ KEY: value }` map (quotes, inline comments, and multiline values resolved) and XML projection. |
| `query(content, dialect, pattern, flags?)` | Evaluates JSONPath and XPath against the parsed map with exact assignment source spans. |
