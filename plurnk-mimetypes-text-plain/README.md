# @plurnk/plurnk-mimetypes-text-plain

`text/plain` (`.txt`) and `text/stream` handler registering `BaseHandler` defaults with zero parser dependencies ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `BaseHandler` defaults | Empty structural channels (`symbols: []`, `references: []`, `deepJson: null`); regex and glob match raw lines directly. |
