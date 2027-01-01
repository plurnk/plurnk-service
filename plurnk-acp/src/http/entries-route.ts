// {§acp-workspace-entries} {§acp-actor-directory} {§acp-actor-isolation} Workspace entries and pathless actor HTTP route handlers.

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
    Problems,
    createInsufficientScopeRefusal,
    deriveWorkspaceSessionCapabilityScope,
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    hasWorkspaceParticipantAccess,
    hasWorkspaceSessionAccess,
    isDefaultExteriorActor,
    isRecord,
    isSafeInteger,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    satisfiesCapabilityScope,
    sessionAllowsEntries,
    type ApplicationSessionProjection,
    type BearerAdmission,
    type ProblemDetails,
    type WorkspaceScopeTarget,
    type evaluatePrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { SCIM_MEDIA_TYPE } from "../scim.ts";
import {
    computeIsolatedActorId,
    parseSessionId,
    resolveCallerIdentity,
    workspaceScopeTarget,
} from "../sessions.ts";
import {
    assertIsolatedEntryAccess,
    handleWorkspaceEntriesDownloadRoute,
    handleWorkspaceEntriesMutationRoute,
    httpProblem,
    writeHttpProblem,
} from "../transport.ts";
import {
    extractPathlessAcpActorTarget,
    matchesEtagIfNoneMatch,
    type AcpHttpHost,
} from "./host.ts";
export async function resolveWorkspaceSpecifier(
    host: AcpHttpHost,
        req: IncomingMessage,
        res: ServerResponse,
        rawSegment: string,
        admission: Extract<BearerAdmission, { readonly ok: true }>,
        evaluated: ReturnType<typeof evaluatePrincipalCapabilities>,
        fullAuthority: boolean,
    ): Promise<
        | {
              readonly ok: true;
              readonly workspaceId: number;
              readonly workspaceName: string;
              readonly projectRoot: string | null;
              readonly wsTarget: WorkspaceScopeTarget;
              readonly granted: Awaited<ReturnType<ApplicationPort["listWorkspaces"]>> | null;
          }
        | { readonly ok: false }
    > {
        let decoded: string;
        try {
            decoded = decodeURIComponent(rawSegment).trim();
        } catch {
            writeHttpProblem(
                res,
                httpProblem("route-encoding-invalid", 400, "Workspace specifier contains malformed percent-encoding.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        if (decoded.length === 0 || decoded === "." || decoded === "..") {
            writeHttpProblem(
                res,
                httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        const isNumeric = /^[1-9]\d*$/u.test(decoded) && isSafeInteger(Number(decoded));
        if (fullAuthority) {
            try {
                const attached = isNumeric
                    ? await host.seam.attachWorkspace({ workspaceId: Number(decoded) })
                    : await host.seam.attachWorkspace({ name: decoded });
                return {
                    ok: true,
                    workspaceId: attached.workspaceId,
                    workspaceName: attached.workspaceName,
                    projectRoot: attached.projectRoot,
                    wsTarget: workspaceScopeTarget(attached.workspaceId, attached.workspaceName),
                    granted: null,
                };
            } catch (cause) {
                const problem =
                    Problems.fromError(cause) ??
                    Problems.create(
                        "core",
                        "workspace-not-found",
                        404,
                        isNumeric
                            ? `Workspace ${Number(decoded)} does not exist.`
                            : `Workspace ${JSON.stringify(decoded)} does not exist.`,
                        {},
                    );
                writeHttpProblem(res, problem);
                return { ok: false };
            }
        }

        if (!evaluated.ok) {
            const refusal = createInsufficientScopeRefusal({
                domain: "acp:http",
                resourceOrigin: host.authResourceOrigin(req),
                requiredScopes: evaluated.requiredScopes,
            });
            if (refusal.challenge.length > 0) {
                res.setHeader("www-authenticate", refusal.challenge);
            }
            writeHttpProblem(res, refusal.problem);
            return { ok: false };
        }

        const granted = await host.seam.listWorkspaces({ scopes: admission.scopes });
        const grantedIds = new Set(granted.map((w) => w.id));
        const allWorkspaces = await host.seam.listWorkspaces();
        const candidates = [...granted];
        for (const ws of allWorkspaces) {
            if (grantedIds.has(ws.id)) continue;
            const wsScope = workspaceScopeTarget(ws.id, ws.name);
            if (
                hasWorkspaceParticipantAccess(evaluated.capabilities, wsScope) ||
                effectiveWorkspaceEntryAccess(evaluated.capabilities, wsScope) !== "none" ||
                (ws.projectRoot === null &&
                    effectiveWorkspaceFileAccess(evaluated.capabilities, wsScope) !== "none")
            ) {
                candidates.push(ws);
            }
        }
        const matched = isNumeric
            ? candidates.find((w) => w.id === Number(decoded))
            : candidates.find((w) => w.name === decoded);
        if (matched === undefined) {
            writeHttpProblem(
                res,
                Problems.create(
                    "core",
                    "workspace-not-found",
                    404,
                    isNumeric
                        ? `Workspace ${Number(decoded)} does not exist.`
                        : `Workspace ${JSON.stringify(decoded)} does not exist.`,
                    {},
                ),
            );
            return { ok: false };
        }
        return {
            ok: true,
            workspaceId: matched.id,
            workspaceName: matched.name,
            projectRoot: matched.projectRoot,
            wsTarget: workspaceScopeTarget(matched.id, matched.name),
            granted,
        };
    }

async function resolveOptionalEntriesSession(
    host: AcpHttpHost,
        res: ServerResponse,
        workspaceId: number,
        workspaceName: string,
        rawSession: string | null,
    ): Promise<
        | { readonly ok: true; readonly session: ApplicationSessionProjection | null }
        | { readonly ok: false }
    > {
        if (rawSession === null) {
            return { ok: true, session: null };
        }
        const trimmed = rawSession.trim();
        if (trimmed.length === 0) {
            writeHttpProblem(
                res,
                httpProblem("entries-query-invalid", 400, "Query parameter 'session' must not be empty.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return { ok: false };
        }
        const parsed = parseSessionId(trimmed);
        if (
            parsed !== null &&
            ((parsed.workspaceId !== undefined && parsed.workspaceId !== workspaceId) ||
                (parsed.workspaceName !== undefined && parsed.workspaceName !== workspaceName))
        ) {
            writeHttpProblem(
                res,
                httpProblem(
                    "session-not-found",
                    404,
                    `Session '${trimmed}' does not exist in workspace ${workspaceId}.`,
                    { workspaceId, session: trimmed, stage: "routing", retryable: false },
                ),
            );
            return { ok: false };
        }
        let session: ApplicationSessionProjection | null = null;
        if (parsed !== null) {
            session = await host.seam
                .readSession({ workspaceId, identity: { name: parsed.sessionName } })
                .catch(() => null);
        } else if (/^[1-9]\d*$/u.test(trimmed) && isSafeInteger(Number(trimmed))) {
            session = await host.seam
                .readSession({ workspaceId, identity: { id: Number(trimmed) } })
                .catch(() => null);
        } else {
            session = await host.seam
                .readSession({ workspaceId, identity: { name: trimmed } })
                .catch(() => null);
            if (session === null) {
                const ref = await host.seam
                    .readSessionReference({ namespace: "acp", reference: trimmed })
                    .catch(() => null);
                if (ref !== null && ref.workspaceId === workspaceId) {
                    session = await host.seam
                        .readSession({ workspaceId, identity: { id: ref.sessionId } })
                        .catch(() => null);
                }
            }
        }
        if (session === null) {
            writeHttpProblem(
                res,
                httpProblem(
                    "session-not-found",
                    404,
                    `Session '${trimmed}' does not exist in workspace ${workspaceId}.`,
                    { workspaceId, session: trimmed, stage: "routing", retryable: false },
                ),
            );
            return { ok: false };
        }
        return { ok: true, session };
    }

export async function servePathlessAcpActorHttp(
    host: AcpHttpHost,
    args: {
        readonly req: IncomingMessage;
        readonly res: ServerResponse;
        readonly workspaceId: number;
        readonly actorId: string;
        readonly fragment: string | null;
        readonly channelParam: string | null;
        readonly offset?: number;
        readonly forceDownload: boolean;
        readonly method: "GET" | "HEAD";
        readonly isSteward: boolean;
        readonly callerActorId: string;
    }): Promise<void> {
        const {
            req,
            res,
            workspaceId,
            actorId,
            fragment,
            channelParam,
            offset = 0,
            forceDownload,
            method,
            isSteward,
            callerActorId,
        } = args;
        const effectiveChannel =
            channelParam ?? (fragment !== null && fragment.length > 0 ? fragment : "body");
        if (effectiveChannel !== "body") {
            writeHttpProblem(
                res,
                Problems.create(
                    "scheme:acp",
                    "actor-channel-not-found",
                    404,
                    `Channel '${effectiveChannel}' does not exist on 'acp://${actorId}'.`,
                    { retryable: false },
                ),
            );
            return;
        }
        const rawUser = isDefaultExteriorActor(actorId)
            ? undefined
            : (await host.actors.inspectActor(workspaceId, actorId)).actor;
        const projected =
            rawUser !== undefined
                ? host.actors.projectActorForViewer(rawUser, { isSteward, callerActorId })
                : undefined;
        if (projected === undefined) {
            writeHttpProblem(
                res,
                Problems.create(
                    "scheme:acp",
                    "actor-not-found",
                    404,
                    `Actor 'acp://${actorId}' does not exist in this workspace.`,
                    { retryable: false },
                ),
            );
            return;
        }
        const fullJson = `${JSON.stringify(projected, null, 2)}\n`;
        const slicedJson = offset > 0 ? fullJson.slice(offset) : fullJson;
        const bodyBytes = Buffer.from(slicedJson, "utf8");
        const revision = createHash("sha256").update(Buffer.from(fullJson, "utf8")).digest("hex");
        const etag = `"${revision}"`;
        const safeAsciiName =
            actorId.replace(/["\\\r\n]/gu, "_").replace(/[^\x20-\x7e]/gu, "_") || "actor";
        const dispositionHeaders: Record<string, string> = forceDownload
            ? {
                  "content-disposition": `attachment; filename="${safeAsciiName}.json"; filename*=UTF-8''${encodeURIComponent(`${actorId}.json`)}`,
              }
            : {};
        if (matchesEtagIfNoneMatch(req.headers["if-none-match"], revision)) {
            res.writeHead(304, {
                "cache-control": "no-store",
                "x-content-type-options": "nosniff",
                "x-plurnk-revision": revision,
                etag,
                ...dispositionHeaders,
            });
            res.end();
            return;
        }
        const acceptHeader = req.headers.accept ?? "";
        const prefersScimMedia = acceptHeader.toLowerCase().includes("application/scim+json");
        res.writeHead(200, {
            "content-type": prefersScimMedia ? SCIM_MEDIA_TYPE : "application/json; charset=utf-8",
            "content-length": String(bodyBytes.byteLength),
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-plurnk-revision": revision,
            etag,
            ...dispositionHeaders,
        });
        if (method === "HEAD") {
            res.end();
            return;
        }
        res.end(bodyBytes);
    }

export async function handleEntriesHttpRoute(
    host: AcpHttpHost,
        req: IncomingMessage,
        res: ServerResponse,
        url: URL,
        rawWorkspaceSegment: string,
        admission: Extract<BearerAdmission, { readonly ok: true }>,
        evaluated: ReturnType<typeof evaluatePrincipalCapabilities>,
        fullAuthority: boolean,
    ): Promise<void> {
        const method = req.method ?? "GET";
        if (method !== "GET" && method !== "HEAD" && method !== "PUT" && method !== "DELETE") {
            writeHttpProblem(
                res,
                httpProblem(
                    "method-not-allowed",
                    405,
                    "The /acp/<workspace>/entries endpoint supports GET, HEAD, PUT, DELETE, and OPTIONS.",
                    { method, stage: "routing", retryable: false },
                ),
                { allow: "GET, HEAD, PUT, DELETE, OPTIONS" },
            );
            return;
        }
        const isRead = method === "GET" || method === "HEAD";
        for (const key of url.searchParams.keys()) {
            const allowed = isRead
                ? key === "target" ||
                  key === "channel" ||
                  key === "session" ||
                  key === "download" ||
                  key === "assume_scope"
                : key === "target" || key === "channel" || key === "session";
            if (!allowed) {
                writeHttpProblem(
                    res,
                    httpProblem("entries-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                        parameter: key,
                        stage: "validation",
                        retryable: false,
                    }),
                );
                return;
            }
        }
        const target = url.searchParams.get("target");
        if (target === null || target.trim().length === 0) {
            writeHttpProblem(
                res,
                httpProblem("entry-target-required", 400, "Query parameter 'target' is required.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        const channelParam = url.searchParams.get("channel");
        if (channelParam !== null && channelParam.trim().length === 0) {
            writeHttpProblem(
                res,
                httpProblem("entries-query-invalid", 400, "Query parameter 'channel' must not be empty.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }

        const resolvedWs = await resolveWorkspaceSpecifier(host, 
            req,
            res,
            rawWorkspaceSegment,
            admission,
            evaluated,
            fullAuthority,
        );
        if (!resolvedWs.ok) return;
        const { workspaceId, workspaceName, projectRoot, wsTarget, granted } = resolvedWs;

        const resolvedSessionOutcome = await resolveOptionalEntriesSession(host, 
            res,
            workspaceId,
            workspaceName,
            url.searchParams.get("session"),
        );
        if (!resolvedSessionOutcome.ok) return;
        const resolvedSession = resolvedSessionOutcome.session;

        const strippedTarget = target.split("#", 1)[0]?.trim() ?? "";
        const schemeMatch = /^([a-z][a-z0-9+.-]*):/iu.exec(strippedTarget);
        const scheme = schemeMatch?.[1]?.toLowerCase() ?? null;
        if (scheme === null || scheme === "file") {
            writeHttpProblem(
                res,
                httpProblem(
                    "entry-target-invalid",
                    400,
                    `Target '${target}' is not a virtual entry URI.`,
                    {
                        target,
                        stage: "validation",
                        recovery: "Use a virtual scheme://path URI, or /acp/<workspace>/files for project files.",
                        retryable: false,
                    },
                ),
            );
            return;
        }

        const resourceOrigin = host.authResourceOrigin(req);
        const rejectInsufficientScope = (requiredScopes: readonly string[]): void => {
            const refusal = createInsufficientScopeRefusal({
                domain: "acp:http",
                resourceOrigin,
                requiredScopes: [...requiredScopes],
            });
            if (refusal.challenge.length > 0) {
                res.setHeader("www-authenticate", refusal.challenge);
            }
            writeHttpProblem(res, refusal.problem);
        };
        const isWsFullAuth =
            fullAuthority || (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, wsTarget));

        const verifyActorRoster = async () => {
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
                await host.actors.assertActorRosterAdmitted({
                    workspaceId,
                    actorId: caller.principalId,
                    isFullWorkspaceAuthority: isWsFullAuth,
                    isDelegatedExteriorActor: caller.isDelegatedExteriorActor,
                });
                return { ok: true as const, caller };
            } catch (err) {
                const problem =
                    Problems.fromError(err) ??
                    (isRecord(err) && isRecord(err.data) && isRecord(err.data.problem)
                        ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- guarded ProblemDetails from RequestError.data
                          (err.data.problem as unknown as ProblemDetails)
                        : httpProblem("actor-not-authorized", 403, err instanceof Error ? err.message : "Forbidden."));
                writeHttpProblem(res, problem);
                return { ok: false as const };
            }
        };

        const assertTargetSessionWithinScope = async (
            contextSession: NonNullable<typeof resolvedSession>,
        ): Promise<boolean> => {
            const authorityMatch = /^session:\/\/([^/?#]+)(?:\/|$)/u.exec(strippedTarget);
            const rawAuthority = authorityMatch?.[1] ?? "";
            let authority = rawAuthority;
            try {
                authority = decodeURIComponent(rawAuthority);
            } catch {
                authority = rawAuthority;
            }
            if (authority.length === 0 || authority === contextSession.name) {
                return true;
            }
            const targetSess = await host.seam
                .readSession({ workspaceId, identity: { name: authority } })
                .catch(() => null);
            return (
                targetSess !== null &&
                targetSess.origin === "model" &&
                isSessionCapabilitySubset(
                    targetSess.capabilityScope ?? null,
                    contextSession.capabilityScope ?? null,
                )
            );
        };

        if (isRead) {
            if (!isWsFullAuth) {
                if (!evaluated.ok) {
                    rejectInsufficientScope([`acp:${workspaceId}`]);
                    return;
                }
                const caps = evaluated.capabilities;
                const hasFilesRead =
                    projectRoot === null
                        ? effectiveWorkspaceFileAccess(caps, wsTarget) !== "none"
                        : granted !== null &&
                          satisfiesCapabilityScope(caps, `files:read:${workspaceId}`, granted);
                const hasEntriesRead =
                    effectiveWorkspaceEntryAccess(caps, wsTarget) !== "none" ||
                    (granted !== null &&
                        satisfiesCapabilityScope(caps, `entries:read:${workspaceId}`, granted));
                const hasSession = hasWorkspaceSessionAccess(caps, wsTarget);
                const hasParticipant = hasWorkspaceParticipantAccess(caps, wsTarget);

                if (scheme === "workspace") {
                    if (!hasSession && !hasEntriesRead) {
                        rejectInsufficientScope([`entries:read:${workspaceId}`]);
                        return;
                    }
                    if (hasSession && !hasEntriesRead && resolvedSession !== null) {
                        const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                        if (
                            !derived.allowed ||
                            !isSessionCapabilitySubset(resolvedSession.capabilityScope ?? null, derived.scope) ||
                            !sessionAllowsEntries(resolvedSession.capabilityScope ?? null, "read")
                        ) {
                            rejectInsufficientScope([`entries:read:${workspaceId}`]);
                            return;
                        }
                    }
                } else if (scheme === "skill") {
                    if (!hasParticipant && !hasFilesRead) {
                        rejectInsufficientScope([`files:read:${workspaceId}`]);
                        return;
                    }
                    if (hasParticipant && !hasFilesRead && isWorkspaceActorOnlyPrincipal(caps, wsTarget)) {
                        const verified = await verifyActorRoster();
                        if (!verified.ok) return;
                    }
                } else if (scheme === "persona") {
                    if (!hasSession) {
                        rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                        return;
                    }
                } else if (scheme === "acp") {
                    if (!hasParticipant) {
                        rejectInsufficientScope([
                            `acp:${workspaceId}`,
                            `session:${workspaceId}`,
                            `actor:${workspaceId}`,
                        ]);
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;
                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        resolvedSession?.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId !== undefined) {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: host.seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                } else if (scheme === "session") {
                    if (!hasSession) {
                        rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                        return;
                    }
                    if (resolvedSession === null) {
                        writeHttpProblem(
                            res,
                            httpProblem(
                                "session-required",
                                400,
                                "Reading a session:// entry requires query parameter 'session'.",
                                { target, scheme: "session", stage: "validation", retryable: false },
                            ),
                        );
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;
                    const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                    if (
                        !derived.allowed ||
                        !isSessionCapabilitySubset(resolvedSession.capabilityScope ?? null, derived.scope) ||
                        !(await assertTargetSessionWithinScope(resolvedSession))
                    ) {
                        rejectInsufficientScope([`acp:${workspaceId}`]);
                        return;
                    }
                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        resolvedSession.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId !== undefined) {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: host.seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            sessionId: resolvedSession.id,
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                } else if (scheme === "plurnk" || scheme === "message" || scheme === "log") {
                    if (!hasParticipant) {
                        rejectInsufficientScope([
                            `acp:${workspaceId}`,
                            `session:${workspaceId}`,
                            `actor:${workspaceId}`,
                        ]);
                        return;
                    }
                    if (scheme === "log" && resolvedSession === null) {
                        writeHttpProblem(
                            res,
                            httpProblem(
                                "session-required",
                                400,
                                "Reading a log:/// entry requires query parameter 'session'.",
                                { target, scheme: "log", stage: "validation", retryable: false },
                            ),
                        );
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;

                    let targetSession = resolvedSession;
                    if (targetSession === null) {
                        const attachmentMatch =
                            /^plurnk:\/\/\/messages\/([^/]+)\/\d+\/\d+\/\d+\/.+$/u.exec(strippedTarget);
                        const messageMatch = /^message:\/\/([^/?#]+)\//u.exec(strippedTarget);
                        const rawSessionName = attachmentMatch?.[1] ?? messageMatch?.[1];
                        if (rawSessionName !== undefined) {
                            try {
                                const decodedName = decodeURIComponent(rawSessionName).trim();
                                if (decodedName.length > 0) {
                                    targetSession = await host.seam
                                        .readSession({ workspaceId, identity: { name: decodedName } })
                                        .catch(() => null);
                                }
                            } catch {
                                targetSession = null;
                            }
                        }
                    }

                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        targetSession?.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId === undefined) {
                        const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                        if (
                            !derived.allowed ||
                            (targetSession !== null &&
                                !isSessionCapabilitySubset(
                                    targetSession.capabilityScope ?? null,
                                    derived.scope,
                                ))
                        ) {
                            rejectInsufficientScope([`acp:${workspaceId}`]);
                            return;
                        }
                    } else {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: host.seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            ...(targetSession !== null ? { sessionId: targetSession.id } : {}),
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                } else {
                    if (!hasSession) {
                        rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                        return;
                    }
                    const verified = await verifyActorRoster();
                    if (!verified.ok) return;
                    const isolatedActorId = computeIsolatedActorId(
                        caps,
                        wsTarget,
                        resolvedSession?.visibility,
                        verified.caller.principalId,
                    );
                    if (isolatedActorId !== undefined) {
                        const permitted = await assertIsolatedEntryAccess({
                            seam: host.seam,
                            res,
                            resourceOrigin,
                            workspaceId,
                            wsTarget,
                            ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
                            target,
                            channelParam,
                            isolatedActorId,
                            capabilities: caps,
                        });
                        if (!permitted) return;
                    }
                }
            } else if ((scheme === "session" || scheme === "log") && resolvedSession === null) {
                writeHttpProblem(
                    res,
                    httpProblem(
                        "session-required",
                        400,
                        `Reading a ${scheme}:// entry requires query parameter 'session'.`,
                        { target, scheme, stage: "validation", retryable: false },
                    ),
                );
                return;
            }

            host.trackHttpRequest(res);
            const pathlessActor = extractPathlessAcpActorTarget(target);
            if (pathlessActor !== null) {
                const caller = resolveCallerIdentity(host.seam, {
                    subject: admission.subject,
                    handle: admission.handle,
                    name: admission.name,
                    picture: admission.picture,
                    locale: admission.locale,
                    zoneinfo: admission.zoneinfo,
                    canDelegateActor: admission.canDelegateActor,
                    scopes: admission.scopes,
                    wsTarget,
                });
                await servePathlessAcpActorHttp(host, {
                    req,
                    res,
                    workspaceId,
                    actorId: pathlessActor.actorId,
                    fragment: pathlessActor.fragment,
                    channelParam,
                    forceDownload: url.searchParams.get("download") === "1",
                    method: method === "HEAD" ? "HEAD" : "GET",
                    isSteward: isWsFullAuth,
                    callerActorId: caller.principalId,
                });
                return;
            }
            await handleWorkspaceEntriesDownloadRoute({
                seam: host.seam,
                req,
                res,
                workspaceId,
                ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
                target,
                channelParam,
                forceDownload: url.searchParams.get("download") === "1",
                method: method === "HEAD" ? "HEAD" : "GET",
            });
            return;
        }

        // PUT / DELETE mutations: confined to workspace:///* and session://*
        if (scheme !== "workspace" && scheme !== "session") {
            writeHttpProblem(
                res,
                httpProblem(
                    "scheme-not-writable",
                    403,
                    `Scheme '${scheme}:' does not support ${method} on /acp/<workspace>/entries.`,
                    {
                        target,
                        scheme,
                        method,
                        stage: "authorization",
                        recovery: "Only workspace:///<path> and session://<name>/<path> entries are mutable.",
                        retryable: false,
                    },
                ),
            );
            return;
        }

        if (!isWsFullAuth) {
            if (!evaluated.ok) {
                rejectInsufficientScope([
                    scheme === "workspace" ? `entries:write:${workspaceId}` : `acp:${workspaceId}`,
                ]);
                return;
            }
            const caps = evaluated.capabilities;
            const hasEntriesWrite =
                effectiveWorkspaceEntryAccess(caps, wsTarget) === "write" ||
                (granted !== null &&
                    satisfiesCapabilityScope(caps, `entries:write:${workspaceId}`, granted));
            const hasSession = hasWorkspaceSessionAccess(caps, wsTarget);

            if (scheme === "workspace") {
                if (hasSession && !hasEntriesWrite) {
                    const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                    const allowedBySession =
                        derived.allowed &&
                        (resolvedSession !== null
                            ? isSessionCapabilitySubset(
                                  resolvedSession.capabilityScope ?? null,
                                  derived.scope,
                              ) && sessionAllowsEntries(resolvedSession.capabilityScope ?? null, "write")
                            : sessionAllowsEntries(derived.scope, "write"));
                    if (!allowedBySession) {
                        rejectInsufficientScope([`entries:write:${workspaceId}`]);
                        return;
                    }
                } else if (!hasEntriesWrite) {
                    rejectInsufficientScope([`entries:write:${workspaceId}`]);
                    return;
                }
            } else {
                if (!hasSession) {
                    rejectInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                    return;
                }
            }
        }

        if (scheme === "session" && resolvedSession === null) {
            writeHttpProblem(
                res,
                httpProblem(
                    "session-required",
                    400,
                    `${method} on a session:// entry requires query parameter 'session'.`,
                    { target, scheme: "session", method, stage: "validation", retryable: false },
                ),
            );
            return;
        }
        if (scheme === "session" && !isWsFullAuth && resolvedSession !== null && evaluated.ok) {
            const verified = await verifyActorRoster();
            if (!verified.ok) return;
            const derived = deriveWorkspaceSessionCapabilityScope(evaluated.capabilities, wsTarget);
            if (
                !derived.allowed ||
                !isSessionCapabilitySubset(resolvedSession.capabilityScope ?? null, derived.scope) ||
                !(await assertTargetSessionWithinScope(resolvedSession))
            ) {
                rejectInsufficientScope([`acp:${workspaceId}`]);
                return;
            }
            const isolatedActorId = computeIsolatedActorId(
                evaluated.capabilities,
                wsTarget,
                resolvedSession.visibility,
                verified.caller.principalId,
            );
            if (isolatedActorId !== undefined) {
                writeHttpProblem(
                    res,
                    httpProblem(
                        "actor-not-authorized",
                        403,
                        `Actor '${isolatedActorId}' is not authorized to mutate session resource '${target}'.`,
                        { actor: isolatedActorId, target, stage: "authorization", retryable: false },
                    ),
                );
                return;
            }
        }

        host.trackHttpRequest(res);
        const entryActor = admission.handle ?? admission.name ?? (admission.subject ?? undefined);
        await handleWorkspaceEntriesMutationRoute({
            seam: host.seam,
            req,
            res,
            workspaceId,
            ...(resolvedSession !== null ? { sessionId: resolvedSession.id } : {}),
            target,
            channelParam,
            method: method === "DELETE" ? "DELETE" : "PUT",
            ...(entryActor !== undefined ? { actor: entryActor } : {}),
        });
    }
