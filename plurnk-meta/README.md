# @plurnk/plurnk-meta

Shared foundation across Plurnk packages: first-party `@plurnk/*` extension discovery, strict environment knob readers, the model-facing teaching corpus, ambient HTTP/WebSocket transport with SSRF guards, and physical path containment.

| Slice | Exports | Purpose |
| --- | --- | --- |
| Extension discovery | `Meta.declaresKind` (`"exec" \| "mimetype" \| "module" \| "provider" \| "scheme"`), `readManifest`, `scanKind`, `normalizeAttribution`, `runtimeAttribution`, `composeAttributions`, `packageDirs`, `resolvedPackageDirs`, `nearestNodeModules` | Symlink-aware `node_modules` enumeration, `package.json#plurnk` kind admission, and attribution tag normalization. |
| Environment & spans | `Knob`, `ConfigurationError` (`./configuration-error`), `ResourceEnvironment`, `ErrorDetail`, `observed`, `observedSync` | Fallback-free environment readers (`PLURNK_*`), `PLURNK_<FAMILY>_<alias>` decoding, bounded error previews, and redaction-first OpenTelemetry spans. |
| Teaching corpus | `TEACHING_CORPUS`, `TeachingCorpusSource` | Authored model-facing sources (`skills/plurnk/SKILL.md`, `skills/plurnk/extensibility.md`, `docs/session.md`, `docs/pattern.md`). |
| Outbound HTTP & SSRF | `outboundFetch`, `outboundWebSocket`, `syncAmbientHttp`, `shouldUseAmbientProxy`, `limitResponseBytes`, `ResponseTooLargeError`, `isPublicUrl`, `isPublicAddress`, `createPublicLookup`, `parseHostPatterns`, `matchesHostPatterns`, `GuardBlockedError` | System/extra CA and proxy setup, decoded stream byte ceilings, host-pattern matching, and dial-time public-IP verification. |
| Path containment | `resolvePhysical`, `isWithinDirectory`, `isLexicallyWithinDirectory` | Symlink-resolved physical containment and lexical path checks. |

See [`SPEC.md`](SPEC.md), [`.env.defaults`](.env.defaults), and [`MODEL_DOC_STYLE.md`](../MODEL_DOC_STYLE.md).
