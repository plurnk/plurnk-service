# @plurnk/plurnk-mimetypes-text-csv

`text/csv` (`.csv`) handler built on a zero-dependency RFC 4180 tokenizer ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Verifies balanced quotes and uniform column counts across all records (LF, CR, and CRLF). |
| `extractRaw(content)` | Emits one `field` symbol per header column spanning the header record. |
| `deepJson(content)`, `deepXml(content)` | Array of header-keyed row objects and XML projection for JSONPath and XPath queries. |
| `query(content, dialect, pattern, flags?)` | Maps JSONPath and XPath matches to exact source line ranges, including multi-line quoted fields. |
