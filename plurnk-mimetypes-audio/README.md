# @plurnk/plurnk-mimetypes-audio

Binary (`binary: true`) audio handler for `audio/wav` (`.wav`), `audio/x-wav`, `audio/vnd.wave`, `audio/mpeg` (`.mp3`), `audio/flac` (`.flac`), `audio/ogg` (`.ogg`, `.oga`, `.opus`), `audio/mp4` (`.m4a`), `audio/aac` (`.aac`), `audio/webm`, and `audio/aiff` (`.aiff`, `.aif`), built on `music-metadata` without sample decoding or transcription ([`SPEC.md`](SPEC.md)).

| Hook | Projection |
| --- | --- |
| `validate(content)` | Verifies that `music-metadata` identifies a container and audio channel count in the `Uint8Array` input. |
| `facts(content)`, `deepJson(content)` | Returns `AudioFacts` (`{ format, duration, bytes }`, with `duration` in seconds or `null`). |
| `content(content)`, `summary(content)` | Formats container, duration, and byte length (`<format> audio[, <duration> s], <bytes> bytes`); raw bytes attach natively on audio-capable routes. |
