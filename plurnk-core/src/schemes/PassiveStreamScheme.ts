// Read-only dynamic data scheme face for durable passive-stream schemes ({§stream}).
import type { FindStatement, ParsedPath, ReadStatement } from "@plurnk/plurnk-contracts";
import type {
    EntryAddress,
    ResolvedEditStatement,
    SchemeHandler,
} from "@plurnk/plurnk-schemes";
import { CoreSchemeAdapterBase, type CoreSchemeCallContext } from "../core/CoreSchemeServices.ts";
import { entryCoordinateOf } from "../core/plurnk-uri.ts";
import Results, { type SchemeResult } from "../core/results.ts";
import type { SchemeManifest } from "../core/scheme-types.ts";
import EntryFind from "./_entry-find.ts";
import EntryOps, { type EditResult } from "./_entry-ops.ts";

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

    async read(statement: ReadStatement, ctx: CoreSchemeCallContext): Promise<SchemeResult> {
        const core = this.coreContext(ctx);
        const target = statement.target;
        const address = target?.kind === "url"
            ? entryCoordinateOf(target, this.#manifest.authority ?? "namespace")
            : { authority: "", pathname: "" };
        return EntryOps.readWorkspaceEntry(statement, core, this.#manifest, address, false);
    }

    async find(statement: FindStatement, ctx: CoreSchemeCallContext): Promise<SchemeResult> {
        return EntryFind.findWorkspaceEntries(statement, this.coreContext(ctx), this.#manifest, {});
    }

    async editBatch(_statements: readonly ResolvedEditStatement[], ctx: CoreSchemeCallContext): Promise<EditResult> {
        const core = this.coreContext(ctx);
        return Results.failure(
            `scheme:${this.#manifest.name}`,
            "writer-forbidden",
            403,
            `Writer '${core.writer}' cannot modify passive stream scheme '${this.#manifest.name}'.`,
            { entryId: null, channel: null },
            {
                writer: core.writer,
                scheme: this.#manifest.name,
                allowedWriters: [],
                retryable: false,
            },
        );
    }
}
