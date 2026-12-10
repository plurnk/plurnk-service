import { type EditStatement, type PlurnkStatement } from "@plurnk/plurnk-contracts";
import { InvalidOperationResultError, Slicer, type ResolvedEditStatement } from "@plurnk/plurnk-schemes";
import type SchemeRegistry from "./SchemeRegistry.ts";
import type LiveSubscriptions from "./LiveSubscriptions.ts";
import { schemeNameOf } from "./plurnk-uri.ts";
import type { SchemeManifest, WriterTier, PlurnkSchemeContext } from "./scheme-types.ts";
import { assertEditBatchReceipt, EditCollision, LineAnchors, projectEditReceipt, type EditBatchReceipt, type LineAnchorCheck, type LineAnchorPrecondition } from "../content/index.ts";
import SchemeCtxImpl from "./caps/SchemeCtxImpl.ts";
import Results from "./results.ts";
import type EntryAddressBinding from "./EntryAddressBinding.ts";
import type { DispatchResult, EditMergeFact } from "./mutation-types.ts";
import EditSequence, { type EditSnapshot } from "./EditSequence.ts";
import MutationEffects from "./MutationEffects.ts";
import PatternEdits from "../content/pattern-edits.ts";
import PatternSelection from "./PatternSelection.ts";
import type ResourceSelector from "./ResourceSelector.ts";
import { unregisteredSchemeRecovery } from "./unregistered-scheme.ts";

// {§op-methods-op-dispatch}: one resolved EDIT target owns one effect and one proposal.
export default class EditMutations {
    readonly #schemes: SchemeRegistry;
    readonly #liveSubscriptions: LiveSubscriptions;
    readonly #selection: ResourceSelector;
    readonly #checkWritable: (statement: PlurnkStatement, origin: WriterTier, workspaceId: number) => DispatchResult | null;
    readonly #editTargetIdentity: (
        statement: EditStatement,
        workspaceId: number,
        sessionId: number,
    ) => Promise<string | null>;
    readonly #resolveDataEntryAddress: EntryAddressBinding["resolve"];
    readonly #preparedEdits = new WeakMap<EditStatement, {
        readonly merged: readonly EditMergeFact[];
        readonly snapshot?: EditSnapshot;
        readonly resolvedBatch?: readonly ResolvedEditStatement[];
        readonly sequence?: EditSequence;
        batchReceipt?: EditBatchReceipt;
    }>();

    // {§op-methods-op-dispatch} {§parse-recovery} (#1715): overlapping same-turn numeric ranges
    // refuse the whole batch before any mutation, showing the working `@anchor` form and nothing more.
    static #numericOverlapFailure(
        identity: string,
        editCount: number,
        conflicts: ReadonlyArray<{ readonly regions: [readonly (number | string)[], readonly (number | string)[]]; readonly relation: string }>,
        cleanRegions: ReadonlyArray<readonly (number | string)[]>,
    ): DispatchResult {
        const relations = [...new Set(conflicts.map((c) => c.relation))].join(", ");
        return MutationEffects.failure(
            "overlapping-edits",
            409,
            `${conflicts.length} numeric edit range pair${conflicts.length === 1 ? "" : "s"} overlap (${relations}); 0 of ${editCount} applied.`,
            {},
            {
                stage: "mutation",
                ...(conflicts[0] === undefined ? {} : { conflictingRegions: conflicts[0].regions }),
                conflicts,
                cleanRegions,
                editCount,
                applied: 0,
                recovery: `mcp({ server: "plurnk", tool: "edit", aside: "...", arguments: { path: ${JSON.stringify(identity)}, range: "@start,@end", text: "..." } })`,
                retryable: false,
            },
        );
    }


    constructor({ schemes, liveSubscriptions, selection, checkWritable, editTargetIdentity, resolveDataEntryAddress }: {
        schemes: SchemeRegistry;
        liveSubscriptions: LiveSubscriptions;
        selection: ResourceSelector;
        checkWritable: (statement: PlurnkStatement, origin: WriterTier, workspaceId: number) => DispatchResult | null;
        editTargetIdentity: (
            statement: EditStatement,
            workspaceId: number,
            sessionId: number,
        ) => Promise<string | null>;
        resolveDataEntryAddress: EntryAddressBinding["resolve"];
    }) {
        this.#schemes = schemes;
        this.#liveSubscriptions = liveSubscriptions;
        this.#selection = selection;
        this.#checkWritable = checkWritable;
        this.#editTargetIdentity = editTargetIdentity;
        this.#resolveDataEntryAddress = resolveDataEntryAddress;
    }

    // {§zero-width-column-one-insert}: mutation coordinates belong to the source,
    // never to the line-normalized or previewed public READ projection.
    async #current(statement: EditStatement, ctx: PlurnkSchemeContext): Promise<DispatchResult> {
        if (statement.target === null) throw new InvalidOperationResultError("An admitted resource edit has no target.");
        const selection = await this.#selection.resolveResourceSelection({ target: statement.target, headers: statement.headers, lineMarker: null, matcher: null }, ctx, "read");
        if ("status" in selection) return selection;
        const source = await this.#selection.selectSource(selection, ctx, "edit");
        if ("status" in source) return source;
        return {
            status: source.completeContent.length === 0 ? 204 : 200,
            content: source.completeContent, mimetype: source.mimetype,
            lineAnchorIdentity: source.identity ?? MutationEffects.resourceAddress(source),
        };
    }

    async #resolveEditAnchors(
        authored: EditStatement,
        identity: string | null,
        schemeName: string,
        manifest: SchemeManifest,
        ctx: PlurnkSchemeContext,
        sequence?: EditSequence,
    ): Promise<{
        readonly statement: ResolvedEditStatement;
        readonly precondition: LineAnchorPrecondition | null;
        readonly prefixFact?: EditMergeFact;
        readonly snapshot?: EditSnapshot;
    } | {
        readonly result: DispatchResult;
    }> {
        const anchored = LineAnchors.hasAnchor(authored.lineMarker);
        // {§op-methods-op-dispatch} — a body that looks like a pasted READ rendering needs the current
        // anchors to be verified, so it takes the anchored path even without an anchor of its own.
        const looksRendered = ({ body }: EditStatement): boolean => {
            const rows = (body ?? "").split("\n").filter((row) => row.length > 0);
            return rows.length > 0 && rows.every((row) => LineAnchors.isAnchoredLine(row));
        };
        const rendered = looksRendered(authored)
            && manifest.textEditScopes === true && manifest.writableBy.includes(ctx.writer);
        const track = sequence !== undefined && manifest.textEditScopes === true && manifest.writableBy.includes(ctx.writer);
        const marks = authored.lineMarker?.marks;
        const lineInsertion = authored.matcher === null && marks?.length === 4
            && marks[0] === marks[2] && marks[1] === 1 && marks[3] === 1;
        if (!anchored && !rendered && !track && !lineInsertion) {
            return { statement: LineAnchors.resolved(authored), precondition: null };
        }
        if (manifest.textEditScopes !== true || !manifest.writableBy.includes(ctx.writer)) {
            return {
                result: MutationEffects.failure(
                    "line-anchor-unsupported",
                    400,
                    `Scheme '${schemeName}' does not support textual edit ranges.`,
                    {},
                    {
                        scheme: schemeName,
                        operation: "edit",
                        retryable: false,
                    },
                ),
            };
        }
        if (identity === null) {
            return {
                result: MutationEffects.failure(
                    "edit-target-required",
                    400,
                    "A line-anchored edit requires a target resource.",
                    {},
                    { retryable: false },
                ),
            };
        }

        const current = await this.#current(authored, ctx);
        if (current.status === 204 || current.status === 404) {
            sequence?.forget(identity);
            if (!anchored && !rendered) {
                return { statement: LineAnchors.resolved(authored), precondition: null };
            }
            return { result: EditCollision.result(identity) };
        }
        if (!anchored && !rendered && current.status >= 300) return { result: current };
        if (current.status >= 300) {
            return {
                result: MutationEffects.failure(
                    "line-anchor-validation-failed",
                    current.status,
                    `edit could not validate its line anchor at ${identity}: ${current.problem?.detail ?? `read returned ${current.status}`}`,
                    {},
                    {
                        target: identity,
                        upstreamStatus: current.status,
                        stage: "mutation-precondition",
                        retryable: false,
                    },
                ),
            };
        }
        if (current.status !== 200) {
            return { result: EditCollision.result(identity) };
        }
        const content = current.content;
        if (typeof content !== "string") {
            throw new InvalidOperationResultError(
                `Scheme '${schemeName}' returned READ ${current.status} without textual content while validating an EDIT anchor.`,
            );
        }
        const lineAnchorIdentity = current.lineAnchorIdentity;
        if (typeof lineAnchorIdentity !== "string" || lineAnchorIdentity.length === 0) {
            throw new InvalidOperationResultError(
                `Scheme '${schemeName}' returned READ 200 without its canonical derivation identity.`,
            );
        }
        // {§line-anchors}: internal validation does not depend on published edit hints.
        const lineAnchors = LineAnchors.tokens(lineAnchorIdentity, content);

        let resolved: ResolvedEditStatement;
        const snapshot = sequence?.observe(lineAnchorIdentity, content);
        const resolve = (marker: NonNullable<EditStatement["lineMarker"]>) =>
            LineAnchors.resolve(lineAnchors, marker, snapshot?.anchors);
        const checks: LineAnchorCheck[] = [];
        // {§op-methods-op-dispatch} — diagnose all unresolved anchors, including both range endpoints.
        const unresolved = new Map<string, { anchor: string; kind: "missing" | "ambiguous"; lines?: readonly number[] }>();
        // {§op-methods-op-dispatch} — a body whose every line carries this resource's own rendered
        // `@xxxxx L:` prefix, hash-verified at its ordinal against the current anchors, is the
        // READ rendering pasted back: the prefixes are stripped and the row says so. A look-alike
        // that does not verify is content and is written as authored, with the fact reported.
        let prefixFact: EditMergeFact | undefined;
        // A paste from an older READ verifies against the anchors that READ actually published
        // (this session's log rows for the same identity), so a stale paste is still a paste.
        type PublishedRead = { readonly startLine: number; readonly anchors: readonly string[] };
        let publishedReads: PublishedRead[] | null = null;
        const publishedAnchors = async (): Promise<PublishedRead[]> => {
            if (publishedReads !== null) return publishedReads;
            const rows = await ctx.db.edit_published_reads.all<{ start_line: number; anchors: string }>({ session_id: ctx.sessionId, identity: lineAnchorIdentity });
            publishedReads = rows.map(({ start_line, anchors }) => {
                const parsed: unknown = JSON.parse(anchors);
                if (!Array.isArray(parsed) || !parsed.every(LineAnchors.isAnchor)) {
                    throw new InvalidOperationResultError("A published read's anchors must be anchor tokens.");
                }
                return { startLine: start_line, anchors: parsed };
            });
            return publishedReads;
        };
        const stripRendered = async (statement: EditStatement): Promise<EditStatement> => {
            const body = statement.body;
            if (typeof body !== "string" || body.length === 0) return statement;
            const rows = body.split("\n");
            const filled = rows.filter((row) => row.length > 0);
            if (filled.length === 0 || !filled.every((row) => /^ *(?:[1-9]\d*)?<@[0-9A-Za-z]{5}>/.test(row))) return statement;
            const pasted = filled.map((row) => {
                const match = /^ *(\d+)?<(@[0-9A-Za-z]{5})>/.exec(row)!;
                return { hash: match[2], line: match[1] === undefined ? null : Number(match[1]) };
            });
            const verifies = (anchors: readonly string[], startLine: number): boolean =>
                pasted.every(({ hash, line }) => line !== null ? anchors[line - startLine] === hash : anchors.includes(hash));
            const verified = verifies(lineAnchors, 1);
            const source = verified ? "current" : (await publishedAnchors()).some(({ anchors, startLine }) => verifies(anchors, startLine)) ? "log" : null;
            if (source === null) {
                prefixFact = { rule: "rendered-prefix-unverified", lines: filled.length };
                return statement;
            }
            prefixFact = { rule: "rendered-prefix-stripped", lines: filled.length, source };
            // A rendered row per line: a blank last line keeps its terminator so the paste
            // reproduces exactly the lines it rendered.
            const stripped = rows.map((row) => row.replace(/^ *\d*<@[0-9A-Za-z]{5}>/, ""));
            return { ...statement, body: stripped.join("\n") + (stripped.length > 1 && stripped.at(-1) === "" ? "\n" : "") };
        };
        const statement = await stripRendered(authored);
        if (statement.lineMarker === null || !LineAnchors.hasAnchor(statement.lineMarker)) {
            resolved = LineAnchors.resolved(statement);
            // {§op-methods-op-dispatch} (#1715): numeric-range edits in a turn address turn-start
            // coordinates even after an earlier same-turn anchor edit shifted the file.
            if (resolved.matcher === null && resolved.lineMarker !== null && snapshot?.hasPriorMutation === true) {
                const remapped = EditSequence.remapNumericMarker(snapshot, resolved.lineMarker);
                if (!remapped.ok) {
                    return {
                        result: EditMutations.#numericOverlapFailure(
                            identity,
                            1,
                            [{ regions: [resolved.lineMarker.marks, resolved.lineMarker.marks], relation: "overlap-with-prior-turn-edit" }],
                            [],
                        ),
                    };
                }
                resolved = { ...resolved, lineMarker: remapped.marker };
            }
        } else {
            const resolution = resolve(statement.lineMarker);
            if (!resolution.ok) {
                if (resolution.failure.kind === "invalid") {
                    return {
                        result: MutationEffects.failure(
                            "line-anchor-invalid", 400, LineAnchors.invalidCoordinateDetail, {},
                            { anchor: resolution.failure.anchor, target: identity, recovery: LineAnchors.invalidCoordinateRecovery, retryable: false },
                        ),
                    };
                }
                for (const mark of statement.lineMarker.marks) {
                    if (typeof mark !== "string" || unresolved.has(mark)) continue;
                    const endpoint = resolve({ marks: [mark] });
                    if (endpoint.ok) continue;
                    if (endpoint.failure.kind === "invalid") {
                        throw new InvalidOperationResultError("A validated EDIT anchor became an invalid line coordinate.");
                    }
                    const { anchor, kind, matches } = endpoint.failure;
                    unresolved.set(anchor, { anchor, kind, ...(matches === undefined ? {} : { lines: matches }) });
                }
                return {
                    result: EditCollision.result(lineAnchorIdentity, {}, {
                        unresolvedAnchors: [...unresolved.values()],
                        editCount: 1,
                        applied: 0,
                    }),
                };
            }
            for (const [index, anchor] of statement.lineMarker.marks.entries()) {
                if (typeof anchor !== "string") continue;
                const line = resolution.marker.marks[index];
                if (typeof line !== "number") {
                    throw new InvalidOperationResultError("An EDIT line anchor did not lower to a numeric line.");
                }
                // The owner validates current content, not the carried anchor's former neighborhood.
                checks.push({ anchor: lineAnchors[line - 1], line });
            }
            resolved = { ...statement, lineMarker: resolution.marker };
        }
        const uniqueChecks = [...new Map(checks.map((check) => [`${check.anchor}:${check.line}`, check])).values()];
        // {§zero-width-column-one-insert} Normalize authored scope syntax once.
        // Pattern-generated spans and scheme replacements already denote literal text.
        if (resolved.matcher === null && resolved.lineMarker !== null) {
            resolved = { ...resolved, body: Slicer.wholeLineBody(content, resolved.lineMarker, resolved.body ?? "") };
        }
        return {
            statement: resolved,
            // A strip-only EDIT authored no anchor and so carries no compare-and-swap precondition.
            precondition: uniqueChecks.length === 0 ? null : { identity: lineAnchorIdentity, checks: uniqueChecks },
            prefixFact,
            snapshot,
        };
    }


    async edit(
        statement: EditStatement,
        ctx: PlurnkSchemeContext,
        sequence?: EditSequence,
    ): Promise<DispatchResult> {
        const denial = this.#checkWritable(statement, ctx.writer, ctx.workspaceId);
        if (denial !== null) return denial;
        const schemeName = schemeNameOf(statement.target);
        if (schemeName === null || statement.target === null) {
            return MutationEffects.failure("target-required", 400, "edit requires a target scheme.", {}, { retryable: false });
        }
        const handler = this.#schemes.get(schemeName, ctx.workspaceId);
        const manifest = this.#schemes.manifestAt(schemeName, statement.target, ctx.workspaceId);
        if (handler === undefined || manifest === undefined) {
            return MutationEffects.failure("scheme-not-found", 501,
                `Scheme '${schemeName}' is not registered.`, {},
                {
                    scheme: schemeName,
                    recovery: unregisteredSchemeRecovery(this.#schemes.list(ctx.workspaceId)),
                    retryable: false,
                });
        }
        if (statement.headers !== null && schemeName !== "http" && schemeName !== "https" && schemeName !== "ws" && schemeName !== "wss") {
            return MutationEffects.failure("headers-unsupported", 400,
                `edit on '${schemeName}' does not accept headers.`, {},
                { scheme: schemeName, operation: "edit", retryable: false });
        }
        const addressedScheme = statement.target.kind === "url" ? statement.target.scheme : schemeName;
        const publishedChannel = statement.target.fragment ?? manifest.defaultChannel;
        const binding = manifest.category !== "data" ? null : await this.#resolveDataEntryAddress({
            target: statement.target, routedScheme: schemeName, handler, manifest, ctx, access: "write",
        });
        if (binding?.result !== null && binding?.result !== undefined) return binding.result;
        if (handler.editBatch === undefined) {
            return MutationEffects.failure("operation-not-implemented", 501,
                `Scheme '${schemeName}' does not implement edit.`, {},
                { scheme: schemeName, operation: "edit", retryable: false });
        }
        if (binding !== null && binding.address === null) {
            return MutationEffects.failure("entry-not-found", 404, "The edit target could not be resolved.");
        }
        const identity = await this.#editTargetIdentity(statement, ctx.workspaceId, ctx.workspaceId);
        const resolved = await this.#resolveEditAnchors(statement, identity, schemeName, manifest, ctx, sequence);
        if ("result" in resolved) return resolved.result;
        // {§edit-pattern} — a matcher expands the one authored EDIT into a batch of span edits
        // over the current content, guarded by the anchors of every line it touches.
        let batch: ResolvedEditStatement[] = [resolved.statement];
        let precondition = resolved.precondition;
        let matched: number | undefined;
        if (statement.matcher !== null) {
            const expanded = await this.expandPattern(resolved.statement, schemeName, manifest, ctx);
            if ("result" in expanded) return expanded.result;
            batch = expanded.statements;
            matched = expanded.matched;
            precondition = expanded.precondition;
            if (batch.length === 0) {
                // {§edit-pattern} zero matches is the answer: nothing touched, nothing failed.
                sequence?.forget(expanded.identity);
                return Results.assert({ status: 204, matched: 0, detail: "No span matched the pattern; the resource is unchanged." });
            }
        }
        const result = Results.assert(await handler.editBatch(batch, new SchemeCtxImpl(
            ctx,
            addressedScheme ?? schemeName,
            manifest,
            this.#liveSubscriptions,
            {
                authority: binding?.address?.authority ?? (statement.target.kind === "url" ? statement.target.hostname ?? "" : ""),
                publishedChannel,
                editPrecondition: precondition,
                patternEdit: matched !== undefined,
            },
        )));
        const expectedNormalizations = matched !== undefined ? 0 : statement.lineMarker?.marks.length === 3 ? 1 : 0;
        if (result.status < 400 && (result.scopeNormalizations?.length ?? 0) !== expectedNormalizations) {
            throw new InvalidOperationResultError(
                `EDIT normalized ${result.scopeNormalizations?.length ?? 0} scope(s), expected ${expectedNormalizations}.`,
            );
        }
        if (matched !== undefined) {
            // The batch landed as one operation: the receipt counts the spans and keeps the
            // boundary context of the first and last of them; the sequence re-reads next time.
            if (resolved.snapshot !== undefined) sequence?.forget(resolved.snapshot.identity);
            return this.withMergeFacts(statement, MutationEffects.projectEdit(PatternEdits.compactReceipt(result, matched)));
        }
        const merged = resolved.prefixFact === undefined ? [] : [resolved.prefixFact];
        this.#preparedEdits.set(statement, {
            merged,
            snapshot: resolved.snapshot,
            resolvedBatch: [resolved.statement],
            sequence,
            ...(result.editReceipt !== undefined && result.editReceipt !== null ? { batchReceipt: assertEditBatchReceipt(result.editReceipt) } : {}),
        });
        return this.withMergeFacts(statement, MutationEffects.projectEdit(result));
    }

    // {§op-methods-op-dispatch} (#1715): resolve all same-turn numeric-range edits targeting one
    // resource against the turn-start snapshot, refuse overlapping pairs before any mutation,
    // and apply disjoint edits atomically bottom-up in one handler.editBatch call.
    async editBatch(
        statements: readonly EditStatement[],
        ctx: PlurnkSchemeContext,
        sequence?: EditSequence,
    ): Promise<DispatchResult> {
        if (statements.length === 0) {
            return MutationEffects.failure("edit-empty", 400, "edit requires at least one statement.", {}, { retryable: false });
        }
        if (statements.length === 1) {
            return this.edit(statements[0], ctx, sequence);
        }
        const lead = statements[0];
        const denial = this.#checkWritable(lead, ctx.writer, ctx.workspaceId);
        if (denial !== null) return denial;
        const schemeName = schemeNameOf(lead.target);
        if (schemeName === null || lead.target === null) {
            return MutationEffects.failure("target-required", 400, "edit requires a target scheme.", {}, { retryable: false });
        }
        const handler = this.#schemes.get(schemeName, ctx.workspaceId);
        const manifest = this.#schemes.manifestAt(schemeName, lead.target, ctx.workspaceId);
        if (handler === undefined || manifest === undefined) {
            return MutationEffects.failure("scheme-not-found", 501,
                `Scheme '${schemeName}' is not registered.`, {},
                {
                    scheme: schemeName,
                    recovery: unregisteredSchemeRecovery(this.#schemes.list(ctx.workspaceId)),
                    retryable: false,
                });
        }
        for (const stmt of statements) {
            if (stmt.headers !== null && schemeName !== "http" && schemeName !== "https" && schemeName !== "ws" && schemeName !== "wss") {
                return MutationEffects.failure("headers-unsupported", 400,
                    `edit on '${schemeName}' does not accept headers.`, {},
                    { scheme: schemeName, operation: "edit", retryable: false });
            }
        }
        const addressedScheme = lead.target.kind === "url" ? lead.target.scheme : schemeName;
        const publishedChannel = lead.target.fragment ?? manifest.defaultChannel;
        const binding = manifest.category !== "data" ? null : await this.#resolveDataEntryAddress({
            target: lead.target, routedScheme: schemeName, handler, manifest, ctx, access: "write",
        });
        if (binding?.result !== null && binding?.result !== undefined) return binding.result;
        if (handler.editBatch === undefined) {
            return MutationEffects.failure("operation-not-implemented", 501,
                `Scheme '${schemeName}' does not implement edit.`, {},
                { scheme: schemeName, operation: "edit", retryable: false });
        }
        if (binding !== null && binding.address === null) {
            return MutationEffects.failure("entry-not-found", 404, "The edit target could not be resolved.");
        }
        const identity = await this.#editTargetIdentity(lead, ctx.workspaceId, ctx.workspaceId);
        if (identity === null) {
            return MutationEffects.failure("edit-target-required", 400, "edit requires a target resource.", {}, { retryable: false });
        }
        const current = await this.#current(lead, ctx);
        if (current.status === 204 || current.status === 404) {
            sequence?.forget(identity);
            return MutationEffects.failure("creation-batch-conflict", 409,
                "Multiple edit operations attempted to create the same file.", {}, { retryable: false });
        }
        if (current.status >= 300) return current;
        if (current.status !== 200) return EditCollision.result(identity);
        const content = current.content;
        const lineAnchorIdentity = current.lineAnchorIdentity;
        if (typeof content !== "string" || typeof lineAnchorIdentity !== "string" || lineAnchorIdentity.length === 0) {
            throw new InvalidOperationResultError(
                `Scheme '${schemeName}' returned READ 200 without textual content and anchor identity for edit batch.`,
            );
        }
        const lineAnchors = LineAnchors.tokens(lineAnchorIdentity, content);
        const snapshot = sequence?.observe(lineAnchorIdentity, content);
        type PublishedRead = { readonly startLine: number; readonly anchors: readonly string[] };
        let publishedReads: PublishedRead[] | null = null;
        const publishedAnchors = async (): Promise<PublishedRead[]> => {
            if (publishedReads !== null) return publishedReads;
            const rows = await ctx.db.edit_published_reads.all<{ start_line: number; anchors: string }>({ session_id: ctx.sessionId, identity: lineAnchorIdentity });
            publishedReads = rows.map(({ start_line, anchors }) => {
                const parsed: unknown = JSON.parse(anchors);
                if (!Array.isArray(parsed) || !parsed.every(LineAnchors.isAnchor)) {
                    throw new InvalidOperationResultError("A published read's anchors must be anchor tokens.");
                }
                return { startLine: start_line, anchors: parsed };
            });
            return publishedReads;
        };

        const resolvedBatch: ResolvedEditStatement[] = [];
        const perStatementMerged: EditMergeFact[][] = [];
        const priorConflicts: Array<{ readonly regions: [readonly (number | string)[], readonly (number | string)[]]; readonly relation: string }> = [];
        for (const stmt of statements) {
            let prefixFact: EditMergeFact | undefined;
            let working: EditStatement = stmt;
            const rawBody = stmt.body;
            if (typeof rawBody === "string" && rawBody.length > 0) {
                const rows = rawBody.split("\n");
                const filled = rows.filter((row) => row.length > 0);
                if (filled.length > 0 && filled.every((row) => /^ *(?:[1-9]\d*)?<@[0-9A-Za-z]{5}>/.test(row))) {
                    const pasted = filled.map((row) => {
                        const match = /^ *(\d+)?<(@[0-9A-Za-z]{5})>/.exec(row)!;
                        return { hash: match[2], line: match[1] === undefined ? null : Number(match[1]) };
                    });
                    const verifies = (anchors: readonly string[], startLine: number): boolean =>
                        pasted.every(({ hash, line }) => line !== null ? anchors[line - startLine] === hash : anchors.includes(hash));
                    const source = verifies(lineAnchors, 1)
                        ? "current"
                        : (await publishedAnchors()).some(({ anchors, startLine }) => verifies(anchors, startLine)) ? "log" : null;
                    if (source === null) {
                        prefixFact = { rule: "rendered-prefix-unverified", lines: filled.length };
                    } else {
                        prefixFact = { rule: "rendered-prefix-stripped", lines: filled.length, source };
                        const stripped = rows.map((row) => row.replace(/^ *\d*<@[0-9A-Za-z]{5}>/, ""));
                        working = { ...stmt, body: stripped.join("\n") + (stripped.length > 1 && stripped.at(-1) === "" ? "\n" : "") };
                    }
                }
            }
            perStatementMerged.push(prefixFact === undefined ? [] : [prefixFact]);
            let resolvedStmt = LineAnchors.resolved(working);
            if (resolvedStmt.lineMarker !== null && snapshot?.hasPriorMutation === true) {
                const remapped = EditSequence.remapNumericMarker(snapshot, resolvedStmt.lineMarker);
                if (!remapped.ok) {
                    priorConflicts.push({
                        regions: [resolvedStmt.lineMarker.marks, resolvedStmt.lineMarker.marks],
                        relation: "overlap-with-prior-turn-edit",
                    });
                    continue;
                }
                resolvedStmt = { ...resolvedStmt, lineMarker: remapped.marker };
            }
            if (resolvedStmt.lineMarker !== null) {
                resolvedStmt = { ...resolvedStmt, body: Slicer.wholeLineBody(content, resolvedStmt.lineMarker, resolvedStmt.body ?? "") };
            }
            resolvedBatch.push(resolvedStmt);
        }
        if (priorConflicts.length > 0) {
            return EditMutations.#numericOverlapFailure(identity, statements.length, priorConflicts, []);
        }

        // Strict disjointness check against the snapshot before any scheme mutation:
        // overlapping pairs (duplicate, shared-endpoint, containment, partial overlap,
        // whole-resource mixed with another, or identical zero-width insertion points) refuse
        // the entire batch with 409 overlapping-edits and working @anchor recovery.
        const replacements: Array<{ readonly start: number; readonly end: number; readonly startLine: number; readonly endLine: number; readonly marks: readonly (number | string)[] }> = [];
        for (const stmt of resolvedBatch) {
            const rep = Slicer.textReplacement(content, stmt.lineMarker!, stmt.body ?? "");
            if ("error" in rep) {
                return Results.assert(Slicer.lineMarkerEdit(content, stmt.lineMarker!, stmt.body ?? ""));
            }
            replacements.push({
                start: rep.start,
                end: rep.end,
                startLine: rep.startLine,
                endLine: rep.endLine,
                marks: stmt.lineMarker!.marks,
            });
        }
        const conflicts: Array<{ readonly regions: [readonly (number | string)[], readonly (number | string)[]]; readonly relation: string }> = [];
        const conflicted = new Set<number>();
        for (let i = 0; i < replacements.length; i += 1) {
            for (let j = i + 1; j < replacements.length; j += 1) {
                const a = replacements[i];
                const b = replacements[j];
                const aWhole = a.start === 0 && a.end === content.length && a.start !== a.end;
                const bWhole = b.start === 0 && b.end === content.length && b.start !== b.end;
                if (aWhole || bWhole) {
                    conflicts.push({ regions: [a.marks, b.marks], relation: "whole-resource" });
                    conflicted.add(i);
                    conflicted.add(j);
                    continue;
                }
                const aIns = a.start === a.end;
                const bIns = b.start === b.end;
                const overlaps = aIns && bIns
                    ? a.start === b.start
                    : aIns
                        ? a.start > b.start && a.start < b.end
                        : bIns
                            ? b.start > a.start && b.start < a.end
                            : a.start < b.end && b.start < a.end;
                if (!overlaps) continue;
                const [lo, hi] = a.startLine <= b.startLine ? [a, b] : [b, a];
                const sharedEndpoint = !aIns && !bIns && lo.endLine === hi.startLine && lo.startLine !== lo.endLine && hi.startLine !== hi.endLine;
                const relation = a.start === b.start && a.end === b.end
                    ? "duplicate"
                    : sharedEndpoint
                        ? "shared endpoint"
                        : (a.start <= b.start && b.end <= a.end) || (b.start <= a.start && a.end <= b.end)
                            ? "one contains the other"
                            : "overlap";
                conflicts.push({ regions: [a.marks, b.marks], relation });
                conflicted.add(i);
                conflicted.add(j);
            }
        }
        if (conflicts.length > 0) {
            const cleanRegions = replacements.flatMap((r, index) => conflicted.has(index) ? [] : [r.marks]);
            return EditMutations.#numericOverlapFailure(identity, statements.length, conflicts, cleanRegions);
        }

        const result = Results.assert(await handler.editBatch(resolvedBatch, new SchemeCtxImpl(
            ctx,
            addressedScheme ?? schemeName,
            manifest,
            this.#liveSubscriptions,
            {
                authority: binding?.address?.authority ?? (lead.target.kind === "url" ? lead.target.hostname ?? "" : ""),
                publishedChannel,
                editPrecondition: null,
                patternEdit: false,
            },
        )));
        const expectedNormalizations = statements.reduce(
            (sum, s) => sum + (s.lineMarker?.marks.length === 3 ? 1 : 0),
            0,
        );
        if (result.status < 400 && (result.scopeNormalizations?.length ?? 0) !== expectedNormalizations) {
            throw new InvalidOperationResultError(
                `EDIT normalized ${result.scopeNormalizations?.length ?? 0} scope(s), expected ${expectedNormalizations}.`,
            );
        }
        this.#preparedEdits.set(lead, {
            merged: perStatementMerged[0],
            snapshot,
            resolvedBatch,
            sequence,
            ...(result.editReceipt !== undefined && result.editReceipt !== null ? { batchReceipt: assertEditBatchReceipt(result.editReceipt) } : {}),
        });
        for (let i = 1; i < statements.length; i += 1) {
            this.#preparedEdits.set(statements[i], { merged: perStatementMerged[i] });
        }
        return this.withMergeFacts(lead, MutationEffects.projectEdit(result, statements.length));
    }

    // {§edit-pattern} {§op-invariants} — read the resource once, match, and expand into a batch of
    // coordinate edits. Every touched line's anchor guards the batch, so a same-turn change to
    // one of them collides exactly as an anchored EDIT would.
    async expandPattern(
        resolved: ResolvedEditStatement,
        schemeName: string,
        manifest: SchemeManifest,
        ctx: PlurnkSchemeContext,
    ): Promise<{ statements: ResolvedEditStatement[]; matched: number; precondition: LineAnchorPrecondition; identity: string } | { result: DispatchResult }> {
        const matcher = resolved.matcher;
        if (matcher === null) throw new Error("expandPattern requires a matcher");
        const operation = "edit";
        const refuse = (code: string, status: number, detail: string): { result: DispatchResult } => ({
            result: PatternSelection.refuse(code, status, detail, schemeName, operation),
        });
        const target = resolved.target;
        if (target === null) return refuse("edit-target-required", 400, `A pattern ${operation} requires a target resource.`);
        if (manifest.textEditScopes !== true) {
            return refuse("pattern-unsupported", 400, `Scheme '${schemeName}' has no textual lines for a pattern to select.`);
        }
        const current = await this.#current(resolved, ctx);
        if (current.status === 404) return { result: current };
        if (current.status >= 300) return { result: current };
        const content = current.content;
        const mimetype = current.mimetype;
        const identity = current.lineAnchorIdentity;
        if (typeof content !== "string" || typeof identity !== "string" || identity.length === 0) {
            throw new InvalidOperationResultError(`Scheme '${schemeName}' supplied pattern ${operation} source ${current.status} without textual content and its anchor identity.`);
        }
        const resolvedMimetype = typeof mimetype === "string" ? mimetype : "text/plain";
        if (PatternEdits.hasUnanchoredEmptyRegexMatch(matcher)) {
            return {
                result: MutationEffects.failure(
                    "pattern-empty-match",
                    422,
                    "The regex pattern matches the empty string at every character position; the resource is unchanged.",
                    {},
                    {
                        scheme: schemeName,
                        operation,
                        retryable: false,
                    },
                ),
            };
        }
        const matched = await PatternSelection.match({
            matcher, content, target, mimetype: resolvedMimetype,
            marks: resolved.lineMarker?.marks, ctx, scheme: schemeName, operation,
        });
        if ("result" in matched) return matched;
        const edits = PatternEdits.replacements(matched.spans, resolved.body ?? "", {
            content,
            mimetype: resolvedMimetype,
            dialect: matcher.dialect,
        });
        const tokens = LineAnchors.tokens(identity, content);
        const checks: LineAnchorCheck[] = PatternEdits.touchedLines(edits).flatMap((line) => tokens[line - 1] === undefined ? [] : [{ anchor: tokens[line - 1], line }]);
        return {
            statements: edits.map((edit) => ({ ...resolved, lineMarker: edit.marker, matcher: null, body: edit.body })),
            matched: edits.length,
            precondition: { identity, checks },
            identity,
        };
    }

    withMergeFacts(statement: EditStatement, result: DispatchResult): DispatchResult {
        const merged = this.mergeFacts(statement);
        return merged.length === 0 ? result : Results.assert({ ...result, merged });
    }

    recordBatchReceipt(lead: EditStatement, receipt: EditBatchReceipt): void {
        const prepared = this.#preparedEdits.get(lead);
        if (prepared !== undefined) {
            prepared.batchReceipt = receipt;
        } else {
            this.#preparedEdits.set(lead, { merged: [], batchReceipt: receipt });
        }
    }

    siblingResult(
        lead: EditStatement,
        sibling: EditStatement,
        memberIndex: number,
        leadResult: DispatchResult,
    ): DispatchResult {
        if (leadResult.status >= 400) {
            return this.withMergeFacts(sibling, leadResult);
        }
        if (leadResult.status === 304) {
            return this.withMergeFacts(sibling, Results.assert({
                status: 304,
                ...(leadResult.detail === undefined ? {} : { detail: leadResult.detail }),
            }));
        }
        const batchReceipt = this.#preparedEdits.get(lead)?.batchReceipt;
        const receipt = batchReceipt === undefined ? undefined : projectEditReceipt(batchReceipt, memberIndex);
        return this.withMergeFacts(sibling, Results.assert({
            status: leadResult.status,
            ...(receipt === undefined ? {} : { receipt }),
        }));
    }

    settleEdit(statement: EditStatement, result: DispatchResult): void {
        const prepared = this.#preparedEdits.get(statement);
        if (prepared?.snapshot !== undefined && prepared.resolvedBatch !== undefined) {
            prepared.sequence?.settleBatch(prepared.snapshot, prepared.resolvedBatch, result);
        }
    }

    mergeFacts(statement: EditStatement): readonly EditMergeFact[] {
        return this.#preparedEdits.get(statement)?.merged ?? [];
    }
}
