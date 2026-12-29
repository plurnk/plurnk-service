import { errnoCode, PathSyntax, type FindStatement, type KillStatement, type ParsedPath } from "@plurnk/plurnk-contracts";
import { MimetypeDerivationError, MimetypeInputLimitError, TextCoordinates, isMimetypeInputError } from "@plurnk/plurnk-mimetypes/runtime";
import {
    GeneratedByteSource,
    MimetypeClassifier,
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
    type ResourceTree,
    type ResourceTreeSource,
} from "@plurnk/plurnk-schemes";
import { CoreSchemeAdapterBase, type CoreRepresentationResolution, type CoreSchemeCallContext } from "./CoreSchemeServices.ts";
import SchemeCtxImpl from "./caps/SchemeCtxImpl.ts";
import { contentWeight } from "../sql/content-weight.ts";
import type { PlurnkSchemeContext } from "./scheme-types.ts";
import { entryCoordinateOf, missDetail, missExtensions } from "../sql/plurnk-uri.ts";
import FileMaterialization from "./file-materialization.ts";
import MimetypeBinary from "../content/mimetype-binary.ts";
import Results from "../sql/results.ts";
import EntryCrud, { type ReadEntryResult } from "./_entry-crud.ts";
import EntryFind, {
    emptyFindFields,
    projectFindResult,
    type CatalogScope,
    type FindProjectionResource,
    type FindResult,
} from "./_entry-find.ts";
import EntryManifest from "./_entry-manifest.ts";
import { pathFolderSummaries, pathScope, pathScopeMatches, type PathScope } from "./_path-scope.ts";
class SourceRefusal extends Error {
    readonly result: RepresentationPreparationResult;

    constructor(result: RepresentationPreparationResult, cause: unknown) {
        super(result.problem?.detail ?? "Resource source refused acquisition.", { cause });
        this.result = result;
    }
}

interface UnmaterializedPeekTree {
    peekUnmaterialized(path: string): Promise<{ readonly size?: number; readonly mimeType?: string } | null>;
}

const hasPeekUnmaterialized = (
    tree: ResourceTree | undefined,
): tree is ResourceTree & UnmaterializedPeekTree =>
    tree !== undefined && "peekUnmaterialized" in tree && typeof tree.peekUnmaterialized === "function";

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

    async #visibleTrees(ctx: CoreSchemeCallContext): Promise<{
        readonly trees: ReadonlyMap<string, ResourceTree>;
        readonly allTrees: ReadonlyMap<string, ResourceTree>;
        readonly allowAuthority: ((authority: string) => boolean) | null;
    }> {
        const allTrees = this.#source.trees(ctx.workspaceId);
        const allowAuthority = await this.visibleAuthoritiesFor(this.manifest.name, ctx);
        if (allowAuthority === null) {
            return { trees: allTrees, allTrees, allowAuthority: null };
        }
        const filtered = new Map<string, ResourceTree>();
        for (const [authority, tree] of allTrees) {
            if (allowAuthority(authority)) filtered.set(authority, tree);
        }
        return { trees: filtered, allTrees, allowAuthority };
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
        const { trees } = await this.#visibleTrees(ctx);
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

    async #project(address: EntryCoordinate, core: PlurnkSchemeContext): Promise<
        | {
            readonly ok: true;
            readonly content: string;
            readonly mimetype: string;
            readonly sourceMimetype: string;
            readonly attributes: Readonly<Record<string, unknown>>;
        }
        | {
            readonly ok: false;
            readonly result: RepresentationPreparationResult;
        }
    > {
        try {
            const original = await this.#acquire(address, () => this.byteSource(address, core));
            const source: ByteSource = {
                size: () => this.#acquire(address, () => original.size()),
                read: (start, end) => this.#acquire(address, () => original.read(start, end)),
            };
            const size = await source.size();
            if (size === null) return { ok: false, result: this.#refusal({ code: "ENOENT" }, address) };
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
                    return { ok: false, result: Results.failure(`scheme:${this.manifest.name}`, rejection.code, rejection.status, rejection.detail, {}, rejection.extensions) };
                }
                content = new TextDecoder().decode(await source.read(1, size));
            }
            return { ok: true, content, mimetype: outputMimetype, sourceMimetype: mimetype, attributes };
        } catch (cause) {
            if (cause instanceof SourceRefusal) return { ok: false, result: cause.result };
            throw cause;
        }
    }

    async #materialize(address: EntryCoordinate, core: PlurnkSchemeContext): Promise<RepresentationPreparationResult> {
        const projected = await this.#project(address, core);
        if (!projected.ok) return projected.result;
        const written = await EntryCrud.writeEntry(address, {
            channels: { body: { content: projected.content, mimetype: projected.mimetype } },
            attributes: projected.attributes,
        }, core, this.manifest.name);
        return written.status >= 400 ? written : { status: 200 };
    }

    static async *#chunks(source: ByteSource, size: number): AsyncGenerator<Uint8Array> {
        for (let start = 1; start <= size; start += 65536) {
            yield await source.read(start, Math.min(start + 65535, size));
        }
    }

    async resolveCoreRepresentation(
        target: ParsedPath | null,
        ctx: CoreSchemeCallContext,
    ): Promise<CoreRepresentationResolution | null> {
        if (target === null || target.kind !== "url") return null;
        const core = this.coreContext(ctx);
        const address = this.#source.normalizeAddress !== undefined
            ? this.#source.normalizeAddress(target)
            : entryCoordinateOf(target, "resource");
        const { trees } = await this.#visibleTrees(core);
        const liveTree = trees.get(address.authority);
        if (liveTree === undefined) return null;
        const cache = this.hostResourceCache(this.manifest.name, address.authority, liveTree);
        if (cache === null) return null;
        const read = await cache.readEntry(address.pathname, this.manifest.name, address.authority);
        if (read.status !== 200 || read.entry === null) {
            return {
                result: {
                    status: read.status,
                    content: null,
                    mimetype: null,
                    channel: null,
                    ...(read.problem === undefined ? {} : { problem: read.problem }),
                },
            };
        }
        return {
            identity: EntryManifest.toPath(this.manifest.name, address.authority, address.pathname),
            representation: read.entry,
        };
    }

    async prepareRepresentation(request: RepresentationPreparationRequest, ctx: CoreSchemeCallContext): Promise<RepresentationPreparationResult> {
        const core = this.coreContext(ctx);
        const { trees } = await this.#visibleTrees(core);
        const liveTree = trees.get(request.authority);
        if (liveTree === undefined) {
            return this.#refusal({ code: "ENOENT" }, request);
        }
        const cache = this.hostResourceCache(this.manifest.name, request.authority, liveTree);
        if (cache !== null) {
            if (await cache.has(request.pathname, request.authority)) return { status: 200 };
            return this.#refusal({ code: "ENOENT" }, request);
        }
        return this.#materialize(request, core);
    }

    async readEntry(pathname: string, ctx: CoreSchemeCallContext): Promise<ReadEntryResult> {
        const core = this.coreContext(ctx);
        const authority = SchemeCtxImpl.authorityOf(ctx);
        const { trees } = await this.#visibleTrees(core);
        const liveTree = trees.get(authority);
        if (liveTree === undefined) {
            const target = `${this.manifest.name}://${authority}${pathname}`;
            return {
                entry: null,
                ...Results.failure(`scheme:${this.manifest.name}`, "entry-not-found", 404, `No resource exists at ${target}.`, {}, { target }),
            };
        }
        const cache = this.hostResourceCache(this.manifest.name, authority, liveTree);
        if (cache !== null) {
            return cache.readEntry(pathname, this.manifest.name, authority);
        }
        return EntryCrud.readEntry({ authority, pathname }, core, this.manifest.name);
    }

    async #collectTenantPathOnly(
        core: PlurnkSchemeContext,
        authorityScope: PathScope,
        scope: PathScope,
        inScope: (pathname: string) => boolean,
        trees: ReadonlyMap<string, ResourceTree>,
        allLiveTrees: ReadonlyMap<string, ResourceTree>,
        multipleAuthorities: boolean,
        coordinate: EntryCoordinate,
    ): Promise<
        | { readonly ok: true; readonly resources: FindProjectionResource[]; readonly scopes: CatalogScope[] }
        | { readonly ok: false; readonly result: FindResult }
    > {
        const liveByAuthority = new Map<string, string[]>();
        const available = new Set<string>();
        for (const [authority, tree] of trees) {
            if (!pathScopeMatches(authorityScope, authority)) continue;
            try {
                const paths = scope.kind === "exact"
                    ? [scope.pathname.replace(/^\//u, "")]
                    : await this.#acquire({ authority, pathname: coordinate.pathname }, () => tree.list());
                const matched: string[] = [];
                for (const relative of paths) {
                    const pathname = `/${relative}`;
                    // A shallow FIND also needs deeper names for its folder summaries.
                    if (!inScope(pathname)) continue;
                    matched.push(pathname);
                    available.add(`${authority}\0${pathname}`);
                }
                if (matched.length > 0) liveByAuthority.set(authority, matched);
            } catch (cause) {
                if (cause instanceof SourceRefusal) return { ok: false, result: { ...emptyFindFields(), ...cause.result } };
                throw cause;
            }
        }
        // {§resource-tree-scheme} Evict withdrawn authorities and absent cached paths without writing new entries.
        const cached = await core.db.find_workspace_entry_candidate_ids.all<EntryCoordinate>({
            workspace_id: core.workspaceId, scheme: this.manifest.name,
            authority: null, scope_prefix: null, channel: "body",
        });
        for (const address of cached) {
            const liveTree = allLiveTrees.get(address.authority);
            const hostBacked = liveTree !== undefined && this.hostResourceCache(this.manifest.name, address.authority, liveTree) !== null;
            if (hostBacked
                || liveTree === undefined
                || (pathScopeMatches(authorityScope, address.authority)
                    && inScope(address.pathname)
                    && !available.has(`${address.authority}\0${address.pathname}`))) {
                await EntryCrud.deleteEntry(address, core, this.manifest.name);
            }
        }
        const byPath = new Map((await EntryManifest.catalogRowsFor(
            { ...core, defaultChannelFor: (name) => name === this.manifest.name ? this.manifest.defaultChannel : core.defaultChannelFor?.(name) ?? "body" },
            this.manifest.name,
            multipleAuthorities ? undefined : coordinate.authority,
        )).map((row) => [row[0].path, row] as const));

        const weigh = core.weigh ?? contentWeight;
        const resources: FindProjectionResource[] = [];
        const scopes: CatalogScope[] = [];
        for (const [authority, pathnames] of [...liveByAuthority.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
            const liveTree = trees.get(authority);
            const peekUnmaterialized = hasPeekUnmaterialized(liveTree)
                ? (relPath: string) => liveTree.peekUnmaterialized(relPath)
                : null;
            const directPathnames = pathnames.filter((pathname) => pathScopeMatches(scope, pathname)).toSorted((a, b) => a.localeCompare(b));
            for (const pathname of directPathnames) {
                const path = EntryManifest.toPath(this.manifest.name, authority, pathname);
                const unmaterialized =
                    peekUnmaterialized === null ? null : await peekUnmaterialized(pathname.replace(/^\//u, ""));
                if (unmaterialized !== null) {
                    const detectedMimetype =
                        typeof unmaterialized.mimeType === "string" && unmaterialized.mimeType.length > 0
                            ? unmaterialized.mimeType
                            : core.mimetypes !== undefined
                                ? MimetypeClassifier.normalizeAutoText(await core.mimetypes.detect({ path: pathname }))
                                : "application/octet-stream";
                    const aside = EntryManifest.catalogAside(null, this.manifest.name, pathname);
                    resources.push({
                        item: [{
                            path,
                            mimetype: detectedMimetype,
                            weight: 0,
                            lines: 0,
                            ...(aside === undefined ? {} : { aside }),
                        }],
                        match: { pathname: path, matches: [] },
                    });
                    continue;
                }
                // Always project live ByteSource in memory so on-disk mutations (including binary->text) are reflected immediately.
                const projected = await this.#project({ authority, pathname }, core);
                if (!projected.ok) {
                    if (projected.result.status === 404) continue;
                    return { ok: false, result: { ...emptyFindFields(), ...projected.result } };
                }
                let summary: string | null = null;
                if (core.mimetypes !== undefined) {
                    try {
                        const processed = await core.mimetypes.process(
                            { content: projected.content, hint: projected.mimetype, path: pathname },
                            { channels: [], summary: true },
                        );
                        summary = processed.summary ?? null;
                    } catch (error) {
                        if (!(error instanceof MimetypeDerivationError) && !isMimetypeInputError(error)) throw error;
                    }
                }
                const aside = EntryManifest.catalogAside(summary, this.manifest.name, pathname);
                const sourceMimetype = projected.sourceMimetype !== projected.mimetype ? projected.sourceMimetype : undefined;
                resources.push({
                    item: [{
                        path,
                        mimetype: projected.mimetype,
                        ...(sourceMimetype === undefined ? {} : { sourceMimetype }),
                        weight: weigh(projected.content),
                        lines: TextCoordinates.lineCount(projected.content),
                        ...(aside === undefined ? {} : { aside }),
                    }],
                    match: { pathname: path, matches: [] },
                });
            }
            for (const folder of pathFolderSummaries(scope, pathnames)) {
                let weight = 0;
                let allCached = true;
                for (const pathname of folder.pathnames) {
                    const cachedRow = byPath.get(EntryManifest.toPath(this.manifest.name, authority, pathname));
                    if (cachedRow === undefined) {
                        allCached = false;
                        continue;
                    }
                    weight += cachedRow.reduce((sum, channel) => sum + channel.weight, 0);
                }
                scopes.push({
                    path: `${EntryManifest.toPath(this.manifest.name, authority, folder.selector.slice(0, -2))}**`,
                    items: folder.pathnames.length,
                    ...(allCached ? { weight } : {}),
                });
            }
        }
        return { ok: true, resources, scopes };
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
        const multipleAuthorities = PathSyntax.hasGlob(coordinate.authority);
        const inScope = (pathname: string): boolean => scope.kind === "glob" && scope.shallowPrefix !== null
            ? pathname.startsWith(scope.shallowPrefix)
            : pathScopeMatches(scope, pathname);
        const { trees, allTrees, allowAuthority } = await this.#visibleTrees(core);

        const hostAuthorities: Array<{ readonly authority: string; readonly tree: ResourceTree }> = [];
        const tenantTrees = new Map<string, ResourceTree>();
        for (const [authority, tree] of trees) {
            if (!pathScopeMatches(authorityScope, authority)) continue;
            if (this.hostResourceCache(this.manifest.name, authority, tree) !== null) {
                hostAuthorities.push({ authority, tree });
            } else {
                tenantTrees.set(authority, tree);
            }
        }

        // {§host-resource-cache} Route host-owned trees (e.g. built-in skill://plurnk/**) through the shared
        // read-only host.db cache without writing entries/contents/derivations to tenant plurnk.db (#1712).
        const hostResources: FindProjectionResource[] = [];
        const hostScopes: CatalogScope[] = [];
        for (const { authority, tree } of hostAuthorities.toSorted((a, b) => a.authority.localeCompare(b.authority))) {
            const cache = this.hostResourceCache(this.manifest.name, authority, tree)!;
            const found = await cache.find({
                statement: effectiveStatement,
                scheme: this.manifest.name,
                authority,
                scope,
                inScope,
            });
            if (!found.ok) {
                return { ...emptyFindFields(), status: found.status, ...(found.problem === undefined ? {} : { problem: found.problem }) };
            }
            hostResources.push(...found.resources);
            hostScopes.push(...found.scopes);
        }

        // {§resource-tree-scheme} Path-only FIND lists matching live resources without persisting
        // read-only tree projections into SQLite entries/contents/derivations (#1711).
        if (effectiveStatement.matcher === null) {
            const tenant = await this.#collectTenantPathOnly(
                core,
                authorityScope,
                scope,
                inScope,
                tenantTrees,
                allTrees,
                multipleAuthorities,
                coordinate,
            );
            if (!tenant.ok) return tenant.result;
            const resources = [...hostResources, ...tenant.resources].toSorted((a, b) => a.item[0].path.localeCompare(b.item[0].path));
            const scopes = [...hostScopes, ...tenant.scopes].toSorted((a, b) => a.path.localeCompare(b.path));
            if (scope.kind === "exact" && !multipleAuthorities && resources.length === 0) {
                const target = EntryManifest.toPath(this.manifest.name, coordinate.authority, scope.pathname);
                return Results.failure(
                    `scheme:${this.manifest.name}`,
                    "entry-not-found",
                    404,
                    missDetail(this.manifest.name, target),
                    emptyFindFields(),
                    missExtensions(this.manifest.name, target),
                );
            }
            return projectFindResult(effectiveStatement, scope, resources, scopes, this.manifest.defaultChannel);
        }

        // Content-matched FIND over host-only scope: answer 100% from host.db and evict any legacy tenant rows.
        if (hostAuthorities.length > 0 && tenantTrees.size === 0) {
            const cached = await core.db.find_workspace_entry_candidate_ids.all<EntryCoordinate>({
                workspace_id: core.workspaceId, scheme: this.manifest.name,
                authority: null, scope_prefix: null, channel: "body",
            });
            for (const address of cached) {
                const liveTree = allTrees.get(address.authority);
                const hostBacked = liveTree !== undefined && this.hostResourceCache(this.manifest.name, address.authority, liveTree) !== null;
                if (hostBacked || liveTree === undefined) {
                    await EntryCrud.deleteEntry(address, core, this.manifest.name);
                }
            }
            if (scope.kind === "exact" && !multipleAuthorities && hostResources.length === 0) {
                const target = EntryManifest.toPath(this.manifest.name, coordinate.authority, scope.pathname);
                const liveTree = trees.get(coordinate.authority);
                const cache = liveTree === undefined ? null : this.hostResourceCache(this.manifest.name, coordinate.authority, liveTree);
                if (cache === null || !await cache.has(scope.pathname, coordinate.authority)) {
                    return Results.failure(
                        `scheme:${this.manifest.name}`,
                        "entry-not-found",
                        404,
                        missDetail(this.manifest.name, target),
                        emptyFindFields(),
                        missExtensions(this.manifest.name, target),
                    );
                }
            }
            return projectFindResult(effectiveStatement, scope, hostResources, [], this.manifest.defaultChannel);
        }

        const available = new Set<string>();
        for (const [authority, tree] of tenantTrees) {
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
            const liveTree = allTrees.get(address.authority);
            const hostBacked = liveTree !== undefined && this.hostResourceCache(this.manifest.name, address.authority, liveTree) !== null;
            if (hostBacked
                || liveTree === undefined
                || (trees.has(address.authority)
                    && pathScopeMatches(authorityScope, address.authority)
                    && inScope(address.pathname)
                    && !available.has(`${address.authority}\0${address.pathname}`))) {
                await EntryCrud.deleteEntry(address, core, this.manifest.name);
            }
        }
        const authorityPrefix = `${this.manifest.name}://`;
        const isAllowedResourcePath = (resourcePath: string): boolean => {
            if (allowAuthority === null) return true;
            if (!resourcePath.startsWith(authorityPrefix)) return true;
            const rest = resourcePath.slice(authorityPrefix.length);
            const slashIdx = rest.indexOf("/");
            const auth = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
            return allowAuthority(auth);
        };
        if (hostResources.length === 0 && allowAuthority === null) {
            return EntryFind.findWorkspaceEntries(effectiveStatement, core, this.manifest, {
                bytes: (pathname, authority) => this.byteSource({ authority, pathname }, core),
            });
        }
        const tenantRaw = await EntryFind.findWorkspaceEntriesRaw(effectiveStatement, core, this.manifest, {
            bytes: (pathname, authority) => this.byteSource({ authority, pathname }, core),
        });
        const tenantResources: FindProjectionResource[] = [];
        if (tenantRaw.ok) {
            for (const item of tenantRaw.resources) {
                if (isAllowedResourcePath(item.item[0].path)) {
                    tenantResources.push(item);
                }
            }
        } else if (tenantRaw.result.status >= 400 && tenantRaw.result.status !== 404) {
            return tenantRaw.result;
        }
        if (scope.kind === "exact" && !multipleAuthorities && hostResources.length === 0 && tenantResources.length === 0) {
            const target = EntryManifest.toPath(this.manifest.name, coordinate.authority, scope.pathname);
            return Results.failure(
                `scheme:${this.manifest.name}`,
                "entry-not-found",
                404,
                missDetail(this.manifest.name, target),
                emptyFindFields(),
                missExtensions(this.manifest.name, target),
            );
        }
        const mergedResources = effectiveStatement.matcher?.dialect === "fts"
            ? [...hostResources, ...tenantResources]
            : [...hostResources, ...tenantResources].toSorted((a, b) => a.item[0].path.localeCompare(b.item[0].path));
        const projectionScope: PathScope = multipleAuthorities && scope.kind === "exact"
            ? pathScope("/**", true)
            : scope;
        return projectFindResult(
            effectiveStatement,
            projectionScope,
            mergedResources,
            [],
            this.manifest.defaultChannel,
        );
    }
}
