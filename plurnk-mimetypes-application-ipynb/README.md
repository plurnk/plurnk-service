# @plurnk/plurnk-mimetypes-application-ipynb

`application/x-ipynb+json` (`.ipynb`) Jupyter notebook handler built on `jsonc-parser` and `@plurnk/plurnk-mimetypes-application-json` ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Enforces strict JSON notebook syntax and cell structure. |
| `content(content)` | Projects Markdown cells verbatim, fences code cells in the kernel language, folds text outputs, and omits embedded images. |
| `extractRaw(content)` | Indexes `heading` symbols from Markdown cells and `module` symbols from code cells. |
| `deepJson(content)`, `deepXml(content)` | Parsed notebook JSON and XML projection for JSONPath and XPath queries. |
| `query(content, dialect, pattern, flags?)` | Resolves JSONPath and XPath matches to exact source spans in the `.ipynb` file. |
