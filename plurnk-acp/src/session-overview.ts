// {§acp-overview} {§acp-actor-isolation} Workspace and session overview projection for session/list.

import { isAbsolute, resolve } from "node:path";
import {
    RequestError,
    type ListSessionsResponse,
    type SessionInfo,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    addressOf,
    deriveWorkspaceSessionCapabilityScope,
    extractExteriorActorId,
    hasWorkspaceParticipantAccess,
    isRecord,
    isSafeInteger,
    isSessionCapabilitySubset,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    type ApplicationOverviewWorkspace,
    type ApplicationSessionOverview,
    type SessionCapabilityScope,
    type SessionVisibility,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory } from "./actors.ts";
import type { ResolvedModuleOptions } from "./config.ts";
import { attrRecord } from "./log-entry-projection.ts";
import {
    computeIsolatedActorId,
    evaluatePeerCapabilities,
    extractPlurnkMeta,
    formatSessionId,
    resolveCallerIdentity,
    throwAcpInsufficientScope,
    workspaceScopeTarget,
} from "./sessions.ts";

export interface OverviewRequestOptions {
    readonly cwd?: string | null;
    readonly archived?: "exclude" | "include" | "only";
    readonly workspaceId?: number;
    readonly workspaceName?: string;
    readonly limit?: number;
    readonly excerptChars?: number;
    readonly includeSubagents?: boolean;
}

const throwOverviewInvalid = (detail: string): never => {
    const problem = Problems.create("acp", "overview-invalid", 400, detail);
    throw new RequestError(-32602, `${detail} (overview-invalid)`, { ...problem, problem });
};

export const parseOverviewRequest = (
    cwd: string | null | undefined,
    meta: unknown,
    archived?: string | null,
    cursor?: string | null,
): OverviewRequestOptions => {
    if (cursor !== undefined && cursor !== null) {
        return throwOverviewInvalid("Unsupported or unknown session/list cursor.");
    }
    if (cwd !== undefined && cwd !== null && (typeof cwd !== "string" || !isAbsolute(cwd))) {
        return throwOverviewInvalid(`Invalid overview cwd '${cwd}'; expected an absolute path.`);
    }
    let resolvedArchived: "exclude" | "include" | "only" | undefined;
    if (archived !== undefined && archived !== null) {
        if (archived !== "exclude" && archived !== "include" && archived !== "only") {
            return throwOverviewInvalid(
                `Invalid overview archived filter '${archived}'; expected 'exclude', 'include', or 'only'.`,
            );
        }
        resolvedArchived = archived;
    }
    const baseOpts: OverviewRequestOptions = {
        ...(cwd !== undefined ? { cwd } : {}),
        ...(resolvedArchived !== undefined ? { archived: resolvedArchived } : {}),
    };
    if (meta === undefined || meta === null) {
        return baseOpts;
    }
    if (!isRecord(meta)) {
        return throwOverviewInvalid("Invalid overview _meta.");
    }
    const rawPlurnk = meta.plurnk;
    if (rawPlurnk === undefined || rawPlurnk === null) {
        return baseOpts;
    }
    if (!isRecord(rawPlurnk)) {
        return throwOverviewInvalid("Invalid overview _meta.plurnk.");
    }
    let workspaceId: number | undefined;
    if (rawPlurnk.workspaceId !== undefined && rawPlurnk.workspaceId !== null) {
        if (!isSafeInteger(rawPlurnk.workspaceId) || rawPlurnk.workspaceId < 1) {
            return throwOverviewInvalid(
                "Invalid overview workspaceId; expected a positive safe integer.",
            );
        }
        workspaceId = rawPlurnk.workspaceId;
    }
    let workspaceName: string | undefined;
    const rawWsName = rawPlurnk.workspaceName ?? rawPlurnk.workspace;
    if (rawWsName !== undefined && rawWsName !== null) {
        if (typeof rawWsName !== "string" || rawWsName.trim().length === 0) {
            return throwOverviewInvalid(
                "Invalid overview workspace name; expected a non-empty string.",
            );
        }
        workspaceName = rawWsName.trim();
    }
    let limit: number | undefined;
    if (rawPlurnk.limit !== undefined && rawPlurnk.limit !== null) {
        if (!isSafeInteger(rawPlurnk.limit) || rawPlurnk.limit < 1) {
            return throwOverviewInvalid(
                "Invalid overview limit; expected a positive safe integer.",
            );
        }
        limit = rawPlurnk.limit;
    }
    let excerptChars: number | undefined;
    if (rawPlurnk.excerptChars !== undefined && rawPlurnk.excerptChars !== null) {
        if (!isSafeInteger(rawPlurnk.excerptChars) || rawPlurnk.excerptChars < 1) {
            return throwOverviewInvalid(
                "Invalid overview excerptChars; expected a positive safe integer.",
            );
        }
        excerptChars = rawPlurnk.excerptChars;
    }
    return {
        ...baseOpts,
        includeSubagents: true,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(workspaceName !== undefined ? { workspaceName } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(excerptChars !== undefined ? { excerptChars } : {}),
    };
};

export interface OverviewCallerContext {
    readonly actorDirectory?: ActorDirectory;
    readonly rawMeta?: unknown;
    readonly identity?: {
        readonly subject?: string | null;
        readonly handle?: string;
        readonly name?: string;
        readonly picture?: string;
        readonly locale?: string;
        readonly zoneinfo?: string;
        readonly canDelegateActor?: boolean;
    };
}

export const listSessionsOverview = async (
    seam: ApplicationPort,
    opts: ResolvedModuleOptions,
    origin: string,
    query: OverviewRequestOptions = {},
    activeScopes?: readonly string[],
    callerContext?: OverviewCallerContext,
): Promise<ListSessionsResponse> => {
    const effectiveLimit = query.limit ?? opts.overviewSessions;
    const effectiveExcerptChars = query.excerptChars ?? opts.excerptChars;
    const archiveFilter = query.archived ?? "exclude";
    const peerCaps = evaluatePeerCapabilities(seam, activeScopes);
    const fullGlobalAuthority = peerCaps.acp || peerCaps.fullAuthority;
    const plurnkMeta = extractPlurnkMeta(callerContext?.rawMeta);

    const allKnownWorkspaces = await seam.listWorkspaces();
    const wsNameById = new Map<number, string>(allKnownWorkspaces.map((w) => [w.id, w.name]));
    const canViewWorkspace = (wsId: number, wsName?: string): boolean =>
        fullGlobalAuthority ||
        hasWorkspaceParticipantAccess(
            peerCaps,
            workspaceScopeTarget(wsId, wsName ?? wsNameById.get(wsId)),
        );

    const rawWorkspaces = allKnownWorkspaces.filter(
        (w) => w.archivedAt === null && canViewWorkspace(w.id, w.name),
    );
    let resolvedWorkspaceId = query.workspaceId;
    if (resolvedWorkspaceId === undefined && query.workspaceName !== undefined) {
        const foundWs = allKnownWorkspaces.find((w) => w.name === query.workspaceName);
        if (foundWs === undefined) {
            const problem = Problems.create(
                "daemon:workspace",
                "workspace-not-found",
                404,
                `Workspace ${JSON.stringify(query.workspaceName)} does not exist.`,
                { name: query.workspaceName },
            );
            throw new RequestError(-32002, `${problem.detail} (workspace-not-found)`, { ...problem, problem });
        }
        resolvedWorkspaceId = foundWs.id;
    }
    if (resolvedWorkspaceId !== undefined && !canViewWorkspace(resolvedWorkspaceId)) {
        throwAcpInsufficientScope([`acp:${resolvedWorkspaceId}`, `session:${resolvedWorkspaceId}`]);
    }
    const delegationWsTarget =
        resolvedWorkspaceId !== undefined
            ? workspaceScopeTarget(resolvedWorkspaceId, wsNameById.get(resolvedWorkspaceId))
            : rawWorkspaces.length > 0 &&
                rawWorkspaces.every((w) =>
                    isWorkspaceFullAuthority(peerCaps, workspaceScopeTarget(w.id, w.name)),
                )
              ? workspaceScopeTarget(rawWorkspaces[0].id, rawWorkspaces[0].name)
              : undefined;
    const callerIdentity = resolveCallerIdentity(
        seam,
        {
            ...callerContext?.identity,
            scopes: activeScopes,
            ...(delegationWsTarget !== undefined ? { wsTarget: delegationWsTarget } : {}),
        },
        plurnkMeta.actor,
    );
    if (resolvedWorkspaceId !== undefined && callerContext?.actorDirectory !== undefined) {
        const wsTarget = workspaceScopeTarget(resolvedWorkspaceId, wsNameById.get(resolvedWorkspaceId));
        await callerContext.actorDirectory.assertActorRosterAdmitted({
            workspaceId: resolvedWorkspaceId,
            actorId: callerIdentity.principalId,
            isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
            isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
        });
    }

    const [overview, recentOverview] = await Promise.all([
        seam.readSessionOverview({
            ...(resolvedWorkspaceId !== undefined ? { workspaceId: resolvedWorkspaceId } : {}),
            limit: effectiveLimit,
            excerptChars: effectiveExcerptChars,
        }),
        resolvedWorkspaceId !== undefined
            ? seam.readSessionOverview({
                  limit: effectiveLimit,
                  excerptChars: effectiveExcerptChars,
              })
            : Promise.resolve(null),
    ]);

    const wsById = new Map<number, ApplicationOverviewWorkspace>();
    for (const w of rawWorkspaces) {
        wsById.set(w.id, {
            id: w.id,
            name: w.name,
            projectRoot: w.projectRoot,
            projectLabel: w.projectLabel,
        });
    }
    for (const ws of overview.workspaces) {
        if (canViewWorkspace(ws.id, ws.name)) {
            wsById.set(ws.id, ws);
        }
    }
    if (recentOverview !== null) {
        for (const ws of recentOverview.workspaces) {
            if (canViewWorkspace(ws.id, ws.name)) {
                wsById.set(ws.id, ws);
            }
        }
    }
    if (resolvedWorkspaceId !== undefined && canViewWorkspace(resolvedWorkspaceId) && !wsById.has(resolvedWorkspaceId)) {
        const foundWs = allKnownWorkspaces.find((w) => w.id === resolvedWorkspaceId);
        if (foundWs !== undefined) {
            wsById.set(foundWs.id, {
                id: foundWs.id,
                name: foundWs.name,
                projectRoot: foundWs.projectRoot,
                projectLabel: foundWs.projectLabel,
            });
        }
    }

    if (callerContext?.actorDirectory !== undefined && resolvedWorkspaceId === undefined) {
        const deniedWsIds: number[] = [];
        let lastRejection: unknown;
        for (const ws of wsById.values()) {
            const wsTarget = workspaceScopeTarget(ws.id, ws.name);
            try {
                await callerContext.actorDirectory.assertActorRosterAdmitted({
                    workspaceId: ws.id,
                    actorId: callerIdentity.principalId,
                    isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
                    isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
                });
            } catch (err) {
                deniedWsIds.push(ws.id);
                lastRejection = err;
            }
        }
        if (deniedWsIds.length > 0 && deniedWsIds.length === wsById.size && lastRejection !== undefined) {
            throw lastRejection;
        }
        for (const deniedId of deniedWsIds) {
            wsById.delete(deniedId);
        }
    }

    const visibilityBySessionKey = new Map<string, SessionVisibility>();
    const scopeBySessionKey = new Map<string, SessionCapabilityScope>();
    await Promise.all(
        [...wsById.keys()].map(async (wsId) => {
            const rows = await seam.listSessions(wsId).catch(() => []);
            for (const row of rows) {
                const key = `${wsId}:${row.id}`;
                visibilityBySessionKey.set(key, row.visibility ?? "workspace");
                scopeBySessionKey.set(key, row.capabilityScope ?? null);
            }
        }),
    );

    const canViewSession = (
        wsId: number,
        sessionId: number,
        explicitScope?: SessionCapabilityScope,
    ): boolean => {
        if (fullGlobalAuthority) return true;
        if (!canViewWorkspace(wsId)) return false;
        const wsTarget = workspaceScopeTarget(wsId, wsNameById.get(wsId));
        if (isWorkspaceFullAuthority(peerCaps, wsTarget)) return true;
        if (isWorkspaceActorOnlyPrincipal(peerCaps, wsTarget)) return true;
        const derived = deriveWorkspaceSessionCapabilityScope(peerCaps, wsTarget);
        if (!derived.allowed) return false;
        const sessionScope =
            explicitScope !== undefined ? explicitScope : (scopeBySessionKey.get(`${wsId}:${sessionId}`) ?? null);
        return isSessionCapabilitySubset(sessionScope, derived.scope);
    };

    const isolatedActorBySessionId = new Map<number, string>();
    const openingOwnedIds = new Set<number>();
    const replyOwnedIds = new Set<number>();
    const allCandidateSessions = [
        ...overview.sessions,
        ...(recentOverview?.sessions ?? []),
    ];
    const seenSessionKeys = new Set<string>();
    const isolatedCandidates: Array<{
        readonly s: ApplicationSessionOverview["sessions"][number];
        readonly actorId: string;
    }> = [];
    for (const s of allCandidateSessions) {
        const ws = wsById.get(s.workspaceId);
        if (ws === undefined || !canViewSession(s.workspaceId, s.id)) continue;
        const key = `${s.workspaceId}:${s.id}`;
        if (seenSessionKeys.has(key)) continue;
        seenSessionKeys.add(key);
        const vis = visibilityBySessionKey.get(key) ?? "workspace";
        const isolatedId = computeIsolatedActorId(
            peerCaps,
            workspaceScopeTarget(ws.id, ws.name),
            vis,
            callerIdentity.principalId,
        );
        if (isolatedId !== undefined) {
            isolatedActorBySessionId.set(s.id, isolatedId);
            isolatedCandidates.push({ s, actorId: isolatedId });
        }
    }

    await Promise.all(
        isolatedCandidates.map(async ({ s, actorId }) => {
            const [msgs, logRows] = await Promise.all([
                seam.readMessages({ workspaceId: s.workspaceId, sessionId: s.id }).catch(() => []),
                seam.readLog({ workspaceId: s.workspaceId, sessionId: s.id, limit: 50 }).catch(() => []),
            ]);
            if (msgs.length > 0) {
                const firstMsg = msgs[0];
                if (
                    firstMsg !== undefined &&
                    (firstMsg.actor?.id === actorId ||
                        extractExteriorActorId(firstMsg.source ?? "") === actorId)
                ) {
                    openingOwnedIds.add(s.id);
                }
            } else {
                const sendRows = logRows
                    .filter((r) => r.origin === "_plurnk" && r.op === "send")
                    .toSorted((a, b) => a.id - b.id);
                const firstSend = sendRows[0];
                if (firstSend !== undefined) {
                    const attrs = attrRecord(firstSend.attrs);
                    if (
                        (isRecord(attrs.actor) && attrs.actor.id === actorId) ||
                        extractExteriorActorId(firstSend.source) === actorId
                    ) {
                        openingOwnedIds.add(s.id);
                    }
                }
            }
            if (s.reply !== null) {
                const replyRow = logRows.find(
                    (r) =>
                        r.id === s.reply!.id ||
                        `${r.loopSeq}/${r.turnSeq}/${r.sequence}` === s.reply!.coordinate,
                );
                if (
                    replyRow !== undefined &&
                    ((Array.isArray(replyRow.repliedToActors) &&
                        replyRow.repliedToActors.some((p) => p.id === actorId)) ||
                        (Array.isArray(replyRow.repliedToSources) &&
                            replyRow.repliedToSources.some(
                                (src) => extractExteriorActorId(src) === actorId,
                            )) ||
                        extractExteriorActorId(addressOf(replyRow)) === actorId)
                ) {
                    replyOwnedIds.add(s.id);
                }
            }
        }),
    );

    const additionalDirsByWs = new Map<number, string[]>();
    const hasMembersList = (seam.listModuleActions?.() ?? []).some((a) => a.name === "workspace.members.list");
    if (hasMembersList) {
        await Promise.all(
            [...wsById.values()].map(async (ws) => {
                if (isWorkspaceActorOnlyPrincipal(peerCaps, workspaceScopeTarget(ws.id, ws.name))) {
                    return;
                }
                const listed = await seam
                    .invokeModuleAction("workspace.members.list", {}, { scope: "workspace", workspaceId: ws.id })
                    .catch(() => null);
                if (!isRecord(listed) || !Array.isArray(listed.definitions)) return;
                const dirs: string[] = [];
                for (const item of listed.definitions) {
                    if (!isRecord(item) || item.state === "disabled") continue;
                    const glob = typeof item.alias === "string" ? item.alias : "";
                    if (glob.startsWith("!") || !glob.endsWith("/**") || glob === "**") continue;
                    const dirPart = glob.slice(0, -3);
                    if (dirPart.length === 0) continue;
                    const resolvedDir =
                        ws.projectRoot !== null && ws.projectRoot.length > 0 && !isAbsolute(dirPart)
                            ? resolve(ws.projectRoot, dirPart)
                            : dirPart;
                    dirs.push(resolvedDir);
                }
                if (dirs.length > 0) {
                    additionalDirsByWs.set(ws.id, dirs);
                }
            }),
        );
    }

    const mapSession = (
        s: ApplicationSessionOverview["sessions"][number],
        archived = false,
    ): SessionInfo => {
        const ws = wsById.get(s.workspaceId);
        const wsName = ws?.name ?? String(s.workspaceId);
        const rawProjectRoot = ws?.projectRoot ?? null;
        const rawProjectLabel = ws?.projectLabel ?? null;
        const cwd = rawProjectRoot ?? "/";
        const additionalDirectories = additionalDirsByWs.get(s.workspaceId);
        const isolatedActorId = isolatedActorBySessionId.get(s.id);
        const visibleReply =
            isolatedActorId === undefined || replyOwnedIds.has(s.id) ? s.reply : null;
        const visibleOpening =
            isolatedActorId === undefined || openingOwnedIds.has(s.id) ? s.opening : undefined;
        const visibleGates =
            isolatedActorId === undefined
                ? s.gates
                : overview.interactions.filter(
                      (i) => i.sessionId === s.id && i.targetActor?.id === isolatedActorId,
                  ).length;
        const replyAt = visibleReply !== null ? new Date(visibleReply.at).toISOString() : undefined;
        const replyMeta =
            visibleReply !== null
                ? {
                      ...visibleReply,
                      body: {
                          url: `${origin}/acp/${s.workspaceId}/${s.id}/entry?target=${encodeURIComponent(
                              `log:///${visibleReply.coordinate}`,
                          )}`,
                          mimeType: "text/plain",
                      },
                  }
                : null;
        const displayTitle = typeof s.title === "string" && s.title.length > 0 ? s.title : `${wsName}#${s.name}`;
        return {
            sessionId: formatSessionId(s.workspaceId, s.name),
            cwd,
            ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
            title: displayTitle,
            updatedAt: replyAt,
            archived,
            _meta: {
                plurnk: {
                    workspaceId: s.workspaceId,
                    workspaceName: wsName,
                    id: s.id,
                    name: s.name,
                    parentSessionId: s.parentSessionId,
                    parentName: s.parentName,
                    parentOrigin: s.parentOrigin,
                    kind: s.kind,
                    lifecycle: s.lifecycle,
                    gates: visibleGates,
                    archived,
                    ...(typeof s.title === "string" ? { title: s.title } : {}),
                    ...(typeof s.persona === "string" ? { persona: s.persona } : {}),
                    ...(visibleOpening !== undefined ? { opening: visibleOpening } : {}),
                    projectRoot: rawProjectRoot,
                    projectLabel: rawProjectLabel,
                    reply: replyMeta,
                },
            },
        };
    };

    const includeSubagents = query.includeSubagents === true;
    const isHiddenSubagent = (parentSessionId: number | null, kind: string): boolean =>
        !includeSubagents && parentSessionId !== null && kind === "work";

    const unarchivedSessions =
        archiveFilter === "only"
            ? []
            : overview.sessions
                  .filter((s) => {
                      if (!wsById.has(s.workspaceId) || !canViewSession(s.workspaceId, s.id)) return false;
                      if (isHiddenSubagent(s.parentSessionId, s.kind)) return false;
                      if (!query.cwd) return true;
                      const ws = wsById.get(s.workspaceId);
                      return ws?.projectRoot === query.cwd;
                  })
                  .map((s) => mapSession(s, false));

    let archivedSessions: SessionInfo[] = [];
    if (archiveFilter === "include" || archiveFilter === "only") {
        const targetWsIds = resolvedWorkspaceId !== undefined ? [resolvedWorkspaceId] : [...wsById.keys()];
        const perWs = await Promise.all(
            targetWsIds.map(async (wsId) => {
                const ws = wsById.get(wsId);
                if (query.cwd && ws?.projectRoot !== query.cwd) return [];
                const [rows, allWsRows] = await Promise.all([
                    seam.listSessions(wsId, { archived: true }),
                    seam.listSessions(wsId),
                ]);
                const byId = new Map(allWsRows.map((row) => [row.id, row]));
                return rows
                    .filter(
                        (r) =>
                            r.archivedAt !== null &&
                            !isHiddenSubagent(r.parentSessionId, r.kind) &&
                            canViewSession(wsId, r.id, r.capabilityScope ?? null),
                    )
                    .map((r) => {
                        const parentRow = r.parentSessionId !== null ? byId.get(r.parentSessionId) : undefined;
                        return mapSession(
                            {
                                workspaceId: wsId,
                                id: r.id,
                                name: r.name,
                                parentSessionId: r.parentSessionId,
                                parentName:
                                    r.parentSessionId === null
                                        ? null
                                        : (parentRow?.name ?? "_plurnk"),
                                parentOrigin:
                                    r.parentSessionId === null
                                        ? null
                                        : (parentRow?.origin ?? "_plurnk"),
                                kind: r.kind,
                                lifecycle: r.lifecycle,
                                gates: 0,
                                ...(typeof r.title === "string" ? { title: r.title } : {}),
                                ...(typeof r.persona === "string" ? { persona: r.persona } : {}),
                                reply: null,
                            },
                            true,
                        );
                    });
            }),
        );
        archivedSessions = perWs.flat();
    }

    const sessions = [...unarchivedSessions, ...archivedSessions].slice(0, effectiveLimit);

    const recentSessions =
        recentOverview !== null
            ? recentOverview.sessions
                  .filter((s) => wsById.has(s.workspaceId) && canViewSession(s.workspaceId, s.id))
                  .map((s) => mapSession(s, false))
            : undefined;

    const allowedSessionIds = new Set(
        overview.sessions
            .filter((s) => wsById.has(s.workspaceId) && canViewSession(s.workspaceId, s.id))
            .map((s) => s.id),
    );
    return {
        sessions,
        _meta: {
            plurnk: {
                scope: resolvedWorkspaceId !== undefined ? { workspaceId: resolvedWorkspaceId } : null,
                workspaces: [...wsById.values()],
                proposals: fullGlobalAuthority
                    ? overview.proposals
                    : overview.proposals.filter(
                          (p) =>
                              allowedSessionIds.has(p.sessionId) &&
                              !isolatedActorBySessionId.has(p.sessionId),
                      ),
                interactions: fullGlobalAuthority
                    ? overview.interactions
                    : overview.interactions.filter((i) => {
                          if (!allowedSessionIds.has(i.sessionId)) return false;
                          const isolatedId = isolatedActorBySessionId.get(i.sessionId);
                          return isolatedId === undefined || i.targetActor?.id === isolatedId;
                      }),
                omitted: overview.omitted,
                ...(recentSessions !== undefined && recentOverview !== null
                    ? {
                          recent: recentSessions,
                          recentOmitted: recentOverview.omitted,
                      }
                    : {}),
            },
        },
    };
};
