import { errnoCode, isRecord } from "@plurnk/plurnk-contracts";
import { lstat, realpath, rm, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import Namespace from "../core/namespace.ts";
import FileAddress from "../core/FileAddress.ts";
import ProjectRootPolicy from "../core/ProjectRootPolicy.ts";
import { entryAddress, fileMissRecovery, missDetail, missExtensions } from "../core/plurnk-uri.ts";
import { relative, isAbsolute, join } from "node:path";
import { createPatch } from "diff";
import type { FindStatement, ParsedPath } from "@plurnk/plurnk-contracts";
import EntryManifest from "./_entry-manifest.ts";
import GitMembership, { type FileCreationAdmission } from "../core/git-membership.ts";
import type { SchemeManifest, PlurnkSchemeContext } from "../core/scheme-types.ts";
import EntryFind, { emptyFindFields } from "./_entry-find.ts";
import { pathScope } from "./_path-scope.ts";
import type { FindResult } from "./_entry-find.ts";
import EntryCrud from "./_entry-crud.ts";
import type { ReadEntryResult, EntryData, WriteEntryResult, DeleteEntryResult } from "./_entry-crud.ts";
import { CoreSchemeAdapterBase } from "../core/CoreSchemeServices.ts";
import type { CoreSchemeCallContext } from "../core/CoreSchemeServices.ts";
import ErrorDetail from "../core/ErrorDetail.ts";
import Results, { type SchemeResultBase } from "../core/results.ts";
import SchemeCtxImpl from "../core/caps/SchemeCtxImpl.ts";
import type { ByteSource } from "../content/byte-view.ts";
import {
    FileByteSource,
    type EntryAddress,
    InvalidOperationResultError,
    MimetypeClassifier,
    Slicer,
    type ResolvedEditStatement,
    type ScopeNormalization,
    type ProposalApplyRequest,
    type ProposalApplyResult,
} from "@plurnk/plurnk-schemes";

// Resolved + {§file-snapshot-revision} disk-write target, or the error status to return.
type AdmittedCreation = Extract<FileCreationAdmission, { ok: true }>;
type WriteTarget =
    | { ok: true; canonical: string; rel: string; fileExists: boolean; original: string; mimetype: string; baseSig: string | null; creationAdmission: AdmittedCreation | null }
    | {
        ok: false;
        code: string;
        status: number;
        detail: string;
        extensions?: Readonly<Record<string, unknown>>;
    };
import {
    LineAnchors,
    EditCollision,
    EDIT_NOOP_DETAIL,
    MimetypeBinary,
    editReceipt,
    projectEditReceipt,
    reviewerReplacementReceipt,
    withEditReceiptParseIssues,
    assertEditBatchReceipt,
    type EditBatchReceipt,
} from "../content/index.ts";
import DbProjectionCaps from "../core/caps/DbProjectionCaps.ts";
import FileMaterialization from "../core/file-materialization.ts";
import FileSnapshot from "../core/FileSnapshot.ts";
import FilePublication, { type PublishedFile } from "../core/FilePublication.ts";

type EditResult = SchemeResultBase & { body?: string; attrs?: object; editReceipt?: EditBatchReceipt };
type ApplyArgs = { attrs: { path?: string; canonical?: string; original?: string; patched?: string; mimetype?: string; editReceipt?: EditBatchReceipt; deletePath?: string; baseSig?: string | null; existed?: boolean; [k: string]: unknown }; body?: string };
type ApplyResult = ProposalApplyResult;

// Detect mimetype from a file's path through the configured registry.
// `MimetypeClassifier.normalizeAutoText` normalizes text/plain to text/markdown ({§zero-width-column-one-insert}).
const detectFileMimetype = async (canonical: string, ctx: PlurnkSchemeContext): Promise<string> => {
    if (ctx.mimetypes === undefined) throw new Error("detectFileMimetype: configured mimetype registry is required");
    const detected = await ctx.mimetypes.detect({ path: canonical });
    return MimetypeClassifier.normalizeAutoText(detected);
};

// {§membership}: READ and FIND consume membership-backed entries, not arbitrary
// disk paths. EDIT and COPY/MOVE destinations share proposal-gated write-back;
// observational write-authority checks also govern READ's edit-anchor publication.
export default class File extends CoreSchemeAdapterBase {
    static manifest: SchemeManifest = {
        name: "file",
        storedScheme: "file",  // {§db-migrations} — durable identity, independent of displayed spelling
        // The body is typed per resource; readable is its derived projection ({§channel-selection}).
        channels: { readable: "text/markdown" },
        defaultChannel: "body",
        category: "data",
        writableBy: ["model", "client", "_plurnk"],
        volatile: false,
        modelVisible: true,
        folderScopes: true,
        textEditScopes: true,
        documentation: [
            "# file",
            "## Summary",
            "Project workspace files, addressed as bare paths relative to the project root.",
            "read and find inspect member files; edit proposes a diff for review and writes to disk once accepted. Existing non-members are invisible (`mcp:///plurnk/members.json`); admitted absent paths are created by edit, copy, or move.",
            "mcp({ server: \"plurnk\", tool: \"edit\", aside: \"create the file from the text\", arguments: { path: \"src/greet.mjs\", text: \"export const greet = (name) => `hello ${name}`;\\n\\nconsole.log(greet(\\\"world\\\"));\" } })",
            "A scoped edit replaces the addressed lines with the replacement text in its body.",
        ].join("\n\n"),
    };

    // {§fs-namespace}: a directory's canonical collection address does not depend on
    // whether its authored spelling included the slash. Membership still owns its contents.
    static async #canonSpelling(raw: string, root: string | null, pattern = false): Promise<string | null> {
        const key = Namespace.canonicalizeSpelling(raw, root);
        if (root === null || key === null || key.length === 0
            || key.endsWith("/") || pattern) return key;
        let rootMode: "unrestricted" | "confined" | "none" = "none";
        try {
            rootMode = ProjectRootPolicy.parse().mode;
        } catch {
            rootMode = "none";
        }
        if (rootMode !== "unrestricted") {
            if (rootMode === "none" || File.#beyondRoot(key) || !(await ProjectRootPolicy.isWithinDirectory(root, join(root, key)))) {
                return key;
            }
        }
        return (await File.#occupant(root, key))?.isDirectory() === true ? `${key}/` : key;
    }

    async resolveEntryAddress(target: ParsedPath, ctx: CoreSchemeCallContext, access: "read" | "write" = "read"): Promise<EntryAddress | SchemeResultBase | null> {
        const core = this.coreContext(ctx);
        const spelling = FileAddress.pathname(target);
        if (typeof spelling !== "string") return spelling;
        const pathname = await File.#canonSpelling(
            spelling,
            await FileAddress.projectRoot(core),
            FileAddress.isPattern(target),
        );
        if (pathname === null) return null;
        if (access === "write") {
            const member = await core.db.crud_get_member_sig.get<{ membership_origin: string | null }>({ workspace_id: core.workspaceId, scheme: "file", authority: "", pathname });
            const denied = File.#memberWriteDenial(pathname, member);
            if (denied !== null) return Results.failure("scheme:file", denied.code, denied.status, denied.detail, {}, denied.extensions);
        }
        return { authority: "", pathname };
    }

    static #memberWriteDenial(pathname: string, member: { membership_origin: string | null } | undefined): Extract<WriteTarget, { ok: false }> | null {
        if (!pathname.startsWith("../") || member?.membership_origin !== "git") return null;
        return {
            ok: false,
            code: "member-read-only",
            status: 403,
            detail: `The mounted member '${pathname}' is read-only.`,
            extensions: { path: pathname, retryable: false },
        };
    }

    async find(statement: FindStatement, ctx: CoreSchemeCallContext): Promise<FindResult> {
        const core = this.coreContext(ctx);
        // {§fs-namespace} Exact paths, folders and globs share the filesystem base.
        const root = await FileAddress.projectRoot(core);
        const spelling = statement.target === null ? "" : FileAddress.selector(statement.target, root);
        if (typeof spelling !== "string") return { ...emptyFindFields(), ...spelling };
        const pattern = FileAddress.isPattern(statement.target);
        const key = await File.#canonSpelling(spelling, root, pattern);
        let scope = key === null ? undefined : !pattern && key !== "" && !key.endsWith("/")
            ? { kind: "exact" as const, pathname: key, candidatePrefix: key }
            : pathScope(key, true);
        if (scope?.kind === "glob" && statement.target?.kind === "url") {
            const authored = pathScope(statement.target.pathname, true);
            // Structural catalogs use a literal prefix, even when its URL needs quoting.
            if (authored.kind === "glob" && (authored.shallowPrefix !== null || authored.recursivePrefix !== null)) {
                const spelled = FileAddress.pathname(statement.target);
                if (typeof spelled !== "string") return { ...emptyFindFields(), ...spelled };
                const literal = Namespace.canonicalizeSpelling(spelled, root)!;
                const prefix = literal.slice(0, authored.shallowPrefix !== null ? -1 : -2);
                scope = { ...scope, candidatePrefix: prefix,
                    shallowPrefix: authored.shallowPrefix === null ? null : prefix,
                    recursivePrefix: authored.recursivePrefix === null ? null : prefix };
            }
        }
        return EntryFind.findWorkspaceEntries(statement, core, File.manifest, {
            ...(scope === undefined ? {} : { scope }),
            ...(root === null ? {} : { pathBase: root }),
            bytes: (pathname) => this.byteSource({ authority: "", pathname }, core),
            ...(core.ambientMembers === undefined ? {} : { ambient: core.ambientMembers }),
        });
    }

    // {§membership} COPY/MOVE sources are membership-backed entry reads.
    async readEntry(pathname: string, ctx: CoreSchemeCallContext): Promise<ReadEntryResult> {
        const core = this.coreContext(ctx);
        // {§scheme-address} {§fs-namespace} All read paths resolve the same member key.
        const root = await FileAddress.projectRoot(core);
        const key = root === null ? pathname : Namespace.canonicalize(pathname, root);
        const canonical = key ?? pathname;
        const result = "entries" in ctx
            ? await ctx.entries.read(canonical)
            : await EntryCrud.readEntry(
                { authority: "", pathname: canonical },
                core,
                "file",
            );
        if (result.status !== 404) return result;
        const refusal = await this.missRefusal(pathname, core, { entry: null });
        return refusal === null ? result : { ...refusal, entry: null };
    }

    // {§binary-parity} — a member's bytes straight from disk: sized first, then only the window asked
    // for is read; nothing is buffered beyond it and nothing is stored.
    byteSource({ pathname }: { readonly authority: string; readonly pathname: string }, ctx: CoreSchemeCallContext): ByteSource {
        const core = this.coreContext(ctx);
        const locate = async (): Promise<string | null> => {
            const root = await FileAddress.projectRoot(core);
            if (root === null) return null;
            const key = Namespace.canonicalize(pathname, root);
            return key === null ? null : join(root, key);
        };
        return new FileByteSource(locate);
    }

    // {§fs-namespace} — a file is read only as a member: an occupied non-member file on disk says so
    // and names the admission door; an absent path reports that no member is at the address.
    static #beyondRoot(key: string): boolean { return key === ".." || key.startsWith("../"); }

    async missRefusal(pathname: string, core: PlurnkSchemeContext, fields: Record<string, null>): Promise<SchemeResultBase | null> {
        const root = await FileAddress.projectRoot(core);
        if (root === null) return null;
        const key = Namespace.canonicalize(pathname, root);
        if (key === null) return null;
        let rootMode: "unrestricted" | "confined" | "none" = "none";
        try {
            rootMode = ProjectRootPolicy.parse().mode;
        } catch {
            rootMode = "none";
        }
        if (rootMode === "none") return null;
        if (rootMode === "confined" && (File.#beyondRoot(key) || !(await ProjectRootPolicy.isWithinDirectory(root, join(root, key))))) {
            return null;
        }
        const occupant = await File.#occupant(root, key);
        if (occupant?.isDirectory() === true) {
            const { code, detail, extensions } = File.#directoryFacts(key, "read", root);
            return Results.failure("scheme:file", code, 404, detail, fields, extensions);
        }
        const occupied = occupant?.isFile() === true;
        // {§fs-namespace} — admission is the recovery for a non-member file unless an exclusion covers it (#1005).
        const exclusion = occupied ? await GitMembership.exclusionOf(core.db, core.workspaceId, key) : null;
        const ignoredBy = occupied && exclusion === null ? await GitMembership.ignoreSource(core.db, core.workspaceId, key, undefined) : null;
        const address = entryAddress("file", "", key, root);
        // {§fs-namespace} The miss names the key inside the root and the absolute address beyond it.
        const named = File.#beyondRoot(key) ? address : key;
        return Results.failure(
            "scheme:file",
            occupied ? "entry-not-member" : "entry-not-found",
            404,
            occupied
                ? `'${key}' exists on disk but is not a member of this workspace.`
                : missDetail("file", named),
            fields,
            {
                target: address,
                recovery: occupied
                    ? exclusion !== null
                        ? `A members exclusion (\`!${exclusion}\`) covers it: only the user can lift it.`
                        : ignoredBy !== null
                            // {§membership}
                            ? `Git ignores it (\`${ignoredBy.file}\` line ${ignoredBy.line}); admit it with \`mcp({ server: "plurnk", tool: "members", arguments: { path: "<path>" } })\`.`
                            : "Admit it with `mcp({ server: \"plurnk\", tool: \"members\", arguments: { path: \"<path>\" } })`."
                    : fileMissRecovery(named),
                retryable: false,
            },
        );
    }

    static async #occupant(root: string, key: string): Promise<Stats | null> {
        try { return await lstat(join(root, key)); }
        catch (cause) {
            const code = errnoCode(cause);
            if (code !== "ENOENT" && code !== "ENOTDIR") throw cause;
            return null;
        }
    }

    // {§fs-namespace} — a directory is named as one, never as a missing or non-member
    // file; a READ or KILL of it carries the listing that shows its files ({§diagnostic-observation}).
    static #directoryFacts(key: string, op: "read" | "edit" | "kill", root: string): { code: "path-is-directory"; detail: string; extensions: { target: string; recovery?: string; retryable: false } } {
        const target = entryAddress("file", "", key, root);
        const named = File.#beyondRoot(key) ? target : key;
        const folderTarget = target.endsWith("/") ? target : `${target}/`;
        const listing = `\`mcp({ server: "plurnk", tool: "find", arguments: { path: ${JSON.stringify(folderTarget)} } })\` lists its files.`;
        const { detail, recovery } = {
            read: { detail: `'${named}' is a directory, not a file; read reads one file.`, recovery: listing },
            edit: { detail: `'${named}' is a directory, not a file; edit writes one file.`, recovery: undefined },
            kill: { detail: `'${named}' is a directory, not a file; kill removes one file.`, recovery: listing },
        }[op];
        return { code: "path-is-directory", detail, extensions: { target, ...(recovery === undefined ? {} : { recovery }), retryable: false } };
    }

    // {§membership} disk-write gate, shared by edit() and writeEntry() (the COPY/MOVE
    // dest). Resolves the canonical path; enforces containment (traversal → 403),
    // membership (existing non-member → 403, the `.env` protection), the read-only
    // overlay (→ 403), and binary (→ 415); reads current content for the diff. A
    // not-found path is fine — we propose to CREATE. ONE home for the gate: an edit
    // and a copy into file:/// are the same disk write under the same review.
    // {§membership} — membership/containment/read-only/binary gate before any disk write
    async #resolveWriteTarget(pathname: string, ctx: PlurnkSchemeContext, bytesMode = false): Promise<WriteTarget> {
        const root = await FileAddress.projectRoot(ctx);
        if (root === null) {
            return {
                ok: false,
                code: "project-root-required",
                status: 400,
                detail: "The workspace has no project root, so it cannot write files.",
                extensions: { retryable: false },
            };
        }
        // {§fs-namespace} — the write side resolves through the SAME canonicalizer as reads;
        // a spelling that names nothing a file can be is refused before any disk touch.
        // A leading `../` run is a legitimate outside-root mount key, not an escape
        // ({§fs-namespace}); canonicalize returns null only for a spelling that names
        // nothing a file can be, so the refusal says that and never invents a boundary.
        const key = Namespace.canonicalize(pathname, root);
        if (key === null) {
            return {
                ok: false,
                code: "path-names-no-file",
                status: 403,
                detail: `The spelling '${pathname}' does not name a file: it is empty, or it names a directory.`,
                extensions: {
                    requestedPath: pathname,
                    recovery: "Name a file.",
                    retryable: false,
                },
            };
        }
        const isMount = key.startsWith("../");
        const rootPolicy = ProjectRootPolicy.parse();
        if (rootPolicy.mode === "none") {
            return {
                ok: false,
                code: "project-root-forbidden",
                status: 403,
                detail: "Project roots are disabled by operator policy.",
                extensions: {
                    retryable: false,
                },
            };
        }
        if (rootPolicy.mode === "confined") {
            if (isMount || !(await ProjectRootPolicy.isWithinDirectory(root, join(root, key)))) {
                return {
                    ok: false,
                    code: "path-outside-workspace",
                    status: 403,
                    detail: `Operator policy confines file operations to the workspace project root; '${pathname}' resolves outside it.`,
                    extensions: {
                        requestedPath: pathname,
                        recovery: "Choose a path inside the workspace project root.",
                        retryable: false,
                    },
                };
            }
        }

        let canonical: string;
        const requested = join(root, key);
        let fileExists = true;
        try {
            canonical = await realpath(requested);
        } catch (err) {
            if (errnoCode(err) !== "ENOENT") throw err;
            // A dangling final symlink occupies the name even though realpath cannot
            // follow it. Treat it as the same opaque existing non-member as O_EXCL.
            try {
                await lstat(requested);
                return {
                    ok: false,
                    code: "path-occupied-by-nonmember",
                    status: 403,
                    detail: `A non-member file already occupies '${key}'.`,
                    extensions: {
                        path: key,
                        recovery: "Choose an unoccupied member path.",
                        retryable: false,
                    },
                };
            } catch (occupancyCause) {
                if (errnoCode(occupancyCause) !== "ENOENT") throw occupancyCause;
            }
            canonical = await FileSnapshot.prospectivePath(requested);
            fileExists = false;
        }
        if (!isMount) {
            const relBare = relative(await realpath(root), canonical);
            // in-tree keys whose realpath escapes (a symlink out) stay refused: not to contain the
            // model, but because the key would be a lie — an in-namespace name for bytes the mount
            // table never mounted. An operator who wants that file mounts it, and then it has an
            // honest name.
            if (relBare.startsWith("..") || isAbsolute(relBare)) {
                return {
                    ok: false,
                    code: "path-outside-workspace",
                    status: 403,
                    detail: `A symlink on '${pathname}' resolves outside the namespace.`,
                    extensions: {
                        requestedPath: pathname,
                        retryable: false,
                    },
                };
            }
        }
        const rel = key;  // the bare canonical member key ({§fs-namespace}) — storage ≡ wire

        let original = "";
        let baseSig: string | null = null;  // the snapshot signature the proposal is computed against; null = create (assumed-absent)
        let sourceMimetype: string | null = null;
        let creationAdmission: AdmittedCreation | null = null;
        if (fileExists) {
            const member = await ctx.db.crud_read_file_snapshot.get<{ id: number; synced_sig: string | null; membership_origin: string | null; attributes: string; content: string | null; source_mimetype: string | null }>({ workspace_id: ctx.workspaceId, pathname: rel });
            // {§fs-namespace} — the occupancy fact (POSIX O_EXCL precedent): something invisible
            // occupies the path; existence leaks, content stays dark. The model picks another name.
            if (member === undefined && (await lstat(requested)).isDirectory()) {
                return { ok: false, status: 403, ...File.#directoryFacts(rel, "edit", root) };
            }
            if (member === undefined) {
                return {
                    ok: false,
                    code: "path-occupied-by-nonmember",
                    status: 403,
                    detail: `A non-member file already occupies '${rel}'.`,
                    extensions: {
                        path: rel,
                        recovery: "Choose an unoccupied member path.",
                        retryable: false,
                    },
                };
            }
            const denied = File.#memberWriteDenial(rel, member);
            if (denied !== null) return denied;
            const currentMaterialization = FileMaterialization.classify((await stat(canonical)).size);
            if (currentMaterialization.disposition === "input-limit") {
                return { ok: false, ...FileMaterialization.rejection(rel, currentMaterialization) };
            }
            // {§file-snapshot-revision}: retain the materialized baseline through approval.
            const revision = FileSnapshot.decode(member.synced_sig);
            if (revision === null || revision.hash === null || member.content === null || member.source_mimetype === null) {
                const conflict = EditCollision.result(rel);
                return { ok: false, code: "edit-collision", status: conflict.status, detail: conflict.problem!.detail };
            }
            original = member.content;
            baseSig = member.synced_sig;
            sourceMimetype = member.source_mimetype;
        } else {
            const admission = await GitMembership.planCreation(ctx.db, ctx.workspaceId, rel, ctx.signal);
            if (!admission.ok) return admission;
            creationAdmission = admission;
        }

        const mimetype = sourceMimetype ?? await detectFileMimetype(canonical, ctx);
        // {§binary-parity} — a text EDIT still cannot author bytes into a binary file (a text body is
        // not bytes). A whole-resource or byte-range TRANSFER passes bytesMode: it writes the source's
        // bytes verbatim, so the binary mimetype is the point, not an error.
        if (!bytesMode && await MimetypeBinary.isBinaryMimetype(mimetype, ctx.mimetypes)) {
            return {
                ok: false,
                code: "binary-write-unsupported",
                status: 415,
                detail: `A text edit cannot author binary '${mimetype}'.`,
                extensions: {
                    mimetype,
                    retryable: false,
                },
            };
        }
        return { ok: true, canonical, rel, fileExists, original, mimetype, baseSig, creationAdmission };
    }

    // {§file-snapshot-revision}, {§proposal}: return status=202
    // with a udiff body for client review and attrs carrying the full patched
    // content. Engine pauses dispatch and calls applyResolution() after accept.
    async editBatch(statements: readonly ResolvedEditStatement[], ctx: CoreSchemeCallContext): Promise<EditResult> {
        LineAnchors.assertResolved(statements);
        const failure = (
            code: string,
            status: number,
            detail: string,
            extensions: Readonly<Record<string, unknown>> = {},
        ): EditResult => Results.failure("scheme:file", code, status, detail, {}, extensions);
        const statement = statements[0];
        if (statement === undefined) {
            return failure(
                "edit-empty",
                400,
                "edit requires at least one statement.",
                {
                    recovery: "Provide an edit statement.",
                    retryable: false,
                },
            );
        }
        const core = this.coreContext(ctx);
        if (statement.target === null) {
            return failure(
                "edit-target-required",
                400,
                "edit requires a target path.",
                {
                    recovery: "Provide the file target.",
                    retryable: false,
                },
            );
        }
        const pathname = FileAddress.pathname(statement.target);
        if (typeof pathname !== "string") return pathname;
        const target = await this.#resolveWriteTarget(Namespace.expandHome(pathname), core);
        if (!target.ok) return failure(target.code, target.status, target.detail, target.extensions);
        const { canonical, rel, fileExists, original, mimetype, baseSig } = target;
        const selectedRevision = SchemeCtxImpl.fileRevisionOf(ctx);
        if (selectedRevision !== undefined && selectedRevision !== baseSig) return EditCollision.result(rel);
        for (const candidate of statements.slice(1)) {
            if (candidate.target === null) {
                return failure(
                    "edit-batch-mismatch",
                    400,
                    "The edit batch spans multiple resources.",
                    {
                        recovery: "Submit a separate edit batch for each resource.",
                        retryable: false,
                    },
                );
            }
            const candidatePathname = FileAddress.pathname(candidate.target);
            if (typeof candidatePathname !== "string") return candidatePathname;
            const candidateTarget = await this.#resolveWriteTarget(Namespace.expandHome(candidatePathname), core);
            if (!candidateTarget.ok || candidateTarget.rel !== rel) {
                return failure(
                    "edit-batch-mismatch",
                    400,
                    "The edit batch spans multiple resources.",
                    {
                        recovery: "Submit a separate edit batch for each resource.",
                        retryable: false,
                    },
                );
            }
        }

        const precondition = SchemeCtxImpl.editPreconditionOf(ctx);
        if (precondition !== null && !LineAnchors.satisfies(precondition, original)) {
            return EditCollision.result(precondition.identity);
        }

        // {§edit} — markerless content creates a new
        // file; every existing-file rewrite states its range explicitly.
        let patched: string;
        let scopeNormalizations: ReadonlyArray<ScopeNormalization> | undefined;
        let merges: ReturnType<typeof Slicer.lineMarkerEditBatch>["merges"];
        let appliedEdits: ReturnType<typeof Slicer.lineMarkerEditBatch>["applied"];
        if (fileExists) {
            if (statements.some(({ lineMarker }) => lineMarker === null)) {
                return failure(
                    "line-marker-required",
                    400,
                    "edit of an existing file requires a line marker.",
                    {
                        recovery: "Name the lines to replace with `range: \"@hash\"` or `range: \"@start,@end\"` from a read of the file; `range: \"@hash,1,@hash,1\"` inserts before that line, `range: \"0\"` / `range: \"-1\"` prepends or appends, and `range: \"1,-1\"` replaces the whole file.",
                        retryable: false,
                    },
                );
            }
            const edits = statements.map((candidate) => ({ marker: candidate.lineMarker!, body: candidate.body ?? "" }));
            const result = Slicer.lineMarkerEditBatch(original, edits);
            if (result.status !== 200) return Results.assert(result);
            patched = result.result ?? "";
            scopeNormalizations = result.scopeNormalizations;
            merges = result.merges;
            appliedEdits = result.applied;
        } else {
            if (statements.length !== 1) {
                return failure(
                    "creation-batch-conflict",
                    409,
                    "Multiple edit operations attempted to create the same file.",
                    {
                        recovery: "Create the file with one edit before applying additional edits.",
                        retryable: false,
                    },
                );
            }
            patched = statement.body ?? "";
        }

        if (fileExists && patched === original) return {
            status: 304,
            detail: EDIT_NOOP_DETAIL,
            ...(scopeNormalizations === undefined ? {} : { scopeNormalizations }),
        };  // {§edit} — teaching rides the receipt, not the hot path (#342)

        const proposedMaterialization = FileMaterialization.classify(Buffer.byteLength(patched));
        if (proposedMaterialization.disposition === "input-limit") {
            const rejection = FileMaterialization.rejection(rel, proposedMaterialization, true);
            return failure(rejection.code, rejection.status, rejection.detail, rejection.extensions);
        }

        const formatError = await new DbProjectionCaps(core).validateContent(
            patched,
            mimetype,
            fileExists ? original : null,
        );
        if (formatError !== null) {
            return failure(
                "edit-format-invalid",
                422,
                `The edit produces invalid ${mimetype}: ${formatError}`,
                { mimetype, retryable: false },
            );
        }

        const patch = createPatch(rel, original, patched, "current", "proposed");
        const receiptEdits = fileExists
            ? (appliedEdits ?? statements.map((candidate) => ({ marker: candidate.lineMarker!, body: candidate.body ?? "" })))
            : [{ marker: { marks: [1, -1] as [number, number] }, body: patched }];
        const batchReceipt = editReceipt(
            original,
            patched,
            receiptEdits,
            undefined,
            EntryManifest.toPath("file", "", rel, await FileAddress.projectRoot(core)),
            SchemeCtxImpl.isPatternEdit(ctx) ? { boundaryOnly: true } : undefined,
        );
        return {
            status: 202,
            body: patch,
            editReceipt: batchReceipt,
            ...(scopeNormalizations === undefined ? {} : { scopeNormalizations }),
            ...(merges === undefined ? {} : { merges }),
            attrs: { path: rel, canonical, original, patch, patched, mimetype, editReceipt: batchReceipt, baseSig, existed: fileExists },
        };
    }

    async edit(statement: ResolvedEditStatement, ctx: CoreSchemeCallContext): Promise<EditResult> {
        return this.editBatch([statement], ctx);
    }

    // COPY/MOVE INTO file:/// — the dest write. Same {§membership} gate as edit, same 202
    // proposal + applyResolution path: a copy onto disk is a disk write and earns
    // the identical human review. ResourceMutations.#copyOrchestration propagates this 202;
    // ProposalLifecycle.sessionApply routes the accept back here via the dest scheme;
    // applyResolution() writes the file + registers the entry. The copied content
    // is the source's body channel (full replacement — files are body-only).
    async writeEntry(pathname: string, entry: EntryData, ctx: CoreSchemeCallContext): Promise<WriteEntryResult> {
        const core = this.coreContext(ctx);
        const bodyChannel = entry.channels.body;
        if (bodyChannel === undefined) {
            return {
                ...Results.failure(
                    "scheme:file",
                    "body-channel-required",
                    400,
                    "A file write requires a body channel.",
                    { created: false, entryId: null },
                    {
                        recovery: "Provide the file content in the body channel.",
                        retryable: false,
                    },
                ),
                created: false,
                entryId: null,
            };
        }
        const bytes = bodyChannel.bytes;
        const target = await this.#resolveWriteTarget(pathname, core, bytes !== undefined);
        if (!target.ok) {
            return {
                ...Results.failure("scheme:file", target.code, target.status, target.detail, { created: false, entryId: null }, target.extensions),
                created: false,
                entryId: null,
            };
        }
        const { canonical, rel, fileExists, original, baseSig } = target;
        // {§copy}: retain the admitted per-call type on creation.
        const mimetype = fileExists ? target.mimetype : bodyChannel.mimetype;
        const selectedRevision = SchemeCtxImpl.fileRevisionOf(ctx);
        if (selectedRevision !== undefined && selectedRevision !== baseSig) return {
            ...EditCollision.result(rel), created: false, entryId: null,
        };
        if (bytes !== undefined) {
            // {§binary-parity} — a byte write carries no text diff; the receipt is the byte count and
            // the bytes ride attrs.patchedBytes to applyResolution, which writes them verbatim to disk.
            return { status: 202, created: !fileExists, entryId: null, body: `${bytes.length} bytes`, attrs: { path: rel, canonical, original, patchedBytes: bytes, patched: "", mimetype, baseSig, existed: fileExists } };
        }
        const patched = bodyChannel.content;
        const proposedMaterialization = FileMaterialization.classify(Buffer.byteLength(patched));
        if (proposedMaterialization.disposition === "input-limit") {
            const rejection = FileMaterialization.rejection(rel, proposedMaterialization, true);
            return {
                ...Results.failure("scheme:file", rejection.code, rejection.status, rejection.detail, { created: false, entryId: null }, rejection.extensions),
                created: false,
                entryId: null,
            };
        }
        const patch = createPatch(rel, original, patched, "current", "proposed");
        return { status: 202, created: !fileExists, entryId: null, body: patch, attrs: { path: rel, canonical, original, patch, patched, mimetype, baseSig, existed: fileExists } };
    }

    // applyResolution — called by Engine.dispatch after a proposed log
    // entry resolves with decision=accept. Two responsibilities:
    //   1. Write the patched content to disk.
    //   2. Register the file as an entry so it appears in the manifest and the
    //      model can READ its full landed work.
    // The attrs an accepted file proposal carries back are the ones this scheme's own proposal wrote;
    // each is read by its type, and the receipt by its own assert.
    static #applyAttrs(value: object): ApplyArgs["attrs"] {
        if (!isRecord(value)) throw new InvalidOperationResultError("The accepted file proposal's attrs are not a record.");
        const string = (key: string): string | undefined => {
            const field = value[key];
            if (field !== undefined && typeof field !== "string") {
                throw new InvalidOperationResultError(`The accepted file proposal's attrs.${key} is not a string.`);
            }
            return field;
        };
        if (value.existed !== undefined && typeof value.existed !== "boolean") {
            throw new InvalidOperationResultError("The accepted file proposal's attrs.existed is not a boolean.");
        }
        return {
            ...value,
            path: string("path"),
            canonical: string("canonical"),
            original: string("original"),
            patched: string("patched"),
            mimetype: string("mimetype"),
            deletePath: string("deletePath"),
            baseSig: value.baseSig === null ? null : string("baseSig"),
            existed: value.existed,
            editReceipt: value.editReceipt === undefined ? undefined : assertEditBatchReceipt(value.editReceipt),
        };
    }

    // {§edit-result-receipt-projection} — accepted EDITs return the receipt for what
    // landed. Dispatcher composes COPY/MOVE effects after this hook returns.
    async applyResolution(request: ProposalApplyRequest, ctx: CoreSchemeCallContext): Promise<ApplyResult> {
        const core = this.coreContext(ctx);
        const attrs = File.#applyAttrs(request.attrs);
        const { body } = request;
        if (typeof attrs.deletePath === "string") return this.#applyDelete(attrs.deletePath, attrs.baseSig ?? null, typeof attrs.mimetype === "string" ? attrs.mimetype : null, core);
        const canonical = attrs.canonical;
        const relPath = attrs.path;
        const patched = body ?? attrs.patched;
        // {§binary-parity} — a byte write (COPY/MOVE of a binary) carries its bytes here; the disk
        // write emits them verbatim and the member registers with empty text content (bytes on disk).
        const patchedBytes = attrs.patchedBytes instanceof Uint8Array ? attrs.patchedBytes : undefined;
        const mimetype = attrs.mimetype;
        if (typeof canonical !== "string" || canonical.length === 0) {
            throw new InvalidOperationResultError("The accepted file proposal is missing attrs.canonical.");
        }
        if (typeof relPath !== "string" || relPath.length === 0) {
            throw new InvalidOperationResultError("The accepted file proposal is missing attrs.path.");
        }
        if (typeof patched !== "string") {
            throw new InvalidOperationResultError("The accepted file proposal is missing patched content.");
        }
        if (typeof mimetype !== "string" || mimetype.length === 0) {
            throw new InvalidOperationResultError("The accepted file proposal is missing attrs.mimetype.");
        }
        const existed = attrs.existed === true;
        const baseline = FileSnapshot.decode(attrs.baseSig ?? null);
        if (existed && (baseline === null || baseline.hash === null)) return EditCollision.result(relPath, { outcome: "edit_collision" });
        if (patchedBytes === undefined) {
            const proposedMaterialization = FileMaterialization.classify(Buffer.byteLength(patched));
            if (proposedMaterialization.disposition === "input-limit") {
                const rejection = FileMaterialization.rejection(relPath, proposedMaterialization, true);
                return Results.failure("scheme:file", rejection.code, rejection.status, rejection.detail, {}, rejection.extensions);
            }
        }
        let receipt = attrs.editReceipt;
        const original = attrs.original ?? (existed ? null : "");
        if (body !== undefined && body !== attrs.patched) {
            receipt = await File.#reviewerReceipt(core, { attrs, relPath, original, patched, receipt });
        }
        if (receipt !== undefined) {
            const parseIssues = await new DbProjectionCaps(core).parseIssueTransition(
                existed ? original : null,
                patched,
                mimetype,
            );
            receipt = withEditReceiptParseIssues(receipt, parseIssues);
        }
        return FileSnapshot.serialize(canonical, async () => {
            const acceptedTarget = await this.#resolveWriteTarget(relPath, core, patchedBytes !== undefined);
            if (!acceptedTarget.ok) return Results.failure("scheme:file", acceptedTarget.code, acceptedTarget.status,
                acceptedTarget.detail, {}, acceptedTarget.extensions);
            if (acceptedTarget.canonical !== canonical || acceptedTarget.fileExists !== existed) return EditCollision.result(relPath, { outcome: "edit_collision" });
            const creationAdmission = acceptedTarget.creationAdmission;
            const root = await FileAddress.projectRoot(core);
            if (root === null) throw new InvalidOperationResultError("An accepted file write has no workspace project root.");
            const publication = await FilePublication.write(join(root, relPath), canonical, baseline, patchedBytes ?? Buffer.from(patched));
            if (publication.status === "conflict") return EditCollision.result(relPath, { outcome: "edit_collision" });
            if (publication.status === "failed") {
                console.error(`File publication failed for '${relPath}':`, publication.cause);
                return Results.failure(
                    "scheme:file",
                    "write-failed",
                    500,
                    `${publication.published ? "The file was published, but settlement failed" : "The file was not published"}: ${ErrorDetail.preview(publication.cause)}`,
                    { outcome: "write_failed", ...(publication.published ? { effects: [{ target: relPath, action: existed ? "update" : "create" }] } : {}) },
                    {
                        path: relPath,
                        stage: "filesystem-publication",
                        published: publication.published,
                    },
                );
            }
            // Register the exact mimetype resolved at proposal time, then complete the
            // membership-owned incorporation transaction. No fallible receipt work follows.
            try {
                // {§db-migrations} — file members persist under the reserved
                // `file` identity; bare-path rendering is a projection of that row.
                // {§binary-parity} — a binary member registers with empty text content: its bytes live on
                // disk and READ serves them through byteSource; the next membership reconcile materializes
                // the facts line and source projection the way a git-tracked binary member gets them.
                const registerContent = patchedBytes !== undefined ? "" : patched;
                const write = await EntryCrud.writeEntry({ authority: "", pathname: relPath }, {
                    channels: { body: { content: registerContent, mimetype } },
                    attributes: patchedBytes === undefined
                        ? FileMaterialization.attributes(FileMaterialization.classify(Buffer.byteLength(patched)))
                        : {},
                }, core, "file", { syncedSig: JSON.stringify(publication.revision) });
                const { entryId } = write;
                if (!existed) {
                    if (entryId === null || creationAdmission === null || !creationAdmission.ok) {
                        throw new InvalidOperationResultError("A created file is missing its entry or admission decision.");
                    }
                    await GitMembership.incorporateCreation(
                        core.db,
                        core.workspaceId,
                        entryId,
                        relPath,
                        creationAdmission,
                    );
                }
            } catch (err) {
                if (!existed) return File.#rollbackCreation(core, relPath, publication.revision, err);
                // An existing-file write has already changed disk. Surface the partial
                // failure rather than pretending the addressable entry followed it.
                console.error(`File registration failed for '${relPath}':`, err);
                return Results.failure(
                    "scheme:file",
                    "materialization-failed",
                    500,
                    `The file was written to disk but could not be registered: ${ErrorDetail.preview(err)}`,
                    { outcome: "materialize_failed", effects: [{ target: relPath, action: "update" }] },
                    {
                        path: relPath,
                        stage: "entry-registration",
                        retryable: false,
                    },
                );
            }
            // {§log-wire-format} — what this write did to the text, current to proposed, kept on the
            // operation row being settled; a byte write keeps no patch.
            this.invalidateStorageFs(root);
            this.notifyFileChanged({
                workspaceId: core.workspaceId,
                paths: [relPath],
                source: core.writer === "client" ? "client" : "model",
                event: "write",
            });
            if (core.logEntryId !== undefined && patchedBytes === undefined && typeof original === "string") {
                await core.db.log_append_patch.run({ id: core.logEntryId, patch: createPatch(relPath, original, patched, "current", "proposed") });
            }
            if (receipt === undefined) return { status: 200 };
            const patternMatched = typeof attrs.patternMatched === "number" && !("disposition" in receipt)
                ? attrs.patternMatched
                : undefined;
            const last = patternMatched !== undefined && patternMatched > 1 && !("disposition" in receipt) && receipt.effects.length > 1
                ? receipt.effects[receipt.effects.length - 1]
                : undefined;
            return {
                status: 200,
                editReceipt: receipt,
                result: {
                    ...(patternMatched === undefined ? {} : { matched: patternMatched }),
                    receipt: projectEditReceipt(receipt, 0),
                    ...(last === undefined ? {} : { last }),
                },
            };
        });
    }

    // {§edit-result-receipt-projection} A reviewer's replacement lands as its own receipt against the original:
    // the proposed content's receipt first, when the proposal carried none, then the replacement's over it.
    static async #reviewerReceipt(core: PlurnkSchemeContext, args: {
        attrs: ApplyArgs["attrs"];
        relPath: string;
        original: string | null;
        patched: string;
        receipt: EditBatchReceipt | undefined;
    }): Promise<EditBatchReceipt> {
        const { attrs, relPath, original, patched } = args;
        let { receipt } = args;
        if (original === null) {
            throw new InvalidOperationResultError("A reviewer-modified file proposal is missing its original content.");
        }
        if (receipt === undefined) {
            if (typeof attrs.patched !== "string") {
                throw new InvalidOperationResultError(
                    "The reviewer-modified file proposal is missing its proposed content.",
                );
            }
            receipt = editReceipt(
                original,
                attrs.patched,
                [{ marker: { marks: [1, -1] }, body: attrs.patched }],
                undefined,
                EntryManifest.toPath("file", "", relPath, await FileAddress.projectRoot(core)),
            );
        }
        return reviewerReplacementReceipt(original, patched, receipt, undefined, EntryManifest.toPath("file", "", relPath, await FileAddress.projectRoot(core)));
    }

    // A created file whose incorporation failed is rolled back — its entry row and, when the path still holds
    // exactly what was published, the file — and the failure says whether the rollback was complete.
    static async #rollbackCreation(
        core: PlurnkSchemeContext,
        relPath: string,
        revision: Extract<PublishedFile, { status: "published" }>["revision"],
        err: unknown,
    ): Promise<ApplyResult> {
        const rollbackErrors: unknown[] = [];
        try {
            const row = await core.db.crud_find_workspace_entry.get<{ id: number }>({
                workspace_id: core.workspaceId,

                scheme: "file",
                authority: "",
                pathname: relPath,
            });
            if (row !== undefined) await core.db.crud_delete_entry.run({ entry_id: row.id });
        } catch (rollbackCause) {
            rollbackErrors.push(rollbackCause);
        }
        try {
            const current = await FileSnapshot.acquire(revision.canonical, null);
            if (current === null && await FileSnapshot.observe(revision.canonical) !== null) {
                throw new Error("The created path changed during rollback validation; it was preserved.");
            }
            if (current !== null && !FileSnapshot.matches(revision, current.revision)) {
                throw new Error("The created path changed; its replacement was preserved.");
            }
            if (current !== null) await rm(revision.canonical);
        } catch (rollbackCause) {
            if (errnoCode(rollbackCause) !== "ENOENT") {
                rollbackErrors.push(rollbackCause);
            }
        }
        if (rollbackErrors.length > 0) {
            const rollback = new AggregateError(rollbackErrors, `Creation rollback failed for '${relPath}'.`);
            console.error(`File creation failed and rollback was incomplete for '${relPath}':`, err, rollback);
            return Results.failure(
                "scheme:file",
                "creation-rollback-failed",
                500,
                `The file could not be incorporated and rollback was incomplete: ${ErrorDetail.preview(rollback)}`,
                { outcome: "creation_rollback_failed", effects: [{ target: relPath, action: "create" }] },
                {
                    path: relPath,
                    stage: "creation-rollback",
                    cause: ErrorDetail.preview(err),
                    retryable: false,
                },
            );
        }
        console.error(`File creation incorporation failed for '${relPath}':`, err);
        return Results.failure(
            "scheme:file",
            "creation-incorporation-failed",
            500,
            `The file could not be incorporated, so its exclusive creation was rolled back: ${ErrorDetail.preview(err)}`,
            { outcome: "creation_rolled_back" },
            {
                path: relPath,
                stage: "membership-incorporation",
                retryable: false,
            },
        );
    }

    async #applyDelete(pathname: string, baseSig: string | null, mimetype: string | null, core: PlurnkSchemeContext): Promise<ApplyResult> {
        const baseline = FileSnapshot.decode(baseSig);
        if (baseline === null || baseline.hash === null) return EditCollision.result(pathname);
        const root = await FileAddress.projectRoot(core);
        if (root === null) throw new InvalidOperationResultError("An accepted file deletion has no workspace project root.");
        const requested = join(root, pathname);
        return FileSnapshot.serialize(baseline.canonical, async () => {
            // {§log-wire-format} — a text member's bytes, within the materialization bound, before they
            // go; a binary or oversized member leaves no patch.
            const textual = mimetype !== null && core.mimetypes !== undefined && !(await MimetypeBinary.isBinaryMimetype(mimetype, core.mimetypes));
            const bounded = textual ? await FileSnapshot.acquire(requested, FileMaterialization.maximumBytes()) : null;
            const current = bounded ?? await FileSnapshot.acquire(requested, null);
            if (current === null || !FileSnapshot.matches(baseline, current.revision)) return EditCollision.result(pathname);
            let deleted = false;
            try {
                await rm(requested);
                deleted = true;
                this.invalidateStorageFs(root);
                await EntryCrud.deleteEntry({ authority: "", pathname }, core, "file");
                await GitMembership.removeCreationRecord(core.db, core.workspaceId, pathname);
                this.notifyFileChanged({
                    workspaceId: core.workspaceId,
                    paths: [pathname],
                    source: core.writer === "client" ? "client" : "model",
                    event: "delete",
                });
                if (core.logEntryId !== undefined && bounded?.bytes != null) {
                    await core.db.log_append_patch.run({ id: core.logEntryId, patch: createPatch(pathname, bounded.bytes.toString("utf8"), "", "current", "proposed") });
                }
                return { status: 200 };
            } catch (cause) {
                return Results.failure("scheme:file", "delete-failed", 500,
                    `${deleted ? "The file was deleted, but projection settlement failed" : "The file could not be deleted"}: ${ErrorDetail.preview(cause)}`,
                    { outcome: "delete_failed", ...(deleted ? { effects: [{ target: pathname, action: "delete" }] } : {}) },
                    { path: pathname, stage: deleted ? "entry-deletion" : "filesystem-delete", deleted });
            }
        });
    }

    // deleteEntry — the KILL / MOVE-source counterpart of writeEntry. Deleting a host file is
    // DESTRUCTIVE, so it PROPOSES for review (202), exactly as edit() does — never an ungated unlink.
    // {§membership} — only a MEMBER reaches the proposal; a non-member is invisible (404), so untracked
    // disk is never probed or touched. applyResolution unlinks + deregisters on accept.
    async deleteEntry(pathname: string, ctx: CoreSchemeCallContext): Promise<DeleteEntryResult> {
        const core = this.coreContext(ctx);
        const root = await FileAddress.projectRoot(core);
        if (root === null) {
            return Results.failure(
                "scheme:file",
                "project-root-required",
                400,
                "File deletion requires a workspace project root.",
                {},
                { retryable: false },
            );
        }
        const rel = Namespace.canonicalize(pathname, root);
        if (rel === null) return Results.failure("scheme:file", "entry-not-found", 404, missDetail("file", pathname), {}, missExtensions("file", entryAddress("file", "", pathname, root)));
        const member = await core.db.crud_get_member_sig.get<{ id: number; synced_sig: string | null; mimetype: string | null }>({ workspace_id: core.workspaceId, scheme: "file", authority: "", pathname: rel });
        let rootMode: "unrestricted" | "confined" | "none" = "none";
        try {
            rootMode = ProjectRootPolicy.parse().mode;
        } catch {
            rootMode = "none";
        }
        const canProbeDirectory = rootMode === "unrestricted"
            || (rootMode === "confined" && !File.#beyondRoot(rel) && await ProjectRootPolicy.isWithinDirectory(root, join(root, rel)));
        if (member === undefined && canProbeDirectory && (await File.#occupant(root, rel))?.isDirectory() === true) {
            const { code, detail, extensions } = File.#directoryFacts(rel, "kill", root);
            return Results.failure("scheme:file", code, 404, detail, {}, extensions);
        }
        if (member === undefined) {
            const address = entryAddress("file", "", rel, root);
            return Results.failure("scheme:file", "entry-not-found", 404, missDetail("file", File.#beyondRoot(rel) ? address : rel), {}, missExtensions("file", address));
        }
        const selectedRevision = SchemeCtxImpl.fileRevisionOf(ctx);
        if (selectedRevision !== undefined && selectedRevision !== member.synced_sig) return EditCollision.result(rel);
        const baseline = FileSnapshot.decode(member.synced_sig);
        if (baseline === null) return EditCollision.result(rel);
        // {§file-snapshot-revision}: an oversized marker has no body; deletion still captures exact bytes.
        const acquired = baseline.hash === null ? await FileSnapshot.acquire(join(root, rel), null) : null;
        if (baseline.hash === null && (acquired === null || !FileSnapshot.matches(baseline, acquired.revision))) {
            return EditCollision.result(rel);
        }
        return { status: 202, attrs: { deletePath: rel, baseSig: acquired === null ? member.synced_sig : JSON.stringify(acquired.revision), mimetype: member.mimetype } };
    }

    async deleteChannel(
        pathname: string,
        channel: string,
        ctx: CoreSchemeCallContext,
    ): Promise<DeleteEntryResult> {
        if (channel !== File.manifest.defaultChannel) {
            return Results.failure(
                "scheme:file",
                "channel-not-found",
                404,
                `No channel named #${channel} exists at ${pathname}.`,
                {},
                {
                    target: pathname,
                    channel,
                },
            );
        }
        return this.deleteEntry(pathname, ctx);
    }
}
