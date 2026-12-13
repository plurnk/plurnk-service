# @plurnk/plurnk-mimetypes-text-markdown

`text/markdown` (`.md`, `.markdown`) handler built on `marked`'s lexer and `yaml` frontmatter parsing ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `summary(content)` | Extracts YAML frontmatter `description` or the first paragraph under `## Summary`. |
| `extractRaw(content)` | Emits headings and fenced code blocks nested by heading hierarchy. |
| `deepJson(content)` | Block-token AST with exact source spans for JSONPath and XPath queries. |
