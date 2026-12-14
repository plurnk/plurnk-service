# SARIF 2.1.0 handler

## §sarif-reading SARIF 2.1.0 projections, findings, and JSON source

| Surface | Contract |
| --- | --- |
| `validate` | `JSON.parse` strict JSON gate plus OASIS SARIF 2.1.0 root shape (`version === "2.1.0"` and `Array.isArray(runs)`). |
| `content` | Compact triage Markdown ({§mimetype-handler-contract}): one `## Run <N>: <tool>[ <version>] (<active> result[s][, <suppressed> suppressed])` section per run, followed by `_No active findings._` when empty or one bullet per unsuppressed result (`- [<level>] <ruleId> — <uri>[:<startLine>[:<startColumn>[-<endLine>:<endColumn>]]] — <message>[ (fix: <description>)]`), resolving `{0}`..`{k}` `message.arguments`, `tool.driver.rules[].defaultConfiguration.level` fallbacks, and `run.artifacts[index]` URIs directly in 1-based `{§text-coordinates}`. Non-SARIF input degrades to `undefined`. |
| `summary` | One-line rollup naming run count, tool driver names, active finding count, and suppressed count when present. |
| `extractRaw` | Symbols index into the Markdown projection: each run header is a `heading` (`level: 2`) spanning its run section, and each active finding line is a `field` (`container` set to the enclosing run heading name). Non-SARIF input answers `[]`. |
| `deepJson` | The parsed SARIF 2.1.0 JSON object verbatim (`null` when not a valid SARIF 2.1.0 root object). |
| JSONPath / XPath | Carry regions in the raw `.sarif` / `.sarif.json` document through `jsonc-parser` offsets ({§mimetype-query}); computed XPath scalars are locator-only. |

Raw source remains unchanged; binary input is decoded as UTF-8 for projections and query regions resolve from string input.
