# @plurnk/plurnk-schemes

Framework and author contract for first-party `@plurnk/plurnk-schemes-*` URI handler packages and daemon module scheme/resource-tree registration seams.

## Manifest declaration

Declare either a single default-exported scheme (`plurnk.name`) or multiple named root exports (`plurnk.schemes`) in `package.json`:

```json
{ "plurnk": { "kind": "scheme", "name": "foo" } }
```

```json
{
  "plurnk": {
    "kind": "scheme",
    "schemes": [
      { "name": "https", "export": "default" },
      { "name": "wss", "export": "Ws" }
    ]
  }
}
```

Each handler exposes a closed `SchemeManifest` (`Manifest.of`, optional `docs/<name>.md` materialized at `plurnk:///<name>.md`) and implements `SchemeHandler` (`prepareRepresentation`, `prepareFind`, `find`, `editBatch`, `send`, `exec`, `kill`, `applyResolution`) over the injected `SchemeCtx` capability interface.

## Exports

| Slice | Exports |
| --- | --- |
| Handler, manifest, & discovery | `SchemeHandler`, `SchemeManifest`, `Manifest`, `SchemeCtx`, `SchemeAddressCtx`, `ResolvedEditStatement`, `SchemeDiscovery` (`SchemeDiscovery.discover`) |
| Module seams & facets | `SchemeRegistrationSeam`, `ResourceTreeRegistrationSeam`, `ResourceTree`, `RuntimeSchemeFacet`, `FunctionalityResourceFacet`, `MessageScheme`, `MessageAttachments`, `OutputScheme` |
| Byte sources & web materialization | `ByteSource`, `FileByteSource`, `GeneratedByteSource`, `ResourceNames`, `WebMaterializer`, `WebMaterializationError` |
| Slicing, matching, & results | `Slicer`, `Matcher`, `MimetypeClassifier`, `PathMimetype`, `TEXT_PRIMITIVE_MIMETYPE`, `Results`, `InvalidOperationResultError`, `ProjectionInputLimitError`, `PacketSections`, `Summarize`, `EntryCoordinates`, `NetworkAddress`, `PathSyntax` |

See [`SPEC.md`](SPEC.md).
