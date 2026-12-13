# @plurnk/plurnk-mimetypes-application-pdf

Binary (`binary: true`) `application/pdf` (`.pdf`) handler using a zero-dependency header and page-tree byte scanner without text extraction ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Verifies `%PDF-` header magic (with optional leading UTF-8 BOM) on the `Uint8Array` input. |
| `facts(content)`, `deepJson(content)` | Returns `PdfFacts` (`{ pages, bytes }`, with `pages: null` when the page tree is compressed). |
| `content(content)`, `summary(content)` | Formats page count and byte length (`PDF document, <N> pages, <B> bytes`); raw PDF bytes attach natively on supporting routes. |
