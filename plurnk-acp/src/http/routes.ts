// {§acp-http-authorization} {§acp-body-reference} {§workspace-files} {§acp-actor-directory} Core ACP HTTP route dispatcher.

import type { IncomingMessage, ServerResponse } from "node:http";
import {
    Problems,
    createInsufficientScopeRefusal,
    deriveWorkspaceSessionCapabilityScope,
    evaluatePrincipalCapabilities,
    extractW3cTraceContext,
    hasWorkspaceParticipantAccess,
    hasWorkspaceSessionAccess,
    isRecord,
    isSafeInteger,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    projectAdmissionSubject,
    satisfiesCapabilityScope,
    type AdmittedBearerIdentity,
    type ProblemDetails,
    type WorkspaceScopeTarget,
} from "@plurnk/plurnk-contracts";
import {
    attachSseKeepAlive,
    type ApplicationPort,
} from "@plurnk/plurnk-contracts/port";
import { handleScimUsersRoute } from "../scim.ts";
import { computeIsolatedActorId, resolveCallerIdentity, workspaceScopeTarget } from "../sessions.ts";
import {
    admitAcpBrowserOrigin,
    admitRequest,
    applyCorsHeaders,
    handleEntryRoute,
    handleMessagesRoute,
    handleWorkspaceFileDownloadRoute,
    handleWorkspaceFileUploadRoute,
    httpProblem,
    serviceStoppingProblem,
    writeHttpProblem,
} from "../transport.ts";
import {
    handleEntriesHttpRoute,
    resolveWorkspaceSpecifier,
    servePathlessAcpActorHttp,
} from "./entries-route.ts";
import {
    extractPathlessAcpActorTarget,
    parsePassiveQuery,
    type AcpHttpHost,
} from "./host.ts";
async function resolveHttpWorkspaceTarget(host: AcpHttpHost, workspaceId: number): Promise<WorkspaceScopeTarget> {
        try {
            const attached = await host.seam.attachWorkspace({ workspaceId });
            return workspaceScopeTarget(attached.workspaceId, attached.workspaceName);
        } catch {
            const allWs = await host.seam.listWorkspaces().catch(() => []);
            const found = allWs.find((w) => w.id === workspaceId);
            return workspaceScopeTarget(workspaceId, found?.name);
        }
    }

async function authorizeHttpSessionRead(
    host: AcpHttpHost,
        req: IncomingMessage,
        res: ServerResponse,
        targetWorkspaceId: number,
        targetSessionId: number,
        admission: AdmittedBearerIdentity,
        evaluated: ReturnType<typeof evaluatePrincipalCapabilities>,
        fullAuthority: boolean,
    ): Promise<
        | {
              readonly ok: true;
              readonly wsTarget: WorkspaceScopeTarget;
              readonly targetSession: Awaited<ReturnType<ApplicationPort["readSession"]>>;
              readonly isolatedActorId?: string;
          }
        | { readonly ok: false }
    > {
        const wsTarget = await resolveHttpWorkspaceTarget(host, targetWorkspaceId);
        const targetSession = await host.seam
            .readSession({
                workspaceId: targetWorkspaceId,
                identity: { id: targetSessionId },
            })
            .catch(() => null);

        if (!fullAuthority) {
            if (!evaluated.ok || !hasWorkspaceParticipantAccess(evaluated.capabilities, wsTarget)) {
                const refusal = createInsufficientScopeRefusal({
                    domain: "acp:http",
                    resourceOrigin: host.authResourceOrigin(req),
                    requiredScopes: [
                        `acp:${targetWorkspaceId}`,
                        `session:${targetWorkspaceId}`,
                        `actor:${targetWorkspaceId}`,
                    ],
                });
                if (refusal.challenge.length > 0) {
                    res.setHeader("www-authenticate", refusal.challenge);
                }
                writeHttpProblem(res, refusal.problem);
                return { ok: false };
            }
            const actorOnly = isWorkspaceActorOnlyPrincipal(evaluated.capabilities, wsTarget);
            if (!actorOnly) {
                const derived = deriveWorkspaceSessionCapabilityScope(evaluated.capabilities, wsTarget);
                if (
                    !derived.allowed ||
                    (targetSession !== null &&
                        !isSessionCapabilitySubset(targetSession.capabilityScope ?? null, derived.scope))
                ) {
                    const refusal = createInsufficientScopeRefusal({
                        domain: "acp:http",
                        resourceOrigin: host.authResourceOrigin(req),
                        requiredScopes: [`acp:${targetWorkspaceId}`],
                    });
                    if (refusal.challenge.length > 0) {
                        res.setHeader("www-authenticate", refusal.challenge);
                    }
                    writeHttpProblem(res, refusal.problem);
                    return { ok: false };
                }
            }
        }

        try {
            const caller = resolveCallerIdentity(host.seam, {
                subject: admission.subject,
                handle: admission.handle,
                name: admission.name,
                picture: admission.picture,
                locale: admission.locale,
                zoneinfo: admission.zoneinfo,
                canDelegateActor: admission.canDelegateActor,
                scopes: admission.scopes,
            });
            const isWsFullAuth =
                fullAuthority ||
                (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, wsTarget));
            await host.actors.assertActorRosterAdmitted({
                workspaceId: targetWorkspaceId,
                actorId: caller.principalId,
                isFullWorkspaceAuthority: isWsFullAuth,
                isDelegatedExteriorActor: caller.isDelegatedExteriorActor,
            });
            const isolatedActorId = evaluated.ok
                ? computeIsolatedActorId(
                      evaluated.capabilities,
                      wsTarget,
                      targetSession?.visibility,
                      caller.principalId,
                  )
                : undefined;
            return {
                ok: true,
                wsTarget,
                targetSession,
                ...(isolatedActorId !== undefined ? { isolatedActorId } : {}),
            };
        } catch (err) {
            const problem =
                Problems.fromError(err) ??
                (isRecord(err) && isRecord(err.data) && isRecord(err.data.problem)
                    ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded ProblemDetails from RequestError.data
                      (err.data.problem as unknown as ProblemDetails)
                    : httpProblem("actor-not-authorized", 403, err instanceof Error ? err.message : "Forbidden."));
            writeHttpProblem(res, problem);
            return { ok: false };
        }
    }

export async function handleAcpHttpRoute(host: AcpHttpHost, req: IncomingMessage, res: ServerResponse): Promise<void> {
        applyCorsHeaders(res, host.opts.allowOrigin);
        if (req.method === "OPTIONS") {
            res.writeHead(204);
            res.end();
            return;
        }
        res.setHeader("cache-control", "no-store");
        if (host.isStopped()) {
            writeHttpProblem(res, serviceStoppingProblem());
            return;
        }
        let url: URL;
        try {
            url = new URL(req.url ?? "/acp", "http://listener");
        } catch {
            writeHttpProblem(
                res,
                httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                    method: req.method ?? null,
                    path: req.url ?? null,
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        const browserOrigin = admitAcpBrowserOrigin(req, host.opts.allowOrigin, host.seam.httpAddress());
        if (!browserOrigin.ok) {
            writeHttpProblem(res, browserOrigin.problem);
            return;
        }
        const entryMatch = /^\/acp\/([1-9]\d*)\/([1-9]\d*)\/entry$/.exec(url.pathname);
        const isEntryRead = entryMatch !== null && (req.method === "GET" || req.method === "HEAD");
        const entriesMatch = /^\/acp\/([^/]+)\/entries$/u.exec(url.pathname);
        const isEntriesRead = entriesMatch !== null && (req.method === "GET" || req.method === "HEAD");
        if (
            entriesMatch !== null &&
            req.method !== "GET" &&
            req.method !== "HEAD" &&
            req.method !== "PUT" &&
            req.method !== "DELETE"
        ) {
            writeHttpProblem(
                res,
                httpProblem(
                    "method-not-allowed",
                    405,
                    "The /acp/<workspace>/entries endpoint supports GET, HEAD, PUT, DELETE, and OPTIONS.",
                    { method: req.method ?? null, stage: "routing", retryable: false },
                ),
                { allow: "GET, HEAD, PUT, DELETE, OPTIONS" },
            );
            return;
        }
        const scimMatch = /^\/acp\/([^/]+)\/scim\/v2\/Users(?:\/([^/]+))?$/u.exec(url.pathname);
        const isScimRead = scimMatch !== null && (req.method === "GET" || req.method === "HEAD");
        const filesMatch = /^\/acp\/([1-9]\d*)\/files$/.exec(url.pathname);
        const isFileDownload = filesMatch !== null && (req.method === "GET" || req.method === "HEAD");
        const isFileUpload = filesMatch !== null && req.method === "PUT";
        const admission = await admitRequest(host.seam.credentials, req, {
            allowQueryAssumeScope: isEntryRead || isFileDownload || isEntriesRead || isScimRead,
        });
        if (!admission.ok) {
            if (admission.challenge.length > 0) {
                res.setHeader("www-authenticate", admission.challenge);
            }
            writeHttpProblem(res, admission.problem);
            return;
        }

        const evaluated = evaluatePrincipalCapabilities(admission.scopes, {
            scopesSupported: host.seam.credentials.face()?.scopesSupported,
        });
        const fullAuthority = evaluated.ok && (evaluated.capabilities.acp || evaluated.capabilities.fullAuthority);

        if (scimMatch !== null) {
            const resolvedWs = await resolveWorkspaceSpecifier(host, 
                req,
                res,
                scimMatch[1] ?? "",
                admission,
                evaluated,
                fullAuthority,
            );
            if (!resolvedWs.ok) return;
            host.trackHttpRequest(res);
            await handleScimUsersRoute({
                seam: host.seam,
                actorDirectory: host.actors,
                req,
                res,
                url,
                workspaceId: resolvedWs.workspaceId,
                wsTarget: resolvedWs.wsTarget,
                rawActorSegment: scimMatch[2],
                admission,
                evaluated,
                fullAuthority,
                publicOrigin: host.httpOrigin(req),
                authResourceOrigin: host.authResourceOrigin(req),
            });
            return;
        }

        if (entriesMatch !== null) {
            await handleEntriesHttpRoute(host, 
                req,
                res,
                url,
                entriesMatch[1] ?? "",
                admission,
                evaluated,
                fullAuthority,
            );
            return;
        }

        if (isEntryRead && entryMatch !== null) {
            const targetWorkspaceId = Number(entryMatch[1]);
            const targetSessionId = Number(entryMatch[2]);
            const authz = await authorizeHttpSessionRead(host, 
                req,
                res,
                targetWorkspaceId,
                targetSessionId,
                admission,
                evaluated,
                fullAuthority,
            );
            if (!authz.ok) {
                return;
            }
            host.trackHttpRequest(res);
            const rawEntryTarget = url.searchParams.get("target") ?? "";
            const pathlessEntryActor = extractPathlessAcpActorTarget(rawEntryTarget);
            if (pathlessEntryActor !== null) {
                const entryChannelParam = url.searchParams.get("channel");
                const entryOffsetParam = url.searchParams.get("offset");
                let validEntryQuery = true;
                for (const key of url.searchParams.keys()) {
                    if (
                        key !== "target" &&
                        key !== "channel" &&
                        key !== "offset" &&
                        key !== "download" &&
                        key !== "assume_scope"
                    ) {
                        validEntryQuery = false;
                        break;
                    }
                }
                if (
                    validEntryQuery &&
                    (entryChannelParam === null || entryChannelParam.trim().length > 0) &&
                    (entryOffsetParam === null || /^\d+$/.test(entryOffsetParam))
                ) {
                    const isWsFullAuth =
                        fullAuthority ||
                        (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, authz.wsTarget));
                    const caller = resolveCallerIdentity(host.seam, {
                        subject: admission.subject,
                        handle: admission.handle,
                        name: admission.name,
                        picture: admission.picture,
                        locale: admission.locale,
                        zoneinfo: admission.zoneinfo,
                        canDelegateActor: admission.canDelegateActor,
                        scopes: admission.scopes,
                        wsTarget: authz.wsTarget,
                    });
                    await servePathlessAcpActorHttp(host, {
                        req,
                        res,
                        workspaceId: targetWorkspaceId,
                        actorId: pathlessEntryActor.actorId,
                        fragment: pathlessEntryActor.fragment,
                        channelParam: entryChannelParam,
                        ...(entryOffsetParam !== null ? { offset: Number(entryOffsetParam) } : {}),
                        forceDownload: url.searchParams.get("download") === "1",
                        method: req.method === "HEAD" ? "HEAD" : "GET",
                        isSteward: isWsFullAuth,
                        callerActorId: caller.principalId,
                    });
                    return;
                }
            }
            await handleEntryRoute(
                host.seam,
                res,
                targetWorkspaceId,
                targetSessionId,
                url,
                req.method === "HEAD" ? "HEAD" : "GET",
                authz.isolatedActorId !== undefined && evaluated.ok
                    ? {
                          isolatedActorId: authz.isolatedActorId,
                          capabilities: evaluated.capabilities,
                          wsTarget: authz.wsTarget,
                          resourceOrigin: host.authResourceOrigin(req),
                      }
                    : undefined,
                req,
            );
            return;
        }

        if ((isFileDownload || isFileUpload) && filesMatch !== null) {
            const workspaceId = Number(filesMatch[1]);
            let isWsFullAuth = fullAuthority;
            if (!fullAuthority) {
                const granted = await host.seam.listWorkspaces({ scopes: admission.scopes });
                const matchedWs = granted.find((w) => w.id === workspaceId);
                if (matchedWs === undefined) {
                    writeHttpProblem(
                        res,
                        Problems.create(
                            "core",
                            "workspace-not-found",
                            404,
                            `Workspace ${workspaceId} does not exist.`,
                            {},
                        ),
                    );
                    return;
                }
                isWsFullAuth =
                    evaluated.ok &&
                    isWorkspaceFullAuthority(
                        evaluated.capabilities,
                        workspaceScopeTarget(matchedWs.id, matchedWs.name),
                    );
                const requiredFileScope = isFileUpload ? `files:write:${workspaceId}` : `files:read:${workspaceId}`;
                if (!evaluated.ok || !satisfiesCapabilityScope(evaluated.capabilities, requiredFileScope, granted)) {
                    if (
                        isFileDownload &&
                        (!evaluated.ok ||
                            !hasWorkspaceSessionAccess(
                                evaluated.capabilities,
                                workspaceScopeTarget(matchedWs.id, matchedWs.name),
                            ))
                    ) {
                        writeHttpProblem(
                            res,
                            Problems.create(
                                "core",
                                "workspace-not-found",
                                404,
                                `Workspace ${workspaceId} does not exist.`,
                                {},
                            ),
                        );
                        return;
                    }
                    const refusal = createInsufficientScopeRefusal({
                        domain: "acp:http",
                        resourceOrigin: host.authResourceOrigin(req),
                        requiredScopes: [requiredFileScope],
                    });
                    if (refusal.challenge.length > 0) {
                        res.setHeader("www-authenticate", refusal.challenge);
                    }
                    writeHttpProblem(res, refusal.problem);
                    return;
                }
            }
            host.trackHttpRequest(res);
            if (isFileDownload) {
                await handleWorkspaceFileDownloadRoute(
                    host.seam,
                    req,
                    res,
                    workspaceId,
                    url,
                    req.method === "HEAD" ? "HEAD" : "GET",
                );
            } else {
                const fileActor = admission.handle ?? admission.name;
                await handleWorkspaceFileUploadRoute(
                    host.seam,
                    req,
                    res,
                    workspaceId,
                    url,
                    fileActor,
                    isWsFullAuth,
                    host.authResourceOrigin(req),
                );
            }
            return;
        }

        const messagesMatch = /^\/acp\/([^/]+)\/([^/]+)\/messages$/u.exec(url.pathname);
        if (messagesMatch !== null && req.method === "GET") {
            let rawWs = "";
            let rawSess = "";
            try {
                rawWs = decodeURIComponent(messagesMatch[1] ?? "").trim();
                rawSess = decodeURIComponent(messagesMatch[2] ?? "").trim();
            } catch {
                writeHttpProblem(
                    res,
                    httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                        method: req.method ?? null,
                        path: req.url ?? null,
                        stage: "routing",
                        retryable: false,
                    }),
                );
                return;
            }
            if (rawWs.length === 0 || rawSess.length === 0) {
                writeHttpProblem(
                    res,
                    httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                        method: req.method ?? null,
                        path: req.url ?? null,
                        stage: "routing",
                        retryable: false,
                    }),
                );
                return;
            }
            let targetWorkspaceId: number;
            if (/^[1-9]\d*$/u.test(rawWs) && isSafeInteger(Number(rawWs))) {
                targetWorkspaceId = Number(rawWs);
            } else {
                const allWs = await host.seam.listWorkspaces().catch(() => []);
                const foundWs = allWs.find((w) => w.name === rawWs);
                if (foundWs === undefined) {
                    writeHttpProblem(
                        res,
                        Problems.create(
                            "core",
                            "workspace-not-found",
                            404,
                            `Workspace ${JSON.stringify(rawWs)} does not exist.`,
                            {},
                        ),
                    );
                    return;
                }
                targetWorkspaceId = foundWs.id;
            }
            let targetSessionId: number | null = null;
            const numericSession = /^[1-9]\d*$/u.test(rawSess) && isSafeInteger(Number(rawSess));
            if (numericSession) {
                targetSessionId = Number(rawSess);
            } else {
                const byName = await host.seam
                    .readSession({ workspaceId: targetWorkspaceId, identity: { name: rawSess } })
                    .catch(() => null);
                if (byName !== null) {
                    targetSessionId = byName.id;
                } else {
                    const ref = await host.seam
                        .readSessionReference({ namespace: "acp", reference: rawSess })
                        .catch(() => null);
                    if (ref !== null && ref.workspaceId === targetWorkspaceId) {
                        targetSessionId = ref.sessionId;
                    }
                }
            }
            const authz = await authorizeHttpSessionRead(host, 
                req,
                res,
                targetWorkspaceId,
                targetSessionId ?? 0,
                admission,
                evaluated,
                fullAuthority,
            );
            if (!authz.ok) {
                return;
            }
            if (
                targetSessionId === null ||
                authz.targetSession === null ||
                authz.targetSession.origin !== "model"
            ) {
                writeHttpProblem(
                    res,
                    httpProblem(
                        "session-not-found",
                        404,
                        `Session '${rawSess}' does not exist in workspace ${targetWorkspaceId}.`,
                        { workspaceId: targetWorkspaceId, session: rawSess, stage: "routing", retryable: false },
                    ),
                );
                return;
            }
            host.trackHttpRequest(res);
            await handleMessagesRoute(
                host.seam,
                host.opts,
                host.httpOrigin(req),
                res,
                targetWorkspaceId,
                targetSessionId,
                authz.targetSession.name,
                url,
                authz.isolatedActorId,
            );
            return;
        }

        if (
            url.pathname === "/acp" &&
            (req.method === "POST" ||
                req.method === "DELETE" ||
                (req.method === "GET" &&
                    (req.headers["acp-connection-id"] !== undefined ||
                        req.headers.accept?.toLowerCase().includes("text/event-stream") === true)))
        ) {
            const parsedPassive = parsePassiveQuery(url);
            if (!parsedPassive.ok) {
                writeHttpProblem(res, parsedPassive.problem);
                return;
            }
            const origFlushHeaders = res.flushHeaders.bind(res);
            let initialCommentSent = false;
            res.flushHeaders = (): void => {
                if (!res.headersSent) {
                    res.setHeader("cache-control", "no-store");
                }
                const isEventStream =
                    req.method === "GET" &&
                    res.statusCode === 200 &&
                    String(res.getHeader("content-type") ?? "")
                        .toLowerCase()
                        .includes("text/event-stream");
                if (!initialCommentSent && isEventStream && !res.headersSent) {
                    res.setHeader("X-Accel-Buffering", "no");
                }
                origFlushHeaders();
                if (
                    !initialCommentSent &&
                    isEventStream &&
                    !res.writableEnded &&
                    !res.destroyed
                ) {
                    initialCommentSent = true;
                    res.write(": heartbeat\n\n");
                }
            };
            const isGetStream = req.method === "GET";
            if (isGetStream) {
                host.sseResponses.add(res);
                if (parsedPassive.passive) {
                    host.passiveSseResponses.add(res);
                }
                attachSseKeepAlive(req, res, {
                    heartbeatMs: host.opts.heartbeatMs,
                    ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                    requireEventStreamHeader: true,
                    onClose: () => {
                        host.sseResponses.delete(res);
                    },
                });
            } else {
                host.trackHttpRequest(res);
            }
            const reqTraceContext = extractW3cTraceContext(req.headers);
            host.requestContext.run(
                {
                    ...projectAdmissionSubject(admission),
                    ...(admission.picture !== undefined ? { picture: admission.picture } : {}),
                    ...(admission.locale !== undefined ? { locale: admission.locale } : {}),
                    ...(admission.zoneinfo !== undefined ? { zoneinfo: admission.zoneinfo } : {}),
                    canDelegateActor: admission.canDelegateActor === true,
                    ...(admission.identityAssertion !== undefined ? { identityAssertion: admission.identityAssertion } : {}),
                    ...(admission.expiresAt !== undefined ? { expiresAt: admission.expiresAt } : {}),
                    ...(reqTraceContext !== undefined ? { traceContext: reqTraceContext } : {}),
                    origin: host.httpOrigin(req),
                    passive: parsedPassive.passive,
                    trackHttpRequest: !isGetStream,
                },
                () => {
                    host.nodeHttpHandler(req, res);
                },
            );
            return;
        }

        writeHttpProblem(
            res,
            httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                method: req.method ?? null,
                path: req.url ?? null,
                stage: "routing",
                retryable: false,
            }),
        );
    }
