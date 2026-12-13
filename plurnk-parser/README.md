# @plurnk/plurnk-parser

Wire `mcp` tool-call lowerer, statement parser, canonical serializer, and target path decomposer implementing `@plurnk/plurnk-contracts`. Imported only by the service execution path (`plurnk-core`, `plurnk-acp`, `plurnk-mcp`, and `plurnk-execs`).

```ts
import { PlurnkParser } from "@plurnk/plurnk-parser";

const result = PlurnkParser.lowerMcpCall({
    name: "mcp",
    arguments: { server: "plurnk", tool: "read", arguments: { path: "README.md" } },
});
```

| Export | Contract |
| --- | --- |
| `PlurnkParser.lowerMcpCall(call, options?)` | Lowers one wire `{ name: "mcp", arguments }` call (`"model"` tier recovery by default) into an ordered `ParseResult` of `statement` and `error` items. |
| `PlurnkParser.lowerToolCall(service, tool, args?, options?)` | Lowers one inbound `/mcp` tool call (`"statements"` tier by default). |
| `PlurnkParser.parseStatements(input, options?)` | Parses client or internal `<server>.<tool>({...})` statement blocks and trailing `// aside` comments. |
| `PlurnkParser.toMcpCall(statement)` | Projects a `PlurnkStatement` back to canonical `{ server, tool, aside, arguments }` (`aside: ""` when absent). |
| `PlurnkParser.stringify(statements)` | Serializes `PlurnkStatement[]` into canonical `<server>.<tool>({}) // aside` source lines (`PlurnkParser.NO_VALID_EXPRESSION` names empty wire turns). |
| `parsePath(raw, pos?)`, `targetMembers(raw, options?)` | Decomposes a single local path or URI and splits top-level multi-target groups while preserving globs. |

## CLI

```sh
plurnk-parser [file]   # parse <server>.<tool>({...}) statements from file, or stdin when omitted / '-'
```

Runs `PlurnkParser.parseStatements`, prints the `ParseResult` JSON (`RegExp` serialized via `.toString()`), and exits `0` when `result.items` contains no `{ kind: "error" }` entry or `1` when any `{ kind: "error" }` entry is present (including unparsed trailing input). See [`SPEC.md`](SPEC.md).
