# @plurnk/plurnk-mimetypes-text-html

`text/html` (`.html`, `.htm`) and `application/xhtml+xml` (`.xhtml`) handler built on `parse5`, `xpath` / `@xmldom/xmldom`, `@mozilla/readability`, and `linkedom`, configured by `PLURNK_MIMETYPES_HTML_WRAP_COLUMNS` (`100` default; `0` disables wrapping; [`.env.defaults`](.env.defaults), [`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `content(content)` | Extracts readable page Markdown wrapped to `PLURNK_MIMETYPES_HTML_WRAP_COLUMNS` columns. |
| `extractRaw(content)` | Emits headings (`<title>` fallback) and code blocks as structural symbols. |
| `deepJson(content)` | Projects the `parse5` DOM tree into nested JSON nodes. |
| `query(content, dialect, pattern, flags?)` | Evaluates XPath and JSONPath over the parsed tree with source spans (regex/glob match raw markup). |
| `projectionConfiguration()` | Binds `PLURNK_MIMETYPES_HTML_WRAP_COLUMNS` into cached projection identity. |
