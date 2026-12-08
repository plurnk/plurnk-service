// {§storage-quota} {§workspace-horizon} Read-only in-memory storage inspection scheme (`storage:///`,
// `storage:///workspace`, `storage:///sessions`) serving workspace-scoped principals without DB writes.

import {
    type FindStatement,
    type ParsedPath,
    type ServiceStorageStatus,
    type UrlPath,
} from "@plurnk/plurnk-contracts";
import { TextCoordinates } from "@plurnk/plurnk-mimetypes/runtime";
import type { SchemeManifest } from "@plurnk/plurnk-schemes";
import Matcher, { type CandidateMatch } from "../content/matcher.ts";
import {
    CoreSchemeAdapterBase,
    type CoreRepresentationProvider,
    type CoreRepresentationResolution,
    type CoreSchemeCallContext,
} from "../core/CoreSchemeServices.ts";
import { contentWeight } from "../core/content-weight.ts";
import HostPaths from "../core/HostPaths.ts";
import Results from "../core/results.ts";
import StorageAccounting from "../server/StorageAccounting.ts";
import { emptyFindFields, projectFindResult, type FindProjectionResource, type FindResult } from "./_entry-find.ts";
import { pathScope, pathScopeMatches } from "./_path-scope.ts";

const STORAGE_PATHS = ["/", "/workspace", "/sessions"] as const;
type StoragePath = (typeof STORAGE_PATHS)[number];

const normalizeStoragePath = (pathname: string): StoragePath | null => {
    const trimmed = pathname.replace(/\/+$/u, "");
    if (trimmed === "" || trimmed === "/status") return "/";
    if (trimmed === "/workspace") return "/workspace";
    if (trimmed === "/sessions") return "/sessions";
    return null;
};

const renderStorageUri = (pathname: StoragePath): string =>
    pathname === "/" ? "storage:///" : `storage://${pathname}`;

export default class StorageScheme extends CoreSchemeAdapterBase implements CoreRepresentationProvider {
    static manifest: SchemeManifest = {
        name: "storage",
        glyph: "💾",
        authority: "namespace",
        channels: { body: "application/json" },
        defaultChannel: "body",
        category: "logging",
        writableBy: [],
        volatile: true,
        modelVisible: true,
        folderScopes: false,
        textEditScopes: false,
        documentation: [
            "# storage",
            "## Summary",
            "Read-only daemon and workspace storage accounting (`storage:///`, `storage:///workspace`, `storage:///sessions`).",
            "`read` on `storage:///` inspects daemon storage posture and the active workspace's quota state; `storage:///workspace` inspects the active workspace's top files, directories, Extended Storage entries (`workspace:///`, `session://`), and sessions; `storage:///sessions` lists the active workspace's sessions ranked by exclusive bytes.",
        ].join("\n\n"),
    };

    readonly manifest: SchemeManifest = StorageScheme.manifest;

    #failure(status: number, code: string, detail: string, extensions: Readonly<Record<string, unknown>> = {}) {
        return Results.failure("scheme:storage", code, status, detail, { content: null, mimetype: null, channel: null }, extensions);
    }

    #validTarget(target: ParsedPath | null): target is UrlPath {
        return target !== null
            && target.kind === "url"
            && target.scheme === "storage"
            && (target.hostname === null || target.hostname === "")
            && target.username === null
            && target.password === null
            && target.port === null
            && target.query === null;
    }

    async #loadStatus(ctx: CoreSchemeCallContext): Promise<ServiceStorageStatus> {
        const core = this.coreContext(ctx);
        const callerSessionId = core.writer === "model" ? core.sessionId : undefined;
        const bound = this.storageStatusReader();
        if (bound !== undefined) {
            // {§storage-quota}: storage:/// is a pure read-only zero-DB-write inspection surface.
            return bound({
                workspaceId: core.workspaceId,
                ...(callerSessionId === undefined ? {} : { callerSessionId }),
                refresh: true,
                autoReclaimOnPressure: false,
                readOnly: true,
            });
        }
        const fallback = new StorageAccounting({
            db: core.db,
            hostPaths: core.hostPaths ?? new HostPaths(),
            retention: () => null,
        });
        return fallback.status({
            workspaceId: core.workspaceId,
            ...(callerSessionId === undefined ? {} : { callerSessionId }),
            refresh: true,
            autoReclaimOnPressure: false,
            readOnly: true,
        });
    }

    static #sanitizeForWorkspace(status: ServiceStorageStatus, workspaceId: number): ServiceStorageStatus {
        return {
            ...status,
            // {§workspace-horizon}: retain aggregate daemon posture while confining workspaces and largest to the active workspace.
            workspaces: status.workspaces.filter((w) => w.id === workspaceId),
            largest: status.largest.filter((item) => item.workspaceId === workspaceId && item.kind !== "workspace"),
        };
    }

    static #payloadFor(path: StoragePath, status: ServiceStorageStatus, workspaceId: number): string {
        const safe = StorageScheme.#sanitizeForWorkspace(status, workspaceId);
        if (path === "/") {
            return `${JSON.stringify(safe, null, 2)}\n`;
        }
        if (path === "/workspace") {
            const detail = safe.workspace ?? null;
            return `${JSON.stringify(detail, null, 2)}\n`;
        }
        const sessions = safe.workspace?.sessions ?? [];
        return `${JSON.stringify({ workspaceId, sessions }, null, 2)}\n`;
    }

    async resolveCoreRepresentation(
        target: ParsedPath | null,
        context: CoreSchemeCallContext,
    ): Promise<CoreRepresentationResolution> {
        if (!this.#validTarget(target)) {
            return {
                result: this.#failure(
                    400,
                    "coordinate-malformed",
                    "Expected storage:///, storage:///workspace, or storage:///sessions without an authority, port, or query.",
                    {
                        recovery: 'mcp({ server: "plurnk", tool: "read", aside: "...", arguments: { path: "storage:///" } })',
                        retryable: false,
                    },
                ),
            };
        }
        const normalized = normalizeStoragePath(target.pathname);
        if (normalized === null) {
            return {
                result: this.#failure(
                    404,
                    "entry-not-found",
                    `No storage resource exists at ${target.raw}.`,
                    {
                        target: target.raw,
                        retryable: false,
                    },
                ),
            };
        }
        const core = this.coreContext(context);
        const status = await this.#loadStatus(context);
        const content = StorageScheme.#payloadFor(normalized, status, core.workspaceId);
        return {
            identity: renderStorageUri(normalized),
            representation: {
                channels: {
                    body: {
                        content,
                        mimetype: "application/json",
                        state: "static",
                    },
                },
            },
        };
    }

    async find(statement: FindStatement, context: CoreSchemeCallContext): Promise<FindResult> {
        const core = this.coreContext(context);
        const failed = (status: number, code: string, detail: string): FindResult => ({
            ...this.#failure(status, code, detail),
            ...emptyFindFields(),
        });
        if (!this.#validTarget(statement.target)) {
            return failed(400, "coordinate-malformed", "Use storage:///*, storage:///, storage:///workspace, or storage:///sessions.");
        }
        const rawPath = statement.target.pathname === "" ? "/*" : statement.target.pathname;
        const scope = pathScope(rawPath, true);
        const status = await this.#loadStatus(context);
        const candidates = STORAGE_PATHS
            .filter((p) => {
                if (scope.kind === "exact") return normalizeStoragePath(scope.pathname) === p;
                if (rawPath === "/*" || rawPath === "/**" || rawPath === "/") return true;
                return pathScopeMatches(scope, p);
            })
            .map((p) => ({
                path: p,
                key: renderStorageUri(p),
                content: StorageScheme.#payloadFor(p, status, core.workspaceId),
            }));

        if (scope.kind === "exact" && candidates.length === 0) {
            return failed(404, "entry-not-found", `No storage resource exists at ${statement.target.raw}.`);
        }

        let matches: CandidateMatch[];
        if (statement.matcher !== null) {
            if (core.mimetypes === undefined) throw new Error("StorageScheme.find requires mimetypes.");
            const result = await Matcher.matchCandidates(
                statement.matcher,
                candidates.map(({ key, content }) => ({ key, content, mimetype: "application/json" })),
                core.mimetypes,
            );
            if (result.status !== 200) return { ...result, ...emptyFindFields() };
            matches = result.matches;
        } else {
            matches = candidates.map(({ key }) => ({ key, matches: [] }));
        }

        const weigh = core.weigh ?? contentWeight;
        const byKey = new Map(candidates.map((c) => [c.key, c]));
        const resources: FindProjectionResource[] = matches.map(({ key, matches: evidence }) => {
            const candidate = byKey.get(key)!;
            return {
                item: [{
                    path: key,
                    mimetype: "application/json",
                    weight: weigh(candidate.content),
                    lines: TextCoordinates.lineCount(candidate.content),
                }],
                match: { pathname: key, matches: evidence },
            };
        });
        return projectFindResult(statement, scope, resources, []);
    }
}
