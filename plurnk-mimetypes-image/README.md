# @plurnk/plurnk-mimetypes-image

Binary (`binary: true`) raster image handler for `image/png` (`.png`), `image/jpeg` (`.jpg`, `.jpeg`), `image/gif` (`.gif`), and `image/webp` (`.webp`), built on a binary header scanner and `exifreader` without pixel decoding ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Verifies format-specific magic bytes on the `Uint8Array` input. |
| `facts(content)`, `deepJson(content)` | Returns `ImageFacts` (`{ format, width, height, bytes, exif? }`). |
| `summary(content)` | Single-line format, pixel dimensions, byte size, and optional `ImageDescription` summary. |
| `content(content)`, `toText(content)` | Header summary plus normalized EXIF key-value lines for model reading and regex/glob matching. |
