// HTTP(S) handler. Operation-to-method semantics live in {§http-manifest};
// acquisition, materialization, publication, and query flow live in
// {§http-lifecycle} and {§http-status}. The implementation depends only on SchemeCtx capabilities.

import { Validator } from "@plurnk/plurnk-contracts";
import type {
    KillStatement,
    PassthroughResult,
    ProposalApplyRequest,
    ProposalApplyResult,
    ProposalResult,
    RepresentationPreparationRequest,
    RepresentationPreparationResult,
    ResolvedEditStatement,
    SchemeCtx,
    SchemeHandler,
    SchemeManifest,
    SendStatement,
    UrlPath,
    WebMaterializer,
} from "@plurnk/plurnk-schemes";
import { NetworkAddress } from "@plurnk/plurnk-schemes";
import { readFile } from "node:fs/promises";
import HttpGet from "./HttpGet.ts";
import HttpRequester from "./HttpRequester.ts";
import {
    BODY,
    HTTP_CHANNELS,
    LiveAcquisitions,
    OUTBOUND_METHODS,
    httpAddress,
    httpBad,
    httpPassthrough,
    httpSchemesEnabled,
    parseHttpRequestHeaders,
} from "./HttpShared.ts";
import WebFetcher from "./WebFetcher.ts";

const EDIT_METHODS: ReadonlySet<string> = new Set(["PUT", "PATCH"]);
const SEND_METHODS: ReadonlySet<string> = new Set(["POST", "PATCH"]);
const DELETE_METHODS: ReadonlySet<string> = new Set(["DELETE"]);

// The package-shipped model teaching is loaded verbatim and fails hard if absent.
// The relative path is identical from src/ during development and dist/ after build.
const documentation = await readFile(new URL("../docs/https.md", import.meta.url), "utf-8");

export default class Http implements SchemeHandler {
    static manifest: SchemeManifest = {
        // "https" is the registered face — plain http folds into it exactly as
        // ws folds into wss ({§http-manifest}); supported, never advertised as
        // a peer endpoint.
        name: "https",
        authority: "resource",
        // Channel mimetypes here are SEED DEFAULTS (pre-fetch placeholders).
        // body is retyped per-call to the real response Content-Type;
        // octet-stream is the honest "unknown until fetched". header is always the status
        // line + headers (text/plain).
        // {§channel-selection} — body is the response as served (a page's server source); readable
        // is curated Markdown or binary facts; header is transport evidence.
        channels: { ...HTTP_CHANNELS },
        defaultChannel: BODY,
        category: "data",
        writableBy: ["model", "client"],
        volatile: true,        // remote content can change between fetches
        modelVisible: true,
        glyph: "🌐",
        documentation,
        traits: ["web"],
    };

    static enabled(env: NodeJS.ProcessEnv = process.env): boolean {
        return httpSchemesEnabled(env);
    }

    readonly #webFetcher: WebFetcher;
    // {§scheme-operation-dispatch}: published for the entry sink; reached through the registry.
    readonly webMaterializer: WebMaterializer;
    // {§http-lifecycle} — one opportunistic origin-companion attempt per TTL
    // window; success and failure share the timer so a 404 does not re-probe
    // on every READ.
    readonly #get: HttpGet;
    readonly #requester: HttpRequester;
    readonly #live = new LiveAcquisitions();

    constructor() {
        this.#webFetcher = new WebFetcher();
        this.webMaterializer = this.#webFetcher;
        this.#get = new HttpGet({ live: this.#live, webFetcher: this.#webFetcher });
        this.#requester = new HttpRequester({ live: this.#live, manifest: Http.manifest });
    }

    async ready(): Promise<void> {
        WebFetcher.validateConfiguration();
    }

    // Representation preparation is scope-blind. Core applies the authored READ
    // coordinates only after this hook has either materialized a finite GET or
    // returned 102 for a retained SSE response.
    async prepareRepresentation(
        request: RepresentationPreparationRequest,
        ctx: SchemeCtx,
    ): Promise<RepresentationPreparationResult> {
        if (request.target.kind !== "url") {
            return httpBad(400, "http", "bad-target", "read requires an http(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        return this.#get.prepareGet(request.target, request.headers, request.pathname, ctx);
    }

    // edit -> PUT the body (full-resource replace). A range has no meaning against a
    // remote resource - reject rather than silently ignore the model's intent.
    async editBatch(statements: readonly ResolvedEditStatement[], _ctx: SchemeCtx): Promise<PassthroughResult | ProposalResult> {
        if (statements.length !== 1) {
            return httpBad(
                409,
                "http",
                "non-atomic-edit-batch",
                `${statements.length} edit statements cannot be committed atomically to one remote resource.`,
                {
                    statements: statements.length,
                    stage: "mutation",
                    retryable: false,
                },
            );
        }
        const statement = statements[0];
        if (statement.target === null || statement.target.kind !== "url") {
            return httpBad(400, "http", "bad-target", "edit requires an http(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        if (statement.lineMarker !== null) {
            return httpBad(
                400,
                "http",
                "line-edit-unsupported",
                "HTTP edit replaces or patches the remote resource without a line range.",
                {
                    stage: "mutation",
                    retryable: false,
                },
            );
        }
        const parsedHeaders = parseHttpRequestHeaders(statement.headers, {
            defaultMethod: "PUT",
            allowedMethods: EDIT_METHODS,
            operationLabel: "edit",
        });
        if (!parsedHeaders.ok) return parsedHeaders.result;
        return Http.#propose(parsedHeaders.method, statement.target, statement.body ?? "");
    }

    async edit(statement: ResolvedEditStatement, ctx: SchemeCtx): Promise<PassthroughResult | ProposalResult> {
        return this.editBatch([statement], ctx);
    }

    // {§revalidation} — kill follows the entry rule: a live acquisition of the address is
    // cancelled, otherwise the stored response is forgotten. The remote DELETE is its own
    // spelling, `mcp({ server: "plurnk", tool: "kill", arguments: { path: "https://…", remote: true, headers?: { ... } } })`.
    async kill(statement: KillStatement, ctx: SchemeCtx): Promise<PassthroughResult | ProposalResult> {
        if (statement.target === null || statement.target.kind !== "url") {
            return httpBad(400, "http", "bad-target", "kill requires an http(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        if (statement.remote === true) {
            const parsedHeaders = parseHttpRequestHeaders(statement.headers, {
                defaultMethod: "DELETE",
                allowedMethods: DELETE_METHODS,
                operationLabel: "remote kill",
            });
            if (!parsedHeaders.ok) return parsedHeaders.result;
            return Http.#propose(parsedHeaders.method, statement.target);
        }
        if (statement.headers !== null) {
            return httpBad(400, "http", "headers-unsupported", "Local HTTP kill does not accept request headers.", {
                retryable: false,
            });
        }
        const address = httpAddress(statement.target);
        if (!(address instanceof NetworkAddress)) return address;
        if (this.#live.cancel(LiveAcquisitions.key(ctx.workspaceId, address.url))) {
            // The owner settles itself as cancelled through its aborted signal.
            return { shape: "passthrough", status: 200 };
        }
        return httpPassthrough(await ctx.entries.delete(address.pathname));
    }

    // {§http-manifest} — a request that changes a remote resource declares the host
    // effect and proposes; `PLURNK_SERVICE_EFFECT_HOST` (`review`, `accept`, or `reject`) decides
    // its admission. The headers stay OUT of attrs: they ride the statement headers across
    // the pause, so an `Authorization` value never enters durable proposal evidence.
    static #propose(method: string, target: UrlPath, body?: string): ProposalResult {
        return {
            shape: "proposal",
            status: 202,
            body: `${method} ${target.raw}`,
            attrs: { effect: "host", method, target, ...(body === undefined ? {} : { body }) },
        };
    }

    async applyResolution(request: ProposalApplyRequest, ctx: SchemeCtx): Promise<ProposalApplyResult> {
        const attrs = request.attrs as { method?: unknown; target?: unknown; body?: unknown };
        const { method, target } = attrs;
        if (typeof target !== "object" || target === null) {
            throw new Error("An outbound HTTP proposal is missing its target.");
        }
        const url = Validator.assertParsedPath(target);
        if (url.kind !== "url") throw new Error("An outbound HTTP proposal's target is a URL.");
        // This scheme mints exactly four outbound methods; a settlement never widens that set.
        if (typeof method !== "string" || !OUTBOUND_METHODS.has(method)) {
            throw new Error(`An outbound HTTP proposal named a method this scheme never proposes: ${String(method)}.`);
        }
        // The resolver may replace an authored body before it is sent; a bodyless verb keeps none.
        const body = attrs.body === undefined ? undefined : request.body ?? (typeof attrs.body === "string" ? attrs.body : JSON.stringify(attrs.body));
        return this.#requester.request(url, request.headers, ctx, method, body);
    }

    // {§op-shapes} — send is messaging; lifecycle operations never reach a scheme.
    async send(statement: SendStatement, _ctx: SchemeCtx): Promise<PassthroughResult | ProposalResult> {
        if (statement.target === null || statement.target.kind !== "url") {
            return httpBad(400, "http", "bad-target", "send requires an http(s):// URL target.", {
                stage: "target-validation",
                retryable: false,
            });
        }
        if (statement.attachments !== null) {
            return httpBad(400, "http", "attachments-unsupported", "HTTP send does not accept attachments.", {
                retryable: false,
            });
        }
        const parsedHeaders = parseHttpRequestHeaders(statement.headers, {
            defaultMethod: "POST",
            allowedMethods: SEND_METHODS,
            operationLabel: "send",
        });
        if (!parsedHeaders.ok) return parsedHeaders.result;
        return Http.#propose(parsedHeaders.method, statement.target, statement.body?.raw ?? "");
    }
}
