// {§http-host} {§share} — authenticated read-only HTTP GET /share endpoint streaming consistent
// WAL-safe SQLite snapshots (`format=sqlite`), `.tar.gz` forensic digests (`format=digest-tar`),
// or Harbor ATIF-v1.7 trajectories (`format=atif`), keeping `idleSince` intact when idle while
// blocking premature hibernation during active exports.

import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import {
    Problems,
    admitBearerRequest,
    admitBrowserOrigin,
    buildCorsHeaders,
    type ProblemDetails,
} from "@plurnk/plurnk-contracts";
import {
    InFlightTracker,
    writeHttpProblem,
    type ApplicationPort,
    type ShareExportFormat,
} from "@plurnk/plurnk-contracts/port";
import type { DaemonModule, ModuleQuiescence } from "@plurnk/plurnk-modules";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";

const shareProblem = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("daemon:share", slug, status, detail, {
        code: `daemon/share/${slug}`,
        ...fields,
    });

const ALLOWED_QUERY_KEYS = new Set(["format", "workspace", "workspaceId", "session", "access_token", "assume_scope"]);

export default class ShareEndpoint implements DaemonModule {
    readonly mounts: readonly string[] = Object.freeze(["/share"]);
    #seam!: ApplicationPort;
    #stopping = false;
    #exportBusy = false;
    #activeExports = 0;
    readonly #inFlight = new InFlightTracker();

    start(seam: ApplicationPort): void {
        this.#seam = seam;
        this.#stopping = false;
        seam.registerHttpRoute("/share", (req, res) => this.#inFlight.track(this.#route(req, res)));
    }

    stop(): void {
        this.#stopping = true;
    }

    async close(): Promise<void> {
        this.#stopping = true;
        await this.#inFlight.drain();
    }

    quiescence(): ModuleQuiescence {
        return {
            blockers: this.#activeExports > 0 ? ["http:share"] : [],
        };
    }

    async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let allowOrigin = "";
        try {
            allowOrigin = NotificationsEndpoint.allowOrigin().trim();
        } catch {
            allowOrigin = "";
        }
        const corsHeaders = buildCorsHeaders(allowOrigin, {
            methods: "GET, HEAD, OPTIONS",
            allowHeaders: "Authorization, Plurnk-Assume-Scope",
        });
        for (const [key, value] of Object.entries(corsHeaders)) {
            res.setHeader(key, value);
        }
        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        if (this.#stopping) {
            writeHttpProblem(
                res,
                shareProblem("service-stopping", 503, "The PLURNK service is shutting down.", {
                    stage: "shutdown",
                    retryable: true,
                }),
            );
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? "/share", "http://listener");
        } catch {
            writeHttpProblem(
                res,
                shareProblem("request-target-invalid", 400, "The HTTP request target is invalid.", {
                    path: req.url ?? null,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        if (url.pathname !== "/share") {
            writeHttpProblem(
                res,
                shareProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                    method: req.method ?? null,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD") {
            writeHttpProblem(
                res,
                shareProblem("method-not-allowed", 405, "The /share endpoint supports only GET and HEAD.", {
                    method,
                    stage: "routing",
                    retryable: false,
                }),
                { allow: "GET, HEAD" },
            );
            return;
        }

        const browserOrigin = admitBrowserOrigin(req, {
            allowOrigin,
            listener: this.#seam.httpAddress(),
            domain: "daemon:share",
            codePrefix: "daemon/share",
        });
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const admitted = await admitBearerRequest(this.#seam.credentials, req, {
            allowQueryToken: true,
            domain: "daemon:share",
            codePrefix: "daemon/share",
            requiredScopes: ["acp"],
        });
        if (!admitted.ok) {
            writeHttpProblem(
                res,
                admitted.problem,
                admitted.challenge.length > 0 ? { "www-authenticate": admitted.challenge } : {},
            );
            return;
        }

        for (const key of url.searchParams.keys()) {
            if (!ALLOWED_QUERY_KEYS.has(key)) {
                writeHttpProblem(
                    res,
                    shareProblem("query-invalid", 400, `Unsupported query parameter '${key}' on /share.`, {
                        parameter: key,
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
        }

        const formatValues = url.searchParams.getAll("format");
        const workspaceValues = url.searchParams.getAll("workspace");
        const workspaceIdValues = url.searchParams.getAll("workspaceId");
        const sessionValues = url.searchParams.getAll("session");
        if (
            formatValues.length > 1
            || workspaceValues.length > 1
            || workspaceIdValues.length > 1
            || sessionValues.length > 1
            || (workspaceValues.length > 0 && workspaceIdValues.length > 0)
        ) {
            writeHttpProblem(
                res,
                shareProblem("query-invalid", 400, "Conflicting or repeated query parameters on /share.", {
                    stage: "query",
                    retryable: false,
                }),
            );
            return;
        }

        let sessionName: string | undefined;
        if (sessionValues.length === 1) {
            const rawSession = (sessionValues[0] ?? "").trim();
            if (rawSession.length === 0) {
                writeHttpProblem(
                    res,
                    shareProblem("query-invalid", 400, "Query parameter 'session' must not be empty.", {
                        parameter: "session",
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            sessionName = rawSession;
        }

        let workspaceId: number | undefined;
        let workspaceName: string | undefined;
        if (workspaceIdValues.length === 1) {
            const rawId = workspaceIdValues[0] ?? "";
            if (!/^[1-9]\d*$/u.test(rawId)) {
                writeHttpProblem(
                    res,
                    shareProblem("query-invalid", 400, "Query parameter 'workspaceId' must be a positive integer.", {
                        parameter: "workspaceId",
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            const parsedId = Number(rawId);
            const allWorkspaces = await this.#seam.listWorkspaces({ archived: undefined });
            const matched = allWorkspaces.find((ws) => ws.id === parsedId);
            if (matched === undefined) {
                writeHttpProblem(
                    res,
                    shareProblem("workspace-not-found", 404, `Workspace ${parsedId} does not exist.`, {
                        workspaceId: parsedId,
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            workspaceId = matched.id;
            workspaceName = matched.name;
        } else if (workspaceValues.length === 1) {
            const rawName = (workspaceValues[0] ?? "").trim();
            if (rawName.length === 0) {
                writeHttpProblem(
                    res,
                    shareProblem("query-invalid", 400, "Query parameter 'workspace' must not be empty.", {
                        parameter: "workspace",
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            const allWorkspaces = await this.#seam.listWorkspaces({ archived: undefined });
            const matched = allWorkspaces.find((ws) => ws.name === rawName);
            if (matched === undefined) {
                writeHttpProblem(
                    res,
                    shareProblem("workspace-not-found", 404, `Workspace '${rawName}' does not exist.`, {
                        workspace: rawName,
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            workspaceId = matched.id;
            workspaceName = matched.name;
        }

        let format: ShareExportFormat;
        if (formatValues.length === 0) {
            format = sessionName !== undefined ? "atif" : workspaceId === undefined ? "sqlite" : "digest-tar";
        } else {
            const rawFormat = (formatValues[0] ?? "").trim();
            if (rawFormat !== "sqlite" && rawFormat !== "digest-tar" && rawFormat !== "atif") {
                writeHttpProblem(
                    res,
                    shareProblem(
                        "query-invalid",
                        400,
                        "Query parameter 'format' must be 'sqlite', 'digest-tar', or 'atif'.",
                        {
                            parameter: "format",
                            stage: "query",
                            retryable: false,
                        },
                    ),
                );
                return;
            }
            format = rawFormat;
        }

        if (format === "sqlite" && (workspaceId !== undefined || sessionName !== undefined)) {
            writeHttpProblem(
                res,
                shareProblem(
                    "query-invalid",
                    400,
                    "Query parameter 'format=sqlite' exports the whole database and cannot be combined with 'workspace', 'workspaceId', or 'session'; use 'format=digest-tar' or 'format=atif' for scoped exports.",
                    {
                        parameter: "format",
                        stage: "query",
                        retryable: false,
                    },
                ),
            );
            return;
        }

        if (format === "digest-tar" && sessionName !== undefined) {
            writeHttpProblem(
                res,
                shareProblem(
                    "query-invalid",
                    400,
                    "Query parameter 'session' is only supported with 'format=atif'.",
                    {
                        parameter: "session",
                        stage: "query",
                        retryable: false,
                    },
                ),
            );
            return;
        }

        if (format === "atif" && workspaceId !== undefined && sessionName !== undefined && typeof this.#seam.readSession === "function") {
            const matchedSession = await this.#seam.readSession({
                workspaceId,
                identity: { name: sessionName },
            });
            if (matchedSession === null || matchedSession.origin !== "model") {
                writeHttpProblem(
                    res,
                    shareProblem(
                        "session-not-found",
                        404,
                        `Session '${sessionName}' does not exist in workspace '${workspaceName ?? String(workspaceId)}'.`,
                        {
                            ...(workspaceName === undefined ? { workspaceId } : { workspace: workspaceName }),
                            session: sessionName,
                            stage: "query",
                            retryable: false,
                        },
                    ),
                );
                return;
            }
        }

        if (typeof this.#seam.openShareExport !== "function") {
            writeHttpProblem(
                res,
                shareProblem("share-unavailable", 501, "This daemon does not expose share exports.", {
                    stage: "share",
                    retryable: false,
                }),
            );
            return;
        }

        if (this.#exportBusy) {
            writeHttpProblem(
                res,
                shareProblem("share-busy", 503, "Another share export is already in progress.", {
                    stage: "share",
                    retryable: true,
                }),
                { "retry-after": "5" },
            );
            return;
        }

        this.#exportBusy = true;
        this.#activeExports += 1;
        const abortController = new AbortController();
        const onClientClose = (): void => {
            if (!res.writableFinished) {
                abortController.abort();
            }
        };
        res.once("close", onClientClose);

        let generationLeaseHeld = true;
        const releaseGenerationLease = (): void => {
            if (!generationLeaseHeld) return;
            generationLeaseHeld = false;
            this.#exportBusy = false;
        };

        let exportDownload: Awaited<ReturnType<NonNullable<ApplicationPort["openShareExport"]>>> | undefined;
        try {
            exportDownload = await this.#seam.openShareExport({
                format,
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(workspaceName === undefined ? {} : { workspaceName }),
                ...(sessionName === undefined ? {} : { session: sessionName }),
                signal: abortController.signal,
            });
            // {§http-host} Release the single-flight generation lease once the worker has
            // finished producing the isolated scratch artifact, before writing headers/bytes.
            // Keeping it held across streaming lets a client reading Content-Length bytes fire
            // a sequential follow-up GET /share before the file stream's trailing EOF close and
            // hit a spurious 503 share-busy (#1794).
            releaseGenerationLease();
            if (abortController.signal.aborted || res.destroyed) {
                return;
            }
            const headers = {
                "content-type": exportDownload.contentType,
                "content-length": String(exportDownload.sizeBytes),
                "content-disposition": `attachment; filename="${exportDownload.filename.replace(/["\\]/gu, "_")}"`,
                "cache-control": "no-store",
                "referrer-policy": "no-referrer",
                "x-content-type-options": "nosniff",
                "x-plurnk-share-data": "unredacted",
            };
            if (method === "HEAD") {
                const toClose = exportDownload;
                exportDownload = undefined;
                await toClose.close().catch(() => undefined);
                res.writeHead(200, headers);
                res.end();
                return;
            }
            res.writeHead(200, headers);
            const stream = exportDownload.openStream();
            const abortStream = (): void => {
                stream.destroy();
            };
            abortController.signal.addEventListener("abort", abortStream, { once: true });
            try {
                await pipeline(stream, res);
            } finally {
                abortController.signal.removeEventListener("abort", abortStream);
            }
        } catch (cause) {
            releaseGenerationLease();
            if (!res.headersSent && !res.destroyed && !abortController.signal.aborted) {
                const problem = Problems.fromError(cause)
                    ?? shareProblem("export-failed", 500, cause instanceof Error ? cause.message : String(cause), {
                        stage: "share",
                        retryable: false,
                    });
                writeHttpProblem(res, problem);
            }
        } finally {
            res.removeListener("close", onClientClose);
            releaseGenerationLease();
            try {
                await exportDownload?.close().catch(() => undefined);
            } finally {
                this.#activeExports -= 1;
            }
        }
    }
}
