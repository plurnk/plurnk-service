// Read-only dynamic data scheme face for durable passive-stream schemes ({§stream}).
import type { FindStatement, ParsedPath } from "@plurnk/plurnk-contracts";
import type {
    EntryAddress,
    SchemeHandler,
} from "@plurnk/plurnk-schemes";
import { CoreSchemeAdapterBase, type CoreSchemeCallContext } from "../core/CoreSchemeServices.ts";
import { entryCoordinateOf } from "../core/plurnk-uri.ts";
import type { SchemeResult } from "../core/results.ts";
import type { SchemeManifest } from "../core/scheme-types.ts";
import EntryFind from "./_entry-find.ts";

export default class PassiveStreamScheme extends CoreSchemeAdapterBase implements SchemeHandler {
    readonly #manifest: SchemeManifest;

    constructor(manifest: SchemeManifest) {
        super();
        this.#manifest = manifest;
    }

    get manifest(): SchemeManifest {
        return { ...this.#manifest };
    }

    async resolveEntryAddress(target: ParsedPath): Promise<EntryAddress | null> {
        return target.kind === "url"
            ? entryCoordinateOf(target, this.#manifest.authority ?? "namespace")
            : null;
    }

    async find(statement: FindStatement, ctx: CoreSchemeCallContext): Promise<SchemeResult> {
        return EntryFind.findWorkspaceEntries(statement, this.coreContext(ctx), this.#manifest, {});
    }
}
