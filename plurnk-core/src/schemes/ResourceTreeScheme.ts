import { errnoCode, PathSyntax, type FindStatement, type KillStatement, type ParsedPath } from "@plurnk/plurnk-contracts";
import { MimetypeInputLimitError } from "@plurnk/plurnk-mimetypes/runtime";
import {
    GeneratedByteSource,
    type ByteSource,
    type EditBatchResult,
    type EntryAddress,
    type EntryCoordinate,
    type RepresentationPreparationRequest,
    type RepresentationPreparationResult,
    type ResolvedEditStatement,
    type SchemeCtx,
    type SchemeHandler,
    type SchemeManifest,
    type SchemeResult,
    type ResourceTreeSource,
} from "@plurnk/plurnk-schemes";
import { CoreSchemeAdapterBase, type CoreSchemeCallContext } from "../core/CoreSchemeServices.ts";
import type { PlurnkSchemeContext } from "../core/scheme-types.ts";
import { entryCoordinateOf } from "../core/plurnk-uri.ts";
import FileMaterialization from "../core/file-materialization.ts";
import MimetypeBinary from "../content/mimetype-binary.ts";
import Results from "../core/results.ts";
import EntryCrud from "./_entry-crud.ts";
import EntryFind, { emptyFindFields, type FindResult } from "./_entry-find.ts";
import { pathScope, pathScopeMatches } from "./_path-scope.ts";

class SourceRefusal extends Error {
    readonly result: RepresentationPreparationResult;

    constructor(result: RepresentationPreparationResult, cause: unknown) {
        super(result.problem?.detail ?? "Resource source refused acquisition.", { cause });
        this.result = result;
    }
}

// {§resource-tree-scheme} The resource tree is truth; entries are demand-loaded projections.
export default class ResourceTreeScheme extends CoreSchemeAdapterBase implements SchemeHandler {
    readonly manifest: SchemeManifest;
    readonly editBatch?: (statements: readonly ResolvedEditStatement[], ctx: SchemeCtx) => Promise<EditBatchResult>;
    readonly kill?: (statement: KillStatement, ctx: SchemeCtx) => Promise<SchemeResult>;
    readonly #source: ResourceTreeSource;

    constructor(name: string, source: ResourceTreeSource) {
        super();
        this.#source = source;
        this.manifest = {
            name, authority: "resource", channels: {}, defaultChannel: "body",
            category: "data",
            ...(source.glyph === undefined ? {} : { glyph: source.glyph }),
            writableBy: source.writableBy === undefined ? ["_plurnk"] : [...source.writableBy],
            volatile: false,
            folderScopes: true,
            ...(source.textEditScopes === true ? { textEditScopes: true } : {}),
            modelVisible: true,
        };
        if (source.editBatch !== undefined) {
            const editBatch = source.editBatch.bind(source);
            this.editBatch = (statements, ctx) => editBatch(statements, ctx);
        }
        if (source.kill !== undefined) {
            const kill = source.kill.bind(source);
            this.kill = (statement, ctx) => kill(statement, ctx);
        }
    }

    async resolveEntryAddress(
        target: ParsedPath,
        ctx: CoreSchemeCallContext,
        access: "read" | "write" = "read",
    ): Promise<EntryAddress | null> {
        const address = this.#source.normalizeAddress !== undefined
            ? this.#source.normalizeAddress(target)
            : entryCoordinateOf(target, "resource");
        if (access === "write" && this.#source.editBatch !== undefined) return address;
        const trees = this.#source.trees(ctx.workspaceId);
        return PathSyntax.hasGlob(address.authority) || trees.has(address.authority) ? address : null;
    }

    byteSource({ authority, pathname }: EntryCoordinate, ctx: CoreSchemeCallContext): ByteSource {
        return this.#source.trees(ctx.workspaceId).get(authority)?.resource(pathname.replace(/^\//u, ""))
            ?? new GeneratedByteSource(async () => null);
    }

    #refusal(cause: unknown, address: EntryCoordinate): RepresentationPreparationResult {
        const refusal = this.#source.refusal?.(cause, address);
        if (refusal != null) {
            Results.assert(refusal);
            if (!Results.isErrorStatus(refusal.status)) throw new TypeError("Resource tree source refusal must be a failure result.", { cause });
            return refusal;
        }
        const target = `${this.manifest.name}://${address.authority}${address.pathname}`;
        if (errnoCode(cause) === "ENOENT") {
            return Results.failure(`scheme:${this.manifest.name}`, "entry-not-found", 404, `No resource exists at ${target}.`, {}, { target });
        }
        throw cause;
    }

    async #acquire<T>(address: EntryCoordinate, read: () => T | Promise<T>): Promise<T> {
        try { return await read(); }
        catch (cause) { throw new SourceRefusal(this.#refusal(cause, address), cause); }
    }

    async #materialize(address: EntryCoordinate, core: PlurnkSchemeContext): Promise<RepresentationPreparationResult> {
        try {
            const original = await this.#acquire(address, () => this.byteSource(address, core));
            const source: ByteSource = {
                size: () => this.#acquire(address, () => original.size()),
                read: (start, end) => this.#acquire(address, () => original.read(start, end)),
            };
            const size = await source.size();
            if (size === null) return this.#refusal({ code: "ENOENT" }, address);
            const mimetypes = core.mimetypes;
            if (mimetypes === undefined) throw new Error("Resource trees require the configured mimetype registry.");
            const mimetype = await FileMaterialization.detectSourceMimetype(address.pathname, source, mimetypes);
            let content = "";
            let outputMimetype = mimetype;
            let attributes: Readonly<Record<string, unknown>> = {};
            if (await MimetypeBinary.isBinaryMimetype(mimetype, mimetypes)) {
                let metadata: Readonly<Record<string, unknown>> = { mimetype };
                try {
                    const projected = await mimetypes.projectReadableStream(ResourceTreeScheme.#chunks(source, size), mimetype);
                    if (projected !== null) {
                        content = projected.content;
                        outputMimetype = "text/markdown";
                        metadata = { mimetype: projected.sourceMimetype, facts: projected.facts };
                    }
                } catch (cause) {
                    if (!(cause instanceof MimetypeInputLimitError)) throw cause;
                    metadata = { mimetype, maximumBytes: cause.maximumBytes, observedBytes: cause.observedBytes };
                }
                attributes = { sourceProjection: metadata };
            } else {
                const materialization = FileMaterialization.classify(size);
                if (materialization.disposition === "input-limit") {
                    const rejection = FileMaterialization.rejection(`${this.manifest.name}://${address.authority}${address.pathname}`, materialization);
                    return Results.failure(`scheme:${this.manifest.name}`, rejection.code, rejection.status, rejection.detail, {}, rejection.extensions);
                }
                content = new TextDecoder().decode(await source.read(1, size));
            }
            const written = await EntryCrud.writeEntry(address, {
                channels: { body: { content, mimetype: outputMimetype } },
                attributes,
            }, core, this.manifest.name);
            return written.status >= 400 ? written : { status: 200 };
        } catch (cause) {
            if (cause instanceof SourceRefusal) return cause.result;
            throw cause;
        }
    }

    static async *#chunks(source: ByteSource, size: number): AsyncGenerator<Uint8Array> {
        for (let start = 1; start <= size; start += 65536) {
            yield await source.read(start, Math.min(start + 65535, size));
        }
    }

    prepareRepresentation(request: RepresentationPreparationRequest, ctx: CoreSchemeCallContext): Promise<RepresentationPreparationResult> {
        return this.#materialize(request, this.coreContext(ctx));
    }

    async find(statement: FindStatement, ctx: CoreSchemeCallContext): Promise<FindResult> {
        const core = this.coreContext(ctx);
        if (statement.target === null) return { ...emptyFindFields(), ...Results.failure(`scheme:${this.manifest.name}`, "target-required", 400, "find requires a resource target.") };
        const effectiveStatement: FindStatement = this.#source.normalizeAddress !== undefined && statement.target.kind === "url"
            ? (() => {
                const normalized = this.#source.normalizeAddress(statement.target, { forFind: true });
                return {
                    ...statement,
                    target: {
                        ...statement.target,
                        hostname: normalized.authority,
                        port: null,
                        pathname: normalized.pathname,
                        query: null,
                    },
                };
            })()
            : statement;
        const coordinate = entryCoordinateOf(effectiveStatement.target!, "resource");
        const authorityScope = pathScope(coordinate.authority, false);
        const scope = pathScope(coordinate.pathname, true);
        const inScope = (pathname: string): boolean => scope.kind === "glob" && scope.shallowPrefix !== null
            ? pathname.startsWith(scope.shallowPrefix)
            : pathScopeMatches(scope, pathname);
        const trees = this.#source.trees(core.workspaceId);
        const available = new Set<string>();
        for (const [authority, tree] of trees) {
            if (!pathScopeMatches(authorityScope, authority)) continue;
            try {
                const paths = scope.kind === "exact"
                    ? [scope.pathname.replace(/^\//u, "")]
                    : await this.#acquire({ authority, pathname: coordinate.pathname }, () => tree.list());
                for (const relative of paths) {
                    const pathname = `/${relative}`;
                    // A shallow FIND also needs deeper names for its folder summaries.
                    if (!inScope(pathname)) continue;
                    const prepared = await this.#materialize({ authority, pathname }, core);
                    if (prepared.status === 404) continue;
                    if (prepared.status !== 200) return { ...emptyFindFields(), ...prepared };
                    available.add(`${authority}\0${pathname}`);
                }
            } catch (cause) {
                if (cause instanceof SourceRefusal) return { ...emptyFindFields(), ...cause.result };
                throw cause;
            }
        }
        const cached = await core.db.find_workspace_entry_candidate_ids.all<EntryCoordinate>({
            workspace_id: core.workspaceId, scheme: this.manifest.name,
            authority: null, scope_prefix: null, channel: "body",
        });
        for (const address of cached) {
            if (!trees.has(address.authority)
                || (pathScopeMatches(authorityScope, address.authority)
                    && inScope(address.pathname)
                    && !available.has(`${address.authority}\0${address.pathname}`))) {
                await EntryCrud.deleteEntry(address, core, this.manifest.name);
            }
        }
        return EntryFind.findWorkspaceEntries(effectiveStatement, core, this.manifest, {
            bytes: (pathname, authority) => this.byteSource({ authority, pathname }, core),
        });
    }
}
