# @plurnk/plurnk-mimetypes-application-xml

`application/xml` (`.xml`) and `text/xml` handler built on `@xmldom/xmldom`, `xpath`, and `@lezer/xml` ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `extractRaw(content)` | Emits the root element and its immediate child elements with `@lezer/xml` source spans. |
| `deepJson(content)` | Projects the XML DOM into nested JSON objects for JSONPath queries. |
| `parseIssues(content)` | Counts recoverable `@xmldom/xmldom` parse diagnostics without aborting text search on malformed markup. |
| `query(content, dialect, pattern, flags?)` | Evaluates XPath 1.0 and JSONPath against the DOM and maps matched nodes to exact lexical source spans. |
