# @plurnk/plurnk-mimetypes-application-jsonl

`application/jsonl` (`.jsonl`, `.ndjson`) JSON Lines handler built on `jsonc-parser` and `JsonSource` from `@plurnk/plurnk-mimetypes-application-json` ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `extractRaw(content)` | Emits one `field` symbol per distinct top-level record key (bounded by schema width rather than line count). |
| `deepJson(content)`, `deepXml(content)` | Array of parsed line records and its XML projection for JSONPath and XPath queries. |
| `query(content, dialect, pattern, flags?)` | Resolves JSONPath and XPath matches to the owning physical line and nested value span. |
