# `copy` and `move`

## Summary

Copy or move files, workspace entries, streams, or scoped text regions.

`from` is the source; `to` is the destination. Each endpoint accepts a path string or `{"path": "example.md", "range"?: "1,10", "pattern"?: "foo", "headers"?: {"Accept": "text/plain"}}`.

| Operand | No `range` | With `range` |
| --- | --- | --- |
| `from` | Whole selected channel | Selected text, without receipt line numbers or hashes |
| `to` | Create (`304` when identical, `409` conflict when different content already exists) | Replace the selected region; `"0"` prepends, `"-1"` appends, `"1,-1"` replaces all |

- `copy` (for example `{"from": {"path": "workspace:///src.md", "range": "2,3"}, "to": "workspace:///slice.md"}` or `{"from": {"path": "workspace:///src.md", "range": "1"}, "to": {"path": "workspace:///slice.md", "range": "-1"}}`) leaves `from` unchanged.
- `move` (for example `{"from": "workspace:///slice.md", "to": "workspace:///archive.md"}`) removes the selected source region or channel after `to` succeeds (if source removal conflicts after `to` is written, the receipt reports the completed destination write).
- Streams support `copy` (`exec:///<runtime>/<id>#stdout`); `move` applies to mutable files, entries, and curatable `log:///` items (curating the `log:///` source as `kill` does).
- Transfers preserve content verbatim without converting incompatible mimetypes.
