# @plurnk/plurnk-mimetypes-application-sarif

`application/sarif+json` (`.sarif`, `.sarif.json`) OASIS SARIF 2.1.0 static-analysis report handler built on `jsonc-parser` and `@plurnk/plurnk-mimetypes-application-json` ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Enforces strict JSON syntax and OASIS SARIF 2.1.0 root structure (`version: "2.1.0"` and `runs` array). |
| `content(content)` | Projects each run and its unsuppressed findings into 1-based `uri:line:column` Markdown with `{0}` placeholder interpolation, rule default severity lookup, and `artifacts[index]` resolution. |
| `summary(content)` | Summarizes total runs, tools, active findings, and suppressed findings in one line. |
| `extractRaw(content)` | Indexes `heading` symbols per run and `field` symbols per finding in the Markdown projection. |
| `deepJson(content)`, `deepXml(content)` | Parsed SARIF 2.1.0 JSON and XML projection for lossless JSONPath and XPath queries. |
| `query(content, dialect, pattern, flags?)` | Resolves JSONPath and XPath matches to exact source spans in the `.sarif` / `.sarif.json` file. |
