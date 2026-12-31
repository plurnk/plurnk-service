// {§http-host} {§storage-quota} — authenticated read-only HTTP GET /storage probe exposing
// `ServiceStorageStatus` without opening an ACP session, mutating/reclaiming state, or resetting `idleSince`.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
    Problems,
    Validator,
    admitBearerRequest,
    admitBrowserOrigin,
    buildCorsHeaders,
    type ProblemDetails,
} from "@plurnk/plurnk-contracts";
import { writeHttpProblem, type ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { DaemonModule } from "@plurnk/plurnk-modules";
import NotificationsEndpoint from "./NotificationsEndpoint.ts";

const storageProblem = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("daemon:storage", slug, status, detail, {
        code: `daemon/storage/${slug}`,
        ...fields,
    });

const ALLOWED_QUERY_KEYS = new Set(["refresh", "workspace", "workspaceId"]);

export default class StorageEndpoint implements DaemonModule {
    readonly mounts: readonly string[] = Object.freeze(["/storage"]);
    #seam!: ApplicationPort;
    #stopping = false;

    start(seam: ApplicationPort): void {
        this.#seam = seam;
        this.#stopping = false;
        seam.registerHttpRoute("/storage", (req, res) => this.#route(req, res));
    }

    stop(): void {
        this.#stopping = true;
    }

    close(): void {
        this.#stopping = true;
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
                storageProblem("service-stopping", 503, "The PLURNK service is shutting down.", {
                    stage: "shutdown",
                    retryable: true,
                }),
            );
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? "/storage", "http://listener");
        } catch {
            writeHttpProblem(
                res,
                storageProblem("request-target-invalid", 400, "The HTTP request target is invalid.", {
                    path: req.url ?? null,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        if (url.pathname !== "/storage") {
            writeHttpProblem(
                res,
                storageProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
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
                storageProblem(
                    "method-not-allowed",
                    405,
                    "The /storage endpoint supports only GET and HEAD.",
                    {
                        method,
                        stage: "routing",
                        retryable: false,
                    },
                ),
                { allow: "GET, HEAD" },
            );
            return;
        }
        const browserOrigin = admitBrowserOrigin(req, {
            allowOrigin,
            listener: this.#seam.httpAddress(),
            domain: "daemon:storage",
            codePrefix: "daemon/storage",
        });
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const admitted = await admitBearerRequest(this.#seam.credentials, req, {
            allowQueryToken: false,
            domain: "daemon:storage",
            codePrefix: "daemon/storage",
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
                    storageProblem("query-invalid", 400, `Unsupported query parameter '${key}' on /storage.`, {
                        parameter: key,
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
        }
        const refreshValues = url.searchParams.getAll("refresh");
        const workspaceValues = url.searchParams.getAll("workspace");
        const workspaceIdValues = url.searchParams.getAll("workspaceId");
        if (
            refreshValues.length > 1
            || workspaceValues.length > 1
            || workspaceIdValues.length > 1
            || (workspaceValues.length > 0 && workspaceIdValues.length > 0)
        ) {
            writeHttpProblem(
                res,
                storageProblem("query-invalid", 400, "Conflicting or repeated query parameters on /storage.", {
                    stage: "query",
                    retryable: false,
                }),
            );
            return;
        }
        let refresh = false;
        if (refreshValues.length === 1) {
            const rawRefresh = refreshValues[0];
            if (rawRefresh === "1" || rawRefresh === "true") {
                refresh = true;
            } else if (rawRefresh === "0" || rawRefresh === "false") {
                refresh = false;
            } else {
                writeHttpProblem(
                    res,
                    storageProblem("query-invalid", 400, "Query parameter 'refresh' must be '0', '1', 'true', or 'false'.", {
                        parameter: "refresh",
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
        }

        let workspaceId: number | undefined;
        if (workspaceIdValues.length === 1) {
            const rawId = workspaceIdValues[0] ?? "";
            if (!/^[1-9]\d*$/u.test(rawId)) {
                writeHttpProblem(
                    res,
                    storageProblem("query-invalid", 400, "Query parameter 'workspaceId' must be a positive integer.", {
                        parameter: "workspaceId",
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            workspaceId = Number(rawId);
            const allWorkspaces = await this.#seam.listWorkspaces({ archived: undefined });
            if (!allWorkspaces.some((ws) => ws.id === workspaceId)) {
                writeHttpProblem(
                    res,
                    storageProblem("workspace-not-found", 404, `Workspace ${workspaceId} does not exist.`, {
                        workspaceId,
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
        } else if (workspaceValues.length === 1) {
            const rawName = (workspaceValues[0] ?? "").trim();
            if (rawName.length === 0) {
                writeHttpProblem(
                    res,
                    storageProblem("query-invalid", 400, "Query parameter 'workspace' must not be empty.", {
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
                    storageProblem("workspace-not-found", 404, `Workspace '${rawName}' does not exist.`, {
                        workspace: rawName,
                        stage: "query",
                        retryable: false,
                    }),
                );
                return;
            }
            workspaceId = matched.id;
        }

        if (this.#seam.storageStatus === undefined) {
            writeHttpProblem(
                res,
                storageProblem("storage-unavailable", 501, "This daemon does not expose storage status.", {
                    stage: "storage",
                    retryable: false,
                }),
            );
            return;
        }

        const snapshot = Validator.assertServiceStorageStatus(
            await this.#seam.storageStatus({
                ...(workspaceId === undefined ? {} : { workspaceId }),
                refresh,
                readOnly: true,
            }),
        );
        const body = JSON.stringify(snapshot);
        res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "content-length": String(Buffer.byteLength(body)),
        });
        res.end(method === "HEAD" ? undefined : body);
    }
}
