// Data statement execution: resolves the addressed entry and runs the scheme operation, split out of Dispatcher.
import type { FindStatement, ParsedPath, ReadStatement } from "@plurnk/plurnk-contracts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import ResourceBindings from "../schemes/ResourceBindings.ts";
import { entryCoordinateOf, missDetail, missExtensions, renderAuthoredTarget, renderTarget } from "../sql/plurnk-uri.ts";
import { unregisteredSchemeRecovery } from "../schemes/unregistered-scheme.ts";
import { PathSyntax, isExecution, writtenOp } from "@plurnk/plurnk-contracts";
import type { SchemeManifest, PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import { ReadProjector } from "../content/index.ts";
import SchemeCtxImpl from "../schemes/caps/SchemeCtxImpl.ts";
import EntryOps from "../schemes/_entry-ops.ts";
import EntryFind from "../schemes/_entry-find.ts";
import type LiveSubscriptions from "../schemes/LiveSubscriptions.ts";
import Results from "../sql/results.ts";
import { coreRepresentationProvider } from "../schemes/CoreSchemeServices.ts";
import { InvalidOperationResultError, type SchemeHandler } from "@plurnk/plurnk-schemes";
import { type BoundEntryAddress, type EntryAddressResolution as PreparedRepresentation } from "../schemes/EntryAddressBinding.ts";
import type { DispatchResult, SchemeMethod, UnaryStatement, SchemeWithEntryAddress } from "./Dispatcher.ts";

// The runner's dispatch view: an op's method takes the statement and the scheme context.
type SchemeMethods = Partial<Record<string, SchemeMethod>>;

// The statement bound to its scheme: what every op runner shares once the target's
// scheme, manifest, metadata admission and entry address are settled.
interface BoundStatement {
    readonly schemeName: string;
    readonly statement: UnaryStatement;
    readonly ctx: PlurnkSchemeContext;
    readonly manifest: SchemeManifest;
    readonly handler: SchemeHandler;
    readonly method: SchemeMethod | undefined;
    readonly addressedScheme: string | null;
    readonly publishedChannel: string;
    readonly authoredCoordinate: ReturnType<typeof entryCoordinateOf>;
    readonly addressResolution: PreparedRepresentation | null;
    readonly schemeCtx: SchemeCtxImpl;
}

export default class DataStatementRunner {
    readonly #schemes: SchemeRegistry;
    readonly #liveSubscriptions: LiveSubscriptions;
    readonly #resolveDataEntryAddress: (arg0: { target: ParsedPath; routedScheme: string; handler: SchemeWithEntryAddress; manifest: SchemeManifest; ctx: PlurnkSchemeContext; access?: "read" | "write"; }) => Promise<PreparedRepresentation>;
    readonly #prepareDataRepresentation: (arg0: { target: ParsedPath; headers: Readonly<Record<string, string>> | null; routedScheme: string; handler: SchemeWithEntryAddress & SchemeHandler; manifest: SchemeManifest; ctx: PlurnkSchemeContext; publishedChannel: string | null; resolved?: PreparedRepresentation; }) => Promise<PreparedRepresentation>;
    readonly #failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => DispatchResult;

    constructor({ schemes, liveSubscriptions, resolveDataEntryAddress, prepareDataRepresentation, failure }: {
        schemes: SchemeRegistry;
        liveSubscriptions: LiveSubscriptions;
        resolveDataEntryAddress: (arg0: { target: ParsedPath; routedScheme: string; handler: SchemeWithEntryAddress; manifest: SchemeManifest; ctx: PlurnkSchemeContext; access?: "read" | "write"; }) => Promise<PreparedRepresentation>;
        prepareDataRepresentation: (arg0: { target: ParsedPath; headers: Readonly<Record<string, string>> | null; routedScheme: string; handler: SchemeWithEntryAddress & SchemeHandler; manifest: SchemeManifest; ctx: PlurnkSchemeContext; publishedChannel: string | null; resolved?: PreparedRepresentation; }) => Promise<PreparedRepresentation>;
        failure: (code: string, status: number, detail: string, fields?: Readonly<Record<string, unknown>>, extensions?: Readonly<Record<string, unknown>>) => DispatchResult;
    }) {
        this.#schemes = schemes;
        this.#liveSubscriptions = liveSubscriptions;
        this.#resolveDataEntryAddress = resolveDataEntryAddress;
        this.#prepareDataRepresentation = prepareDataRepresentation;
        this.#failure = failure;
    }

    // The op's result shape with nothing in it: what a refusal carries so the receipt keeps the
    // op's own fields ({§operation-results}).
    static #emptyFields(op: string): Readonly<Record<string, unknown>> {
        if (op === "read") return { content: null, mimetype: null, channel: null };
        if (op === "find") {
            return {
                content: null,
                mimetype: null,
                results: [],
                itemsWeightTotal: 0,
                returnedItemsWeightTotal: 0,
                matchingPathCount: 0,
                matchLocationCount: 0,
            };
        }
        return {};
    }

    // {§fs-namespace} — a data scheme that can tell a plain miss from a refused one
    // (file: exists on disk, not a member) speaks first.
    static #describesMiss(handler: object): handler is {
        missRefusal(pathname: string, ctx: PlurnkSchemeContext, fields: Record<string, null>): Promise<DispatchResult | null>;
    } {
        return "missRefusal" in handler && typeof handler.missRefusal === "function";
    }

    async #missRefusal(handler: object, address: BoundEntryAddress | null, ctx: PlurnkSchemeContext): Promise<DispatchResult | null> {
        if (address === null || !DataStatementRunner.#describesMiss(handler)) return null;
        return handler.missRefusal(address.pathname, ctx, { content: null, mimetype: null, channel: null });
    }

    #entryNotFound(schemeName: string, target: ParsedPath, op: string): DispatchResult {
        const rendered = renderAuthoredTarget(target);
        return Results.failure(
            `scheme:${schemeName}`,
            "entry-not-found",
            404,
            missDetail(schemeName, rendered),
            DataStatementRunner.#emptyFields(op),
            missExtensions(schemeName, rendered),
        );
    }

    async run(
        schemeName: string | null,
        statement: UnaryStatement,
        ctx: PlurnkSchemeContext,
    ): Promise<DispatchResult> {
        if (schemeName === null) {
            const op = writtenOp(statement);
            const opLower = op.toLowerCase();
            const argsShape = opLower === "send"
                ? '{ target: "session://<name>", text: "..." }'
                : '{ path: "..." }';
            return this.#failure(
                "target-required",
                400,
                `${op} requires a target path.`,
                DataStatementRunner.#emptyFields(op),
                {
                    operation: op,
                    recovery: `mcp({ server: "plurnk", tool: ${JSON.stringify(opLower)}, aside: "...", arguments: ${argsShape} })`,
                    retryable: false,
                },
            );
        }
        const resourceRead = statement.op === "read" || statement.op === "find";
        const binding = resourceRead ? await ResourceBindings.resolve(statement.target, ctx) : undefined;
        const manifest = resourceRead ? binding?.manifest : this.#schemes.manifestAt(schemeName, statement.target, ctx.workspaceId);
        const handler = resourceRead ? binding?.handler : this.#schemes.get(schemeName, ctx.workspaceId);
        if (handler === undefined) {
            return this.#failure(
                "scheme-not-found",
                501,
                `Scheme '${schemeName}' is not registered.`,
                {},
                {
                    scheme: schemeName,
                    recovery: unregisteredSchemeRecovery(this.#schemes.list(ctx.workspaceId)),
                    retryable: false,
                },
            );
        }
        // An execution is named by its runtime, not an op; its handler method is `exec`.
        const methodName = isExecution(statement) ? "exec" : statement.op.toLowerCase();
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the dispatch view: every op method takes its own statement, which the runner narrowed by the op
        const method = (handler as SchemeMethods)[methodName];
        const addressedScheme = statement.target?.kind === "url" ? statement.target.scheme : null;
        if (manifest === undefined) throw new Error(`scheme '${schemeName}' has no manifest`);
        if ("headers" in statement && statement.headers !== null && schemeName !== "http" && schemeName !== "https" && schemeName !== "ws" && schemeName !== "wss") {
            return this.#failure(
                "headers-unsupported",
                400,
                `${writtenOp(statement)} on '${schemeName}' does not accept headers.`,
                {},
                {
                    scheme: schemeName,
                    operation: statement.op,
                    retryable: false,
                },
            );
        }
        if (statement.op === "kill" && statement.remote !== null && schemeName !== "http" && schemeName !== "https" && schemeName !== "ws" && schemeName !== "wss") {
            return this.#failure(
                "remote-unsupported",
                400,
                `kill on '${schemeName}' does not accept remote.`,
                {},
                {
                    scheme: schemeName,
                    operation: statement.op,
                    ...(statement.target === null ? {} : { recovery: `mcp({ server: "plurnk", tool: "kill", aside: "...", arguments: { path: ${JSON.stringify(statement.target.raw)} } })` }),
                    retryable: false,
                },
            );
        }
        if (statement.op === "send" && typeof statement.actor === "string" && statement.actor.length > 0) {
            if (ctx.writer === "model") {
                return this.#failure(
                    "actor-not-allowed",
                    403,
                    "Model sessions speak only as their own session; actor is not permitted.",
                    {},
                    {
                        scheme: schemeName,
                        operation: statement.op,
                        retryable: false,
                    },
                );
            }
            if (schemeName !== "session") {
                return this.#failure(
                    "actor-unsupported",
                    400,
                    `send on '${schemeName}' does not accept actor; actor requires a pathless session://<name> target.`,
                    {},
                    {
                        scheme: schemeName,
                        operation: statement.op,
                        retryable: false,
                    },
                );
            }
        }
        if (statement.op === "send" && (typeof statement.reply === "boolean" || typeof statement.wake === "boolean") && schemeName !== "session") {
            return this.#failure(
                "reply-options-unsupported",
                400,
                `send on '${schemeName}' does not accept reply or wake; reply and wake require a pathless session://<name> target.`,
                {},
                {
                    scheme: schemeName,
                    operation: statement.op,
                    retryable: false,
                },
            );
        }
        if (statement.op === "send" && statement.attachments !== null && schemeName !== "session" && schemeName !== "message" && schemeName !== "acp" && schemeName !== "http" && schemeName !== "https" && schemeName !== "ws" && schemeName !== "wss") {
            return this.#failure(
                "attachments-unsupported",
                400,
                `send on '${schemeName}' does not accept attachments.`,
                {},
                {
                    scheme: schemeName,
                    operation: statement.op,
                    retryable: false,
                },
            );
        }
        const publishedChannel = statement.target?.fragment ?? manifest.defaultChannel;
        const authoredCoordinate = statement.target === null
            ? { authority: "", pathname: "" }
            : entryCoordinateOf(statement.target, manifest.authority ?? "namespace");
        // An execution's authored target belongs to its declared invocation contract;
        // a resource target is input to the executor, never the output-stream
        // address owned by the internal exec scheme. {§exec-target-routing}
        const addressResolution = manifest.category === "data"
            && statement.target !== null
            && !isExecution(statement)
            ? await this.#resolveDataEntryAddress({
                target: statement.target,
                routedScheme: schemeName,
                handler,
                manifest,
                ctx,
            })
            : null;
        if (addressResolution?.result !== null && addressResolution?.result !== undefined) {
            return addressResolution.result;
        }
        const operationAddress = addressResolution?.address ?? null;
        const schemeCtx = new SchemeCtxImpl(
            ctx,
            addressedScheme ?? schemeName,
            manifest,
            this.#liveSubscriptions,
            {
                authority: operationAddress?.authority ?? authoredCoordinate.authority,
                publishedChannel,
            },
        );
        const bound: BoundStatement = {
            schemeName, statement, ctx, manifest, handler, method, addressedScheme,
            publishedChannel, authoredCoordinate, addressResolution, schemeCtx,
        };
        if (statement.op === "read") return this.#runRead(bound);
        if (statement.op === "find" && manifest.category === "data") return this.#runFind(bound);
        return this.#runMethod(bound);
    }

    // read: a core representation, a data entry, or the scheme's own method, in that order.
    async #runRead(bound: BoundStatement): Promise<DispatchResult> {
        const { statement } = bound;
        if (statement.op !== "read") throw new TypeError(`read runner given ${statement.op}`);
        const grant = await this.#lineAnchorGrant(bound);
        if (grant.refusal !== null) return grant.refusal;
        const coreRepresentation = coreRepresentationProvider(bound.handler);
        if (coreRepresentation !== null) {
            const handled = await this.#readCoreRepresentation(bound, statement, coreRepresentation, grant.publishesLineAnchors);
            if (handled !== null) return handled;
        }
        if (bound.manifest.category === "data") return this.#readDataEntry(bound, statement, grant.publishesLineAnchors);
        return this.#runMethod(bound);
    }

    // {§line-anchors}: initialization's producer is not the model's write grant, so a
    // scheme that edits by anchor but does not publish them on every READ is asked whether the
    // model may write this target; a ≥500 answer is the READ's result.
    async #lineAnchorGrant(bound: BoundStatement): Promise<{ publishesLineAnchors: boolean; refusal: DispatchResult | null }> {
        const { statement, manifest, schemeName, handler, ctx } = bound;
        const publishesLineAnchors = manifest.lineAnchors === true;
        if (publishesLineAnchors || manifest.category !== "data" || manifest.textEditScopes !== true
            || !manifest.writableBy.includes("model") || statement.target === null) {
            return { publishesLineAnchors, refusal: null };
        }
        const writable = await this.#resolveDataEntryAddress({
            target: statement.target, routedScheme: schemeName,
            handler, manifest,
            ctx: { ...ctx, writer: "model" }, access: "write",
        });
        if (writable.result !== null && writable.result.status >= 500) {
            return {
                publishesLineAnchors,
                refusal: Results.assertReadResult({ ...writable.result, content: null, mimetype: null, channel: null }),
            };
        }
        return { publishesLineAnchors: writable.address !== null, refusal: null };
    }

    async #readCoreRepresentation(
        bound: BoundStatement,
        statement: ReadStatement,
        coreRepresentation: NonNullable<ReturnType<typeof coreRepresentationProvider>>,
        publishesLineAnchors: boolean,
    ): Promise<DispatchResult | null> {
        const { manifest, schemeName, schemeCtx, ctx } = bound;
        const selectionNeutralTarget = statement.target?.kind === "url"
            ? {
                ...statement.target,
                raw: renderTarget({ ...statement.target, fragment: null }) ?? statement.target.raw,
                fragment: null,
            }
            : statement.target;
        const resolved = await coreRepresentation.resolveCoreRepresentation(selectionNeutralTarget, schemeCtx);
        if (resolved === null) return null;
        if ("result" in resolved) return Results.assertReadResult(resolved.result);
        if (selectionNeutralTarget === null) {
            throw new InvalidOperationResultError(
                `Core scheme '${schemeName}' resolved a targetless READ representation.`,
            );
        }
        const target = renderAuthoredTarget(selectionNeutralTarget);
        return Results.assertReadResult(await ReadProjector.project({
            statement,
            manifest,
            publishesLineAnchors,
            target,
            identity: resolved.identity ?? target,
            representation: resolved.representation,
            context: ctx,
            ...(resolved.visibleLines === undefined ? {} : { visibleLines: resolved.visibleLines }),
            mimetypes: ctx.mimetypes,
            ...(ctx.weigh === undefined ? {} : { weigh: ctx.weigh }),
        }));
    }

    async #readDataEntry(bound: BoundStatement, statement: ReadStatement, publishesLineAnchors: boolean): Promise<DispatchResult> {
        const { manifest, schemeName, handler, ctx, schemeCtx, addressedScheme, addressResolution, publishedChannel } = bound;
        const prepared = statement.target === null
            ? { address: null, result: null }
            : await this.#prepareDataRepresentation({
                target: statement.target,
                headers: statement.headers,
                routedScheme: schemeName,
                handler,
                manifest,
                ctx,
                publishedChannel,
                ...(addressResolution === null ? {} : { resolved: addressResolution }),
            });
        if (prepared.result !== null) return prepared.result;
        const resolved = prepared.address;
        if (statement.target !== null && resolved === null) {
            return this.#entryNotFound(schemeName, statement.target, "read");
        }
        const storageScheme = resolved?.scheme ?? manifest.storedScheme ?? addressedScheme ?? schemeName;
        const projected = Results.assertReadResult(await EntryOps.readWorkspaceEntry(
            statement,
            ctx,
            { ...manifest, name: storageScheme, storedScheme: storageScheme },
            resolved === null
                ? null
                : {
                    authority: resolved.authority,
                    pathname: resolved.pathname,
                },
            publishesLineAnchors,
            // {§binary-parity} — a scheme that can supply the resource's bytes hands READ its source.
            resolved === null
                ? undefined
                : handler.byteSource?.(resolved, schemeCtx),
        ));
        if (
            projected.status !== 404
            || statement.target === null
            || projected.problem?.type.endsWith("/entry-not-found") !== true
        ) {
            return projected;
        }
        // {§membership-auto-add} — a READ that reached an untracked file proposes its admission; the accepted
        // proposal admits it and runs this READ again.
        if (resolved !== null && storageScheme === "file" && ctx.ambientMembers !== undefined) {
            const proposal = await ctx.ambientMembers.propose([resolved.pathname]);
            if (proposal !== null) return proposal;
        }
        return await this.#missRefusal(handler, resolved, ctx) ?? projected;
    }

    // find on a data scheme: an exact target is one entry's own search; a glob, a collection, or
    // no target is the scheme's method, its prepared find, or the workspace's entries.
    async #runFind(bound: BoundStatement): Promise<DispatchResult> {
        const { statement, manifest, authoredCoordinate } = bound;
        if (statement.op !== "find") throw new TypeError(`find runner given ${statement.op}`);
        const targetPathname = bound.addressResolution?.address?.pathname ?? authoredCoordinate.pathname;
        const collectionTarget = manifest.folderScopes === true
            && (targetPathname === "" || targetPathname.endsWith("/"));
        const exactTarget = statement.target !== null
            && !collectionTarget
            && !PathSyntax.hasGlob(authoredCoordinate.authority)
            && !PathSyntax.hasGlob(authoredCoordinate.pathname);
        if (exactTarget && statement.target !== null && coreRepresentationProvider(bound.handler) === null) return this.#findExactEntry(bound, statement, statement.target);
        const { handler, method, schemeCtx } = bound;
        if (typeof method === "function") {
            return Results.assert(await method.call(handler, statement, schemeCtx));
        }
        if (typeof handler.prepareFind === "function") {
            const prepared = await handler.prepareFind(statement, schemeCtx);
            if (prepared.status >= 300) return Results.assert(prepared);
        }
        return Results.assert(await schemeCtx.entries.operations.find(statement));
    }

    async #findExactEntry(bound: BoundStatement, statement: FindStatement, target: ParsedPath): Promise<DispatchResult> {
        const { manifest, schemeName, handler, ctx, addressedScheme, addressResolution, publishedChannel } = bound;
        const prepared = await this.#prepareDataRepresentation({
            target,
            headers: statement.headers,
            routedScheme: schemeName,
            handler,
            manifest,
            ctx,
            publishedChannel,
            ...(addressResolution === null ? {} : { resolved: addressResolution }),
        });
        if (prepared.result !== null) return prepared.result;
        if (prepared.address === null) return this.#entryNotFound(schemeName, target, "find");
        const storageScheme = prepared.address.scheme
            ?? manifest.storedScheme
            ?? addressedScheme
            ?? schemeName;
        return Results.assert(await EntryFind.findWorkspaceEntries(
            statement,
            ctx,
            { ...manifest, name: storageScheme, storedScheme: storageScheme },
            {
                authority: prepared.address.authority,
                pathname: prepared.address.pathname,
                // {§membership-auto-add} — an exact FIND of an untracked candidate lists or matches it.
                ...(storageScheme === "file" && ctx.ambientMembers !== undefined ? { ambient: ctx.ambientMembers } : {}),
            },
        ));
    }

    // Every other op, and READ or FIND on a scheme that owns them: the scheme's method, or 501.
    async #runMethod(bound: BoundStatement): Promise<DispatchResult> {
        const { statement, schemeName, handler, method, schemeCtx } = bound;
        if (typeof method === "function") {
            return Results.assert(await method.call(handler, statement, schemeCtx));
        }
        return this.#failure(
            "operation-not-implemented",
            501,
            `Scheme '${schemeName}' does not implement ${isExecution(statement) ? "exec" : statement.op}.`,
            {},
            {
                scheme: schemeName,
                operation: statement.op,
                retryable: false,
            },
        );
    }

}
