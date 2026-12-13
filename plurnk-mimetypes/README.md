# @plurnk/plurnk-mimetypes

Framework, registry, and structural projection service for `@plurnk/plurnk-mimetypes-*` format handlers and `@plurnk/plurnk-mimetypes-grammar-*` Tree-sitter grammar packages.

## Entry points

| Subpath / Binary | Surface |
| --- | --- |
| `@plurnk/plurnk-mimetypes` | Full orchestrator (`Mimetypes`, `BaseHandler`, `TreeSitterExtractor`, `AntlrExtractor`, `withExtractor`, `detect`, `discover`, `format`, `buildTree`, `collectReferences`, `runCompile`, and regex/glob/JSONPath/XPath query engines). |
| `@plurnk/plurnk-mimetypes/runtime` | Lightweight runtime entry (`Mimetypes`, `BaseHandler`, `detect`, `discover`, `TextCoordinates`, `classifyMimetype`, `queryGlob`, `queryRegex`) deferring `json-p3`, `@xmldom/xmldom`, `xpath`, and `web-tree-sitter` until structural projection runs. |
| `@plurnk/plurnk-mimetypes/conformance` | Test-only handler and reference conformance harness (`assertHandlerConformance`), keeping `node:assert` out of runtime bundles. |
| `plurnk-mimetypes-compile` | CLI compiling ANTLR `grammar/*.g4` sources into `src/generated/` via optional peer `antlr-ng`. |

```ts
import { Mimetypes } from "@plurnk/plurnk-mimetypes";

const mimetypes = new Mimetypes({ defaultMimetype: "text/markdown" });
const result = await mimetypes.process({ path: "src/main.py" }, { channels: ["symbols", "references"] });
await mimetypes.dispose();
```

When a detected language's `@plurnk/plurnk-mimetypes-grammar-*` package is not installed, `process()` degrades cleanly with `grammarMissing` populated (or throws `GrammarNotInstalledError` under `{ strict: true }`).

## Handler contract

First-party `@plurnk/*` handler packages declare `plurnk: { "kind": "mimetype", "binary"?: true, "handlers": [{ "name", "revision", "glyph", "extensions" }] }` in `package.json` and default-export a `BaseHandler` subclass overriding only supported hooks:

| Hook | Projection |
| --- | --- |
| `extractRaw(content)` | `symbols` (`MimeSymbol[]`, default `[]`) |
| `references(content)` | `references` (`MimeRef[]`, default `[]`) |
| `deepJson(content)` / `deepXml(content)` | `deepJson` (JSONPath target) and `deepXml` (XPath target) |
| `content(content)` / `toText(content)` | Derived model-readable text and binary regex/glob text projection |
| `summary(content)` / `facts(content)` | Discovery summary string and structured format facts (`Record<string, unknown>`) |
| `validate(content)` / `query(...)` | Malformed-input rejection (`MimetypeInputError`) and custom body-matcher dispatch |
| `projectionConfiguration()` | Effective knob state string included in cached projection identity |

## Environment (`.env.defaults`)

- `PLURNK_MIMETYPES_BINARY_INPUT_MAX_BYTES` (default `104857600`; `-1` = unbounded): maximum source bytes admitted per binary-handler invocation before rejecting with `MimetypeInputLimitError`.

See [`SPEC.md`](SPEC.md) and [`.env.defaults`](.env.defaults).
