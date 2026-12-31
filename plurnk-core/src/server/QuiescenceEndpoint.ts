// {§http-host} {§service-quiescence} — authenticated HTTP GET /quiescence probe exposing
// `ServiceQuiescence` (`{ idle, idleSince, blockers, nextWakeAt }`) without resetting `idleSince`.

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

const quiescenceProblem = (
    slug: string,
    status: number,
    detail: string,
    fields: Readonly<Record<string, unknown>> = {},
): ProblemDetails =>
    Problems.create("daemon:quiescence", slug, status, detail, {
        code: `daemon/quiescence/${slug}`,
        ...fields,
    });

export default class QuiescenceEndpoint implements DaemonModule {
    readonly mounts: readonly string[] = Object.freeze(["/quiescence"]);
    #seam!: ApplicationPort;
    #stopping = false;

    start(seam: ApplicationPort): void {
        this.#seam = seam;
        this.#stopping = false;
        seam.registerHttpRoute("/quiescence", (req, res) => this.#route(req, res));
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
                quiescenceProblem("service-stopping", 503, "The PLURNK service is shutting down.", {
                    stage: "shutdown",
                    retryable: true,
                }),
            );
            return;
        }
        let pathname: string;
        try {
            pathname = new URL(req.url ?? "/quiescence", "http://listener").pathname;
        } catch {
            writeHttpProblem(
                res,
                quiescenceProblem("request-target-invalid", 400, "The HTTP request target is invalid.", {
                    path: req.url ?? null,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        if (pathname !== "/quiescence") {
            writeHttpProblem(
                res,
                quiescenceProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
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
                quiescenceProblem(
                    "method-not-allowed",
                    405,
                    "The /quiescence endpoint supports only GET and HEAD.",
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
            domain: "daemon:quiescence",
            codePrefix: "daemon/quiescence",
        });
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const admitted = await admitBearerRequest(this.#seam.credentials, req, {
            allowQueryToken: false,
            domain: "daemon:quiescence",
            codePrefix: "daemon/quiescence",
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
        if (this.#seam.quiescence === undefined) {
            writeHttpProblem(
                res,
                quiescenceProblem("quiescence-unavailable", 501, "This daemon does not expose quiescence state.", {
                    stage: "quiescence",
                    retryable: false,
                }),
            );
            return;
        }
        const snapshot = Validator.assertServiceQuiescence(await this.#seam.quiescence());
        const body = JSON.stringify(snapshot);
        res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "content-length": String(Buffer.byteLength(body)),
        });
        res.end(method === "HEAD" ? undefined : body);
    }
}
