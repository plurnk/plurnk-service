# @plurnk/plurnk-mimetypes-text-ini

`text/x-ini` (`.ini`, `.cfg`, `setup.cfg`, `tox.ini`, `pytest.ini`, `.editorconfig`, `.flake8`, `.pylintrc`, `.npmrc`, `.gitmodules`) handler built on a zero-dependency single-pass line scanner ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `extractRaw(content)` | Emits sections as `module` symbols and keys as `field` symbols. |
| `deepJson(content)`, `deepXml(content)` | Nested `{ section: { key: value } }` object and XML projection for JSONPath and XPath queries. |
| `query(content, dialect, pattern, flags?)` | Maps JSONPath and XPath matches to exact lexical source spans. |
