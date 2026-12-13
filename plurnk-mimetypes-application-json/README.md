# @plurnk/plurnk-mimetypes-application-json

`application/json` (`.json`) and `application/jsonc` (`.jsonc`) handler built on `jsonc-parser`, also exporting `JsonSource` for JSON Pointer-to-`TextRegion` mapping ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Enforces strict RFC 8259 grammar for `application/json` and admits comments/trailing commas for `application/jsonc`. |
| `extractRaw(content)` | Emits every object key at every depth as a `field` symbol with its container path. |
| `deepJson(content)`, `deepXml(content)` | Parsed JSON value and XML projection for JSONPath and XPath queries. |
| `query(content, dialect, pattern, flags?)` | Maps JSONPath and XPath matches via `JsonSource` to exact lexical source spans. |
