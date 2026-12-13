# @plurnk/plurnk-mimetypes-text-diff

`text/x-diff` (`.diff`, `.patch`) unified and combined diff handler built on a zero-dependency line-budget scanner ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `extractRaw(content)` | Emits one `module` symbol per file section and one `field` symbol per hunk. |
| `deepJson(content)` | Structured tree of file sections, hunks, and per-file line counts for JSONPath and XPath queries. |
