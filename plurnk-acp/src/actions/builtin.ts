// {§acp-action-binding} {§acp-daemon-client} Built-in `_plurnk/action` domain handlers and target resolution.

import { RequestError, type SessionUpdate } from "@agentclientprotocol/sdk/experimental/v2/unstable";
import {
    Problems,
    Validator,
    actorsMatch,
    createInsufficientScopeRefusal,
    deriveWorkspaceSessionCapabilityScope,
    effectiveWorkspaceEntryAccess,
    effectiveWorkspaceFileAccess,
    evaluatePrincipalCapabilities,
    excerptOf,
    formatExteriorActorInput,
    hasWorkspaceParticipantAccess,
    hasWorkspaceSessionAccess,
    isDefaultExteriorActor,
    isExecution,
    isRecord,
    isSafeInteger,
    isSessionCapabilitySubset,
    isWorkspaceFullAuthority,
    lifecycleOfLoopStatus,
    parseExteriorActor,
    projectPersonaProfile,
    requiredWorkspaceCapabilityForFileAction,
    resolveExecutionStreamTarget,
    satisfiesCapabilityScope,
    sessionAllowsEntries,
    summarizeExecutionChannels,
    type ExteriorActorInput,
    type LogEntryWire,
    type ModelCatalogQuery,
    type PlurnkStatement,
    type SessionCapabilityScope,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { PlurnkParser } from "@plurnk/plurnk-parser";
import type { ActorDirectory } from "../actors.ts";
import type { PlurnkActionCallbacks } from "../actions.ts";
import SessionTranslator from "../SessionTranslator.ts";
import { resolveModuleOptions } from "../config.ts";
import { readAllLogEntries } from "../log-entry-projection.ts";
import {
    assertPeerSessionCeiling,
    assertPeerWorkspaceCeiling,
    assertPeerWorkspaceFullAuthority,
    canPeerDelegateInWorkspace,
    evaluatePeerCapabilities,
    formatSessionId,
    parseRequestedSessionScope,
    parseSessionId,
    resolveCallerIdentity,
    resolveWorkspace,
    throwAcpInsufficientScope,
    throwSessionNotFound,
    toRequestError,
    workspaceScopeTarget,
    type AcpPeer,
} from "../sessions.ts";
import { buildDiscovery, BUILTIN_ACTIONS } from "./schemas.ts";

const admitWorkspaceParticipantViewer = async (args: {
    readonly seam: ApplicationPort;
    readonly wsTarget: ReturnType<typeof workspaceScopeTarget>;
    readonly workspaceId: number;
    readonly verifiedScopes: readonly string[] | undefined;
    readonly verifiedSubject: string | null;
    readonly verifiedHandle: string | undefined;
    readonly verifiedName: string | undefined;
    readonly verifiedPicture: string | undefined;
    readonly verifiedLocale: string | undefined;
    readonly verifiedZoneinfo: string | undefined;
    readonly delegationEnabled: boolean;
    readonly delegatedActor: ExteriorActorInput | undefined;
    readonly actorDirectory: ActorDirectory | undefined;
}): Promise<{
    readonly callerActorId: string;
    readonly isStewardViewer: boolean;
}> => {
    const caps = evaluatePeerCapabilities(args.seam, args.verifiedScopes);
    if (!hasWorkspaceParticipantAccess(caps, args.wsTarget)) {
        throwAcpInsufficientScope([
            `acp:${args.workspaceId}`,
            `session:${args.workspaceId}`,
            `actor:${args.workspaceId}`,
        ]);
    }
    const callerIdentity = resolveCallerIdentity(
        args.seam,
        {
            subject: args.verifiedSubject,
            handle: args.verifiedHandle,
            name: args.verifiedName,
            picture: args.verifiedPicture,
            locale: args.verifiedLocale,
            zoneinfo: args.verifiedZoneinfo,
            canDelegateActor: args.delegationEnabled,
            scopes: args.verifiedScopes,
            wsTarget: args.wsTarget,
        },
        args.delegatedActor,
    );
    if (args.delegatedActor !== undefined && isDefaultExteriorActor(callerIdentity.principalId)) {
        const problem = Problems.create(
            "acp",
            "actor-invalid",
            400,
            `Delegated actor '${callerIdentity.principalId}' must be a non-default exterior actor.`,
            { retryable: false },
        );
        throw new RequestError(-32602, problem.detail, { ...problem, problem });
    }
    const isStewardViewer = isWorkspaceFullAuthority(caps, args.wsTarget) && args.delegatedActor === undefined;
    if (args.actorDirectory !== undefined) {
        await args.actorDirectory.assertActorRosterAdmitted({
            workspaceId: args.workspaceId,
            actorId: callerIdentity.principalId,
            isFullWorkspaceAuthority: isStewardViewer,
            isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
        });
        if (args.delegatedActor !== undefined && callerIdentity.claims !== undefined) {
            await args.actorDirectory.autoUpsertActorClaims(args.workspaceId, callerIdentity.claims);
        }
    }
    return {
        callerActorId: callerIdentity.principalId,
        isStewardViewer,
    };
};

export const resolveActionTarget = async (
    seam: ApplicationPort,
    rawParams: Record<string, unknown>,
    params: Record<string, unknown>,
    createWorkspace = false,
): Promise<{
    readonly workspaceId: number;
    readonly workspaceName: string;
    readonly sessionName: string;
    readonly sessionId: number;
    readonly hasSession: boolean;
    readonly sessionCapabilityScope: SessionCapabilityScope;
}> => {
    const sessionHint = typeof rawParams.sessionId === "string"
        ? rawParams.sessionId
        : typeof params.sessionId === "string"
          ? params.sessionId
          : undefined;
    const parsedSession = sessionHint !== undefined ? parseSessionId(sessionHint) : null;
    const explicitWsId = typeof rawParams.workspaceId === "number"
        ? rawParams.workspaceId
        : typeof params.workspaceId === "number"
          ? params.workspaceId
          : parsedSession?.workspaceId;
    const workspaceHint = typeof rawParams.workspace === "string"
        ? rawParams.workspace
        : typeof params.workspace === "string"
          ? params.workspace
          : parsedSession?.workspaceName;
    const cwdHint = typeof rawParams.cwd === "string"
        ? rawParams.cwd
        : typeof params.cwd === "string"
          ? params.cwd
          : undefined;
    const explicitProjectRoot = rawParams.projectRoot === null || typeof rawParams.projectRoot === "string"
        ? rawParams.projectRoot
        : params.projectRoot === null || typeof params.projectRoot === "string"
          ? params.projectRoot
          : undefined;
    const ws = await resolveWorkspace(
        seam,
        cwdHint,
        explicitWsId,
        workspaceHint,
        createWorkspace,
        explicitProjectRoot,
    );
    const explicitSessionName = typeof rawParams.session === "string"
        ? rawParams.session
        : typeof params.session === "string"
          ? params.session
          : parsedSession?.sessionName;
    let session = explicitSessionName !== undefined
        ? await seam.readSession({ workspaceId: ws.workspaceId, identity: { name: explicitSessionName } })
        : null;
    if (session === null && sessionHint !== undefined && parsedSession === null) {
        const ref = await seam.readSessionReference({ namespace: "acp", reference: sessionHint });
        if (ref !== null && ref.workspaceId === ws.workspaceId) {
            session = await seam.readSession({ workspaceId: ws.workspaceId, identity: { id: ref.sessionId } });
        } else {
            session = await seam.readSession({ workspaceId: ws.workspaceId, identity: { name: sessionHint } });
        }
    }
    if (session === null && explicitSessionName === undefined) {
        session = await seam.readSession({ workspaceId: ws.workspaceId, identity: { name: "session1" } });
    }
    const sessionName = session?.name ?? explicitSessionName ?? sessionHint ?? "session1";
    return {
        workspaceId: ws.workspaceId,
        workspaceName: ws.workspaceName,
        sessionName,
        sessionId: session?.id ?? 1,
        hasSession: session !== null,
        sessionCapabilityScope: session?.capabilityScope ?? null,
    };
};

const resolveOptionalModelsWorkspace = async (
    seam: ApplicationPort,
    params: Record<string, unknown>,
    peer: AcpPeer | undefined,
    verifiedScopes: readonly string[] | undefined,
    requireGlobalAcpWhenUnscoped: boolean,
): Promise<number | undefined> => {
    const peerCaps = evaluatePeerCapabilities(seam, verifiedScopes);
    const explicitWsId = typeof params.workspaceId === "number" ? params.workspaceId : undefined;
    const workspaceHint = typeof params.workspace === "string" && params.workspace.trim().length > 0
        ? params.workspace.trim()
        : undefined;
    if (explicitWsId !== undefined || workspaceHint !== undefined) {
        const ws = await resolveWorkspace(seam, undefined, explicitWsId, workspaceHint, false);
        assertPeerWorkspaceCeiling(
            seam,
            verifiedScopes,
            workspaceScopeTarget(ws.workspaceId, ws.workspaceName),
        );
        return ws.workspaceId;
    }
    if (!peerCaps.acp && !peerCaps.fullAuthority && !peerCaps.sessionAll) {
        if (requireGlobalAcpWhenUnscoped) {
            throwAcpInsufficientScope(["acp"]);
        }
        const firstBound = [...(peer?.sessions.values() ?? [])][0];
        if (firstBound !== undefined) {
            assertPeerWorkspaceCeiling(
                seam,
                verifiedScopes,
                workspaceScopeTarget(firstBound.workspaceId, firstBound.workspaceName),
            );
            return firstBound.workspaceId;
        }
        throwAcpInsufficientScope(["acp", "session"]);
    }
    return undefined;
};

export const dispatchBuiltinAction = async (args: {
    readonly seam: ApplicationPort;
    readonly origin: string;
    readonly kind: string;
    readonly rawParams: Record<string, unknown>;
    readonly params: Record<string, unknown>;
    readonly sessionHint: string | undefined;
    readonly peer: AcpPeer | undefined;
    readonly notifyPeerSession: (peer: AcpPeer, sessionId: string, update: SessionUpdate) => void;
    readonly callbacks: PlurnkActionCallbacks | undefined;
    readonly callerActor: string;
    readonly verifiedSubject: string | null;
    readonly verifiedHandle: string | undefined;
    readonly verifiedName: string | undefined;
    readonly verifiedPicture?: string;
    readonly verifiedLocale?: string;
    readonly verifiedZoneinfo?: string;
    readonly delegationEnabled: boolean;
    readonly delegatedActor?: ExteriorActorInput;
    readonly verifiedScopes?: readonly string[];
    readonly actorDirectory?: ActorDirectory;
    readonly peers?: Iterable<AcpPeer>;
}): Promise<{ readonly handled: true; readonly result: unknown } | { readonly handled: false }> => {
    const {
        seam,
        origin,
        kind,
        rawParams,
        params,
        sessionHint,
        peer,
        notifyPeerSession,
        callbacks,
        callerActor,
        verifiedSubject,
        verifiedHandle,
        verifiedName,
        verifiedPicture,
        verifiedLocale,
        verifiedZoneinfo,
        delegationEnabled,
        delegatedActor,
        verifiedScopes,
        actorDirectory,
        peers,
    } = args;

    if (
        delegatedActor !== undefined &&
        Object.hasOwn(BUILTIN_ACTIONS, kind) &&
        kind !== "ping" &&
        kind !== "discover" &&
        kind !== "workspace.list" &&
        kind !== "workspace.actors.list"
    ) {
        const builtinTarget = await resolveActionTarget(seam, rawParams, params, false).catch(() => null);
        const wsTarget =
            builtinTarget !== null
                ? workspaceScopeTarget(builtinTarget.workspaceId, builtinTarget.workspaceName)
                : undefined;
        const resolved = resolveCallerIdentity(
            seam,
            {
                subject: verifiedSubject,
                handle: verifiedHandle,
                name: verifiedName,
                picture: verifiedPicture,
                locale: verifiedLocale,
                zoneinfo: verifiedZoneinfo,
                canDelegateActor: delegationEnabled,
                scopes: verifiedScopes,
                ...(wsTarget !== undefined ? { wsTarget } : {}),
            },
            delegatedActor,
        );
        const problem = Problems.create(
            "acp",
            "actor-not-authorized",
            403,
            `Actor '${resolved.principalId}' is not authorized to invoke action '${kind}'.`,
            { retryable: false },
        );
        throw new RequestError(-32000, problem.detail, { ...problem, problem });
    }

    if (kind === "ping") {
        return { handled: true, result: {} };
    }

    if (kind === "discover") {
        const noticeSessionId = sessionHint ?? [...(peer?.sessions.values() ?? [])][0]?.acpSessionId;
        const isOperatorPeer = verifiedSubject === null || verifiedSubject === undefined || isDefaultExteriorActor(verifiedSubject);
        if (isOperatorPeer && peer !== undefined && peer.client !== null && noticeSessionId !== undefined) {
            const tempTranslator = new SessionTranslator({
                acpSessionId: noticeSessionId,
                workspaceId: 1,
                sessionId: 1,
                origin,
            });
            for (const notice of seam.configurationNotices()) {
                for (const { update } of tempTranslator.notice(notice)) {
                    notifyPeerSession(peer, noticeSessionId, update);
                }
            }
        }
        return { handled: true, result: await buildDiscovery(seam) };
    }

    if (kind === "workspace.create") {
        let config: Record<string, string | { readonly value: string; readonly secret?: boolean }> | undefined;
        if (isRecord(params.config)) {
            config = {};
            for (const [key, value] of Object.entries(params.config)) {
                if (typeof value === "string") {
                    config[key] = value;
                } else if (isRecord(value) && typeof value.value === "string") {
                    config[key] = {
                        value: value.value,
                        ...(typeof value.secret === "boolean" ? { secret: value.secret } : {}),
                    };
                }
            }
        }
        return {
            handled: true,
            result: await seam.createWorkspace({
                ...(typeof params.name === "string" ? { name: params.name } : {}),
                ...(typeof params.projectRoot === "string" || params.projectRoot === null ? { projectRoot: params.projectRoot } : {}),
                ...(config !== undefined ? { config } : {}),
                ...(typeof params.client === "string" ? { client: params.client } : {}),
            }),
        };
    }

    if (kind === "workspace.attach") {
        const wsId = typeof params.id === "number"
            ? params.id
            : typeof params.workspaceId === "number"
              ? params.workspaceId
              : undefined;
        const attached = await seam.attachWorkspace(
            wsId !== undefined
                ? { workspaceId: wsId }
                : typeof params.name === "string"
                  ? { name: params.name }
                  : { projectRoot: typeof params.projectRoot === "string" ? params.projectRoot : "" },
        );
        assertPeerWorkspaceCeiling(
            seam,
            verifiedScopes,
            workspaceScopeTarget(attached.workspaceId, attached.workspaceName),
        );
        return {
            handled: true,
            result: attached,
        };
    }

    if (kind === "models.list") {
        const workspaceId = await resolveOptionalModelsWorkspace(seam, params, peer, verifiedScopes, false);
        const availability =
            params.availability === "configured" || params.availability === "all"
                ? params.availability
                : params.all === true
                  ? ("all" as const)
                  : undefined;
        const sort =
            params.sort === "selector"
            || params.sort === "cost-asc"
            || params.sort === "cost-desc"
            || params.sort === "context-desc"
                ? params.sort
                : undefined;
        const query: ModelCatalogQuery = {
            ...(typeof params.search === "string" ? { search: params.search } : {}),
            ...(typeof params.provider === "string" ? { provider: params.provider } : {}),
            ...(availability !== undefined ? { availability } : {}),
            ...(typeof params.minInputPer1M === "number" ? { minInputPer1M: params.minInputPer1M } : {}),
            ...(typeof params.maxInputPer1M === "number" ? { maxInputPer1M: params.maxInputPer1M } : {}),
            ...(sort !== undefined ? { sort } : {}),
            ...(typeof params.offset === "number" ? { offset: params.offset } : {}),
            ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
        };
        return {
            handled: true,
            result: await seam.listModels(
                query,
                workspaceId === undefined ? undefined : { workspaceId },
            ),
        };
    }

    if (kind === "models.providers") {
        if (typeof seam.listModelProviders !== "function") {
            throw RequestError.internalError({ detail: "models.providers is not supported by this daemon." });
        }
        const workspaceId = await resolveOptionalModelsWorkspace(seam, params, peer, verifiedScopes, true);
        return {
            handled: true,
            result: await seam.listModelProviders(
                workspaceId === undefined ? undefined : { workspaceId },
            ),
        };
    }

    if (kind === "service.quiescence") {
        if (typeof seam.quiescence !== "function") {
            throw RequestError.internalError({ detail: "service.quiescence is not supported by this daemon." });
        }
        const invoke = () => seam.quiescence!();
        return {
            handled: true,
            result: callbacks?.withQuiescenceProbe !== undefined
                ? await callbacks.withQuiescenceProbe(invoke)
                : await invoke(),
        };
    }

    if (kind === "service.storage.status") {
        if (typeof seam.storageStatus !== "function") {
            throw RequestError.internalError({ detail: "service.storage.status is not supported by this daemon." });
        }
        let workspaceId: number | undefined;
        if (typeof params.workspaceId === "number") {
            workspaceId = params.workspaceId;
        } else if (typeof params.workspace === "string" && params.workspace.trim().length > 0) {
            const resolved = await resolveWorkspace(seam, undefined, undefined, params.workspace, false);
            workspaceId = resolved.workspaceId;
        }
        return {
            handled: true,
            result: await seam.storageStatus({
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(typeof params.refresh === "boolean" ? { refresh: params.refresh } : {}),
                readOnly: true,
            }),
        };
    }

    if (kind === "service.storage.reclaim") {
        if (typeof seam.reclaimStorage !== "function") {
            throw RequestError.internalError({ detail: "service.storage.reclaim is not supported by this daemon." });
        }
        return { handled: true, result: await seam.reclaimStorage() };
    }

    if (kind === "service.usage.status") {
        if (typeof seam.usageStatus !== "function") {
            throw RequestError.internalError({ detail: "service.usage.status is not supported by this daemon." });
        }
        let workspaceId: number | undefined;
        if (typeof params.workspaceId === "number") {
            workspaceId = params.workspaceId;
        } else if (typeof params.workspace === "string" && params.workspace.trim().length > 0) {
            const resolved = await resolveWorkspace(seam, undefined, undefined, params.workspace, false);
            workspaceId = resolved.workspaceId;
        }
        return {
            handled: true,
            result: await seam.usageStatus({
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(typeof params.days === "number" ? { days: params.days } : {}),
                ...(typeof params.timeZone === "string" && params.timeZone.trim().length > 0 ? { timeZone: params.timeZone.trim() } : {}),
            }),
        };
    }

    if (kind === "service.update") {
        if (typeof seam.updateService !== "function") {
            throw RequestError.internalError({ detail: "service.update is not supported by this daemon." });
        }
        try {
            return { handled: true, result: await seam.updateService() };
        } catch (err) {
            throw toRequestError(err);
        }
    }

    if (kind === "workspace.list") {
        const archived =
            typeof params.archived === "boolean"
                ? params.archived
                : params.includeArchived === true
                  ? undefined
                  : false;
        const workspaces = await seam.listWorkspaces({
            ...(archived !== undefined ? { archived } : {}),
            ...(verifiedScopes !== undefined ? { scopes: verifiedScopes } : {}),
        });
        return { handled: true, result: { workspaces } };
    }

    if (kind === "workspace.sessions") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const { ceiling } = assertPeerWorkspaceCeiling(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        const archived =
            typeof params.archived === "boolean"
                ? params.archived
                : params.includeArchived === true
                  ? undefined
                  : false;
        const rawSessions = await seam.listSessions(target.workspaceId, {
            ...(archived !== undefined ? { archived } : {}),
        });
        const sessions =
            ceiling === null
                ? rawSessions
                : rawSessions.filter((s) => isSessionCapabilitySubset(s.capabilityScope ?? null, ceiling));
        return { handled: true, result: { sessions } };
    }

    if (kind === "workspace.rename") {
        const fromHint = typeof params.from === "string" ? params.from : undefined;
        const target = await resolveActionTarget(
            seam,
            fromHint ? { ...rawParams, workspace: fromHint } : rawParams,
            params,
            false,
        );
        assertPeerWorkspaceFullAuthority(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        const nextName = typeof params.name === "string" ? params.name : typeof params.to === "string" ? params.to : "";
        const renamed = await seam.renameWorkspace(target.workspaceId, nextName);
        callbacks?.onWorkspaceRenamed?.(renamed.id, renamed.name);
        return { handled: true, result: renamed };
    }

    if (kind === "workspace.archive") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        assertPeerWorkspaceFullAuthority(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        const archived = typeof params.archived === "boolean" ? params.archived : true;
        return {
            handled: true,
            result: await seam.setWorkspaceArchived({
                workspaceId: target.workspaceId,
                archived,
            }),
        };
    }

    if (kind === "workspace.delete") {
        if (typeof seam.deleteWorkspace !== "function") {
            throw RequestError.internalError({ detail: "workspace.delete is not supported by this daemon." });
        }
        const target = await resolveActionTarget(seam, rawParams, params, false);
        assertPeerWorkspaceFullAuthority(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        return {
            handled: true,
            result: await seam.deleteWorkspace({
                workspaceId: target.workspaceId,
                ...(typeof params.deleteFiles === "boolean" ? { deleteFiles: params.deleteFiles } : {}),
            }),
        };
    }

    if (kind === "workspace.share") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        assertPeerWorkspaceFullAuthority(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        const rawFormat = typeof params.format === "string" ? params.format : undefined;
        const normalizedFormat =
            rawFormat === "digest"
                ? "digest-tar"
                : rawFormat === "sqlite" || rawFormat === "digest-tar" || rawFormat === "atif"
                  ? rawFormat
                  : undefined;
        if (normalizedFormat === "sqlite") {
            const peerCaps = evaluatePeerCapabilities(seam, verifiedScopes);
            if (!peerCaps.acp && !peerCaps.fullAuthority) {
                throwAcpInsufficientScope(["acp"]);
            }
        }
        const explicitFolder = typeof params.folder === "string" ? params.folder : undefined;
        return {
            handled: true,
            result: await seam.shareWorkspace({
                workspaceId: target.workspaceId,
                folder: explicitFolder ?? "",
                ...(explicitFolder !== undefined ? {} : { defaultFolder: true }),
                ...(normalizedFormat !== undefined ? { format: normalizedFormat } : {}),
            }),
        };
    }

    if (
        kind === "workspace.files.list" ||
        kind === "workspace.files.read" ||
        kind === "workspace.files.write" ||
        kind === "workspace.files.move" ||
        kind === "workspace.files.delete"
    ) {
        const evaluated = evaluatePrincipalCapabilities(verifiedScopes, {
            scopesSupported: seam.credentials.face()?.scopesSupported,
        });
        if (!evaluated.ok) {
            throw toRequestError({
                problem: createInsufficientScopeRefusal({
                    domain: "acp",
                    codePrefix: "acp",
                    requiredScopes: evaluated.requiredScopes,
                }).problem,
            });
        }
        const fullAuthority = evaluated.capabilities.acp || evaluated.capabilities.fullAuthority;
        let workspaceId: number;
        let isWsFullAuth = fullAuthority;
        if (fullAuthority) {
            const target = await resolveActionTarget(seam, rawParams, params, false);
            workspaceId = target.workspaceId;
        } else {
            const granted = await seam.listWorkspaces({ scopes: verifiedScopes });
            const targetSessionHint = typeof rawParams.sessionId === "string"
                ? rawParams.sessionId
                : typeof params.sessionId === "string"
                  ? params.sessionId
                  : undefined;
            const parsedSession = targetSessionHint !== undefined ? parseSessionId(targetSessionHint) : null;
            const explicitWsId = typeof rawParams.workspaceId === "number"
                ? rawParams.workspaceId
                : typeof params.workspaceId === "number"
                  ? params.workspaceId
                  : parsedSession?.workspaceId;
            const workspaceHint = typeof rawParams.workspace === "string"
                ? rawParams.workspace
                : typeof params.workspace === "string"
                  ? params.workspace
                  : parsedSession?.workspaceName;
            const cwdHint = typeof rawParams.cwd === "string"
                ? rawParams.cwd
                : typeof params.cwd === "string"
                  ? params.cwd
                  : undefined;
            const matched = explicitWsId !== undefined
                ? granted.find((w) => w.id === explicitWsId)
                : workspaceHint !== undefined && workspaceHint.length > 0
                  ? granted.find((w) => w.name === workspaceHint)
                  : cwdHint !== undefined && cwdHint.length > 0 && cwdHint !== "/"
                    ? granted.find((w) => w.projectRoot === cwdHint)
                    : granted.find((w) => w.name === "default");
            if (matched === undefined) {
                throw toRequestError({
                    problem: Problems.create(
                        "core",
                        "workspace-not-found",
                        404,
                        explicitWsId !== undefined
                            ? `Workspace ${explicitWsId} does not exist.`
                            : `Workspace ${JSON.stringify(workspaceHint ?? cwdHint ?? "default")} does not exist.`,
                        { code: "core/workspace-not-found" },
                    ),
                });
            }
            workspaceId = matched.id;
            const matchedTarget = workspaceScopeTarget(matched.id, matched.name);
            isWsFullAuth = isWorkspaceFullAuthority(evaluated.capabilities, matchedTarget);
            const requiredCap = requiredWorkspaceCapabilityForFileAction(kind);
            if (
                requiredCap !== null &&
                !satisfiesCapabilityScope(evaluated.capabilities, `${requiredCap}:${workspaceId}`, granted)
            ) {
                if (
                    requiredCap === "files:read" &&
                    !hasWorkspaceSessionAccess(
                        evaluated.capabilities,
                        workspaceScopeTarget(matched.id, matched.name),
                    )
                ) {
                    throw toRequestError({
                        problem: Problems.create(
                            "core",
                            "workspace-not-found",
                            404,
                            `Workspace ${workspaceId} does not exist.`,
                            { code: "core/workspace-not-found" },
                        ),
                    });
                }
                throw toRequestError({
                    problem: createInsufficientScopeRefusal({
                        domain: "acp",
                        codePrefix: "acp",
                        requiredScopes: [`${requiredCap}:${workspaceId}`],
                    }).problem,
                });
            }
        }
        const fileActor = verifiedHandle ?? verifiedName;
        const actorExt = fileActor !== undefined && fileActor.length > 0 ? { actor: fileActor } : {};

        if (kind === "workspace.files.list") {
            if (typeof seam.listWorkspaceFiles !== "function") {
                throw RequestError.internalError({ detail: "workspace.files.list is not supported by this daemon." });
            }
            return {
                handled: true,
                result: await seam.listWorkspaceFiles({
                    workspaceId,
                    ...(typeof params.prefix === "string" ? { prefix: params.prefix } : {}),
                    ...(typeof params.query === "string" ? { query: params.query } : {}),
                    ...(typeof params.offset === "number" ? { offset: params.offset } : {}),
                    ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
                    isFullWorkspaceAuthority: isWsFullAuth,
                }),
            };
        }

        if (kind === "workspace.files.read") {
            if (typeof seam.readWorkspaceFile !== "function") {
                throw RequestError.internalError({ detail: "workspace.files.read is not supported by this daemon." });
            }
            const readRes = await seam.readWorkspaceFile({
                workspaceId,
                path: typeof params.path === "string" ? params.path : "",
                isFullWorkspaceAuthority: isWsFullAuth,
            });
            return {
                handled: true,
                result: {
                    ...readRes,
                    live: readRes.writable && typeof seam.openWorkspaceFileLiveSession === "function",
                },
            };
        }

        if (kind === "workspace.files.write") {
            if (typeof seam.writeWorkspaceFile !== "function") {
                throw RequestError.internalError({ detail: "workspace.files.write is not supported by this daemon." });
            }
            const isDirectory = params.directory === true;
            if (!isDirectory && typeof params.content !== "string") {
                const problem = Problems.create(
                    "acp",
                    "arguments-invalid",
                    400,
                    "Action 'workspace.files.write' rejected parameters. Property 'content' is required unless 'directory' is true.",
                    { retryable: false },
                );
                throw new RequestError(-32602, problem.detail, { ...problem, problem });
            }
            const expectedRevision = isRecord(params.expectedRevision)
                ? Validator.assertWorkspaceFileRevision(params.expectedRevision)
                : undefined;
            return {
                handled: true,
                result: await seam.writeWorkspaceFile({
                    workspaceId,
                    path: typeof params.path === "string" ? params.path : "",
                    content: typeof params.content === "string" ? params.content : "",
                    ...(typeof params.directory === "boolean" ? { directory: params.directory } : {}),
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    ...(typeof params.createOnly === "boolean" ? { createOnly: params.createOnly } : {}),
                    isFullWorkspaceAuthority: isWsFullAuth,
                    ...actorExt,
                }),
            };
        }

        if (kind === "workspace.files.move") {
            if (typeof seam.moveWorkspaceFile !== "function") {
                throw RequestError.internalError({ detail: "workspace.files.move is not supported by this daemon." });
            }
            const expectedRevision = isRecord(params.expectedRevision)
                ? Validator.assertWorkspaceFileRevision(params.expectedRevision)
                : undefined;
            return {
                handled: true,
                result: await seam.moveWorkspaceFile({
                    workspaceId,
                    from: typeof params.from === "string" ? params.from : "",
                    to: typeof params.to === "string" ? params.to : "",
                    ...(expectedRevision === undefined ? {} : { expectedRevision }),
                    isFullWorkspaceAuthority: isWsFullAuth,
                    ...actorExt,
                }),
            };
        }

        if (typeof seam.deleteWorkspaceFile !== "function") {
            throw RequestError.internalError({ detail: "workspace.files.delete is not supported by this daemon." });
        }
        const expectedRevision = isRecord(params.expectedRevision)
            ? Validator.assertWorkspaceFileRevision(params.expectedRevision)
            : undefined;
        return {
            handled: true,
            result: await seam.deleteWorkspaceFile({
                workspaceId,
                path: typeof params.path === "string" ? params.path : "",
                ...(expectedRevision === undefined ? {} : { expectedRevision }),
                isFullWorkspaceAuthority: isWsFullAuth,
                ...actorExt,
            }),
        };
    }

    if (kind === "workspace.prompts") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        assertPeerWorkspaceCeiling(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        const prompts = await seam.listPrompts(
            target.workspaceId,
            typeof params.limit === "number" ? params.limit : undefined,
            typeof params.sessionId === "number" ? params.sessionId : undefined,
        );
        return { handled: true, result: { prompts } };
    }

    if (
        kind === "workspace.actors.list" ||
        kind === "workspace.actors.set" ||
        kind === "workspace.actors.remove"
    ) {
        if (actorDirectory === undefined) {
            throw RequestError.internalError({ detail: "Workspace actor directory is unavailable." });
        }
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        if (kind === "workspace.actors.list") {
            const viewer = await admitWorkspaceParticipantViewer({
                seam,
                wsTarget,
                workspaceId: target.workspaceId,
                verifiedScopes,
                verifiedSubject,
                verifiedHandle,
                verifiedName,
                verifiedPicture,
                verifiedLocale,
                verifiedZoneinfo,
                delegationEnabled,
                delegatedActor,
                actorDirectory,
            });
            return {
                handled: true,
                result: await actorDirectory.listActorsForViewer(
                    target.workspaceId,
                    {
                        isSteward: viewer.isStewardViewer,
                        callerActorId: viewer.callerActorId,
                    },
                    { includeInactive: params.includeInactive === true },
                ),
            };
        }
        assertPeerWorkspaceFullAuthority(seam, verifiedScopes, wsTarget);
        if (kind === "workspace.actors.set") {
            const actor = await actorDirectory.setActor(target.workspaceId, params.actor, {
                merge: params.merge === true,
            });
            return { handled: true, result: { actor } };
        }
        const removed = await actorDirectory.removeActor(
            target.workspaceId,
            typeof params.id === "string" ? params.id : "",
        );
        return { handled: true, result: removed };
    }

    if (kind === "workspace.personas.profiles") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        await admitWorkspaceParticipantViewer({
            seam,
            wsTarget,
            workspaceId: target.workspaceId,
            verifiedScopes,
            verifiedSubject,
            verifiedHandle,
            verifiedName,
            verifiedPicture,
            verifiedLocale,
            verifiedZoneinfo,
            delegationEnabled,
            delegatedActor,
            actorDirectory,
        });
        const listed = await (seam.listPersonas?.({ workspaceId: target.workspaceId }) ?? Promise.resolve([]));
        return {
            handled: true,
            result: {
                personas: listed.map(projectPersonaProfile),
            },
        };
    }

    if (kind === "session.capability.attenuate") {
        if (typeof seam.attenuateSessionCapabilityScope !== "function") {
            throw RequestError.internalError({ detail: "session.capability.attenuate is not supported by this daemon." });
        }
        const target = await resolveActionTarget(seam, rawParams, params, false);
        if (!target.hasSession) {
            return throwSessionNotFound(target.sessionName);
        }
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        const { ceiling } = assertPeerSessionCeiling(
            seam,
            verifiedScopes,
            wsTarget,
            target.sessionCapabilityScope,
            target.sessionName,
        );
        const rawScopes = Array.isArray(params.scopes)
            ? params.scopes.filter((s): s is string => typeof s === "string")
            : [];
        const requestedScope = parseRequestedSessionScope(rawScopes, ceiling, target.workspaceId);
        if (!isSessionCapabilitySubset(requestedScope, target.sessionCapabilityScope)) {
            throwAcpInsufficientScope(
                [`acp:${target.workspaceId}`],
                `Requested scopes cannot widen session '${target.sessionName}' beyond its current capability scope.`,
            );
        }
        const attenuated = await seam.attenuateSessionCapabilityScope({
            workspaceId: target.workspaceId,
            sessionId: target.sessionId,
            capabilityScope: requestedScope,
        });
        for (const p of peers ?? (peer !== undefined ? [peer] : [])) {
            for (const s of p.sessions.values()) {
                if (s.workspaceId === target.workspaceId && s.sessionId === target.sessionId) {
                    s.capabilityScope = attenuated.capabilityScope;
                }
            }
        }
        return {
            handled: true,
            result: {
                workspaceId: target.workspaceId,
                sessionId: target.sessionId,
                capabilityScope: attenuated.capabilityScope,
            },
        };
    }

    if (kind === "session.loops") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        if (target.hasSession) {
            assertPeerSessionCeiling(seam, verifiedScopes, wsTarget, target.sessionCapabilityScope, target.sessionName);
        } else {
            assertPeerWorkspaceCeiling(seam, verifiedScopes, wsTarget);
        }
        const rawLoops = await seam.listSessionLoops({ workspaceId: target.workspaceId, sessionId: target.sessionId });
        const excerptChars = callbacks?.excerptChars ?? resolveModuleOptions().excerptChars;
        const items = rawLoops.map((loop) => {
            const { excerpt: opening, continued } = excerptOf(loop.prompt ?? "", excerptChars);
            return {
                id: loop.id,
                sequence: loop.sequence,
                status: loop.status,
                lifecycle: lifecycleOfLoopStatus(loop.status),
                source: loop.promptSource,
                opening,
                continued,
                claimedAt: loop.claimedAt,
                terminatedAt: loop.terminatedAt,
            };
        });
        if (typeof params.loopSeq === "number" && isSafeInteger(params.loopSeq) && params.loopSeq > 0) {
            const [entries, streams] = await Promise.all([
                readAllLogEntries(seam, {
                    workspaceId: target.workspaceId,
                    sessionId: target.sessionId,
                    loopSeq: params.loopSeq,
                }),
                seam.readStreams({
                    workspaceId: target.workspaceId,
                    sessionId: target.sessionId,
                }),
            ]);
            const sorted = entries.toSorted((a, b) => a.id - b.id);
            const translator = new SessionTranslator({
                acpSessionId: formatSessionId(target.workspaceId, target.sessionName),
                workspaceId: target.workspaceId,
                sessionId: target.sessionId,
                sessionName: target.sessionName,
                origin,
                supportsRewind: peer?.supportsRewind === true,
            });
            const replayed = SessionTranslator.replay(translator, sorted, [], {
                exactLoopSeq: params.loopSeq,
                openStreamTargets: new Set(streams.map((s) => s.target)),
            });
            return { handled: true, result: { items, updates: replayed.map((r) => r.update) } };
        }
        return { handled: true, result: { items } };
    }

    if (kind === "log.read") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        if (target.hasSession) {
            assertPeerSessionCeiling(seam, verifiedScopes, wsTarget, target.sessionCapabilityScope, target.sessionName);
        } else {
            assertPeerWorkspaceCeiling(seam, verifiedScopes, wsTarget);
        }
        const entries = await seam.readLog({
            workspaceId: target.workspaceId,
            sessionId: target.sessionId,
            ...(typeof params.loopId === "number" ? { loopId: params.loopId } : {}),
            ...(typeof params.turnId === "number" ? { turnId: params.turnId } : {}),
            ...(typeof params.sinceId === "number" ? { sinceId: params.sinceId } : {}),
            ...(typeof params.beforeId === "number" ? { beforeId: params.beforeId } : {}),
            ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
            ...(typeof params.loopSeq === "number" ? { loopSeq: params.loopSeq } : {}),
            ...(typeof params.beforeLoopSeq === "number" ? { beforeLoopSeq: params.beforeLoopSeq } : {}),
            ...(typeof params.afterLoopSeq === "number" ? { afterLoopSeq: params.afterLoopSeq } : {}),
            ...(typeof params.lastLoops === "number" ? { lastLoops: params.lastLoops } : {}),
            ...(typeof params.turnSeq === "number" ? { turnSeq: params.turnSeq } : {}),
            ...(typeof params.sequence === "number" ? { sequence: params.sequence } : {}),
        });
        return { handled: true, result: { entries } };
    }

    if (kind === "entry.read") {
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        const { capabilities: peerCaps } = target.hasSession
            ? assertPeerSessionCeiling(seam, verifiedScopes, wsTarget, target.sessionCapabilityScope, target.sessionName)
            : (() => {
                  assertPeerWorkspaceFullAuthority(seam, verifiedScopes, wsTarget);
                  return { capabilities: evaluatePeerCapabilities(seam, verifiedScopes) };
              })();
        const callerIdentity = resolveCallerIdentity(seam, {
            subject: verifiedSubject,
            handle: verifiedHandle,
            name: verifiedName,
            picture: verifiedPicture,
            locale: verifiedLocale,
            zoneinfo: verifiedZoneinfo,
            canDelegateActor: delegationEnabled,
            scopes: verifiedScopes,
            wsTarget,
        });
        await seam.activateWorkspace?.({ workspaceId: target.workspaceId });
        const runRead = () =>
            seam.readEntry({
                workspaceId: target.workspaceId,
                ...(target.hasSession ? { sessionId: target.sessionId } : {}),
                target: typeof params.target === "string" ? params.target : "",
                ...(typeof params.channel === "string" ? { channel: params.channel } : {}),
                ...(typeof params.offset === "number" ? { offset: params.offset } : {}),
            });
        return {
            handled: true,
            result:
                actorDirectory !== undefined
                    ? await actorDirectory.withViewer(
                          {
                              isSteward: isWorkspaceFullAuthority(peerCaps, wsTarget),
                              callerActorId: callerIdentity.principalId,
                          },
                          runRead,
                      )
                    : await runRead(),
        };
    }

    if (kind === "entry.write" || kind === "entry.delete") {
        if (kind === "entry.write" && typeof seam.writeEntry !== "function") {
            throw RequestError.internalError({ detail: "entry.write is not supported by this daemon." });
        }
        if (kind === "entry.delete" && typeof seam.deleteEntry !== "function") {
            throw RequestError.internalError({ detail: "entry.delete is not supported by this daemon." });
        }
        const rawTarget = typeof params.target === "string" ? params.target : "";
        const trimmedTarget = rawTarget.trim();
        const isWorkspaceEntryTarget = trimmedTarget.startsWith("workspace://");
        const isSessionEntryTarget = trimmedTarget.startsWith("session://");
        const explicitSessionProvided =
            (typeof rawParams.sessionId === "string" && rawParams.sessionId.trim().length > 0) ||
            (typeof params.sessionId === "string" && params.sessionId.trim().length > 0) ||
            (typeof rawParams.sessionId === "number" && isSafeInteger(rawParams.sessionId)) ||
            (typeof params.sessionId === "number" && isSafeInteger(params.sessionId)) ||
            (typeof rawParams.session === "string" && rawParams.session.trim().length > 0) ||
            (typeof params.session === "string" && params.session.trim().length > 0);

        const caps = evaluatePeerCapabilities(seam, verifiedScopes);
        const fullAuthority = caps.acp || caps.fullAuthority;

        let workspaceId: number;
        let sessionId: number | undefined;

        if (fullAuthority) {
            const target = await resolveActionTarget(seam, rawParams, params, false);
            workspaceId = target.workspaceId;
            if (explicitSessionProvided && !target.hasSession) {
                throwSessionNotFound(target.sessionName);
            }
            if (kind === "entry.delete" && isSessionEntryTarget && !target.hasSession) {
                throw toRequestError({
                    problem: Problems.create(
                        "acp",
                        "session-required",
                        400,
                        "entry.delete on a session:// target requires a sessionId.",
                        { code: "acp/session-required", target: rawTarget, retryable: false },
                    ),
                });
            }
            sessionId = target.hasSession ? target.sessionId : undefined;
        } else {
            const granted = await seam.listWorkspaces({ scopes: verifiedScopes });
            const allWorkspaces = await seam.listWorkspaces();
            const grantedIds = new Set(granted.map((w) => w.id));
            const candidateWorkspaces = [...granted];
            for (const ws of allWorkspaces) {
                if (grantedIds.has(ws.id)) continue;
                const wsScope = workspaceScopeTarget(ws.id, ws.name);
                if (
                    hasWorkspaceParticipantAccess(caps, wsScope) ||
                    effectiveWorkspaceEntryAccess(caps, wsScope) !== "none" ||
                    (ws.projectRoot === null && effectiveWorkspaceFileAccess(caps, wsScope) !== "none")
                ) {
                    candidateWorkspaces.push(ws);
                }
            }
            const targetSessionHint =
                typeof rawParams.sessionId === "string"
                    ? rawParams.sessionId
                    : typeof params.sessionId === "string"
                      ? params.sessionId
                      : undefined;
            const parsedSession = targetSessionHint !== undefined ? parseSessionId(targetSessionHint) : null;
            const explicitWsId =
                typeof rawParams.workspaceId === "number"
                    ? rawParams.workspaceId
                    : typeof params.workspaceId === "number"
                      ? params.workspaceId
                      : parsedSession?.workspaceId;
            const workspaceHint =
                typeof rawParams.workspace === "string"
                    ? rawParams.workspace
                    : typeof params.workspace === "string"
                      ? params.workspace
                      : parsedSession?.workspaceName;
            const cwdHint =
                typeof rawParams.cwd === "string"
                    ? rawParams.cwd
                    : typeof params.cwd === "string"
                      ? params.cwd
                      : undefined;
            const matched =
                explicitWsId !== undefined
                    ? candidateWorkspaces.find((w) => w.id === explicitWsId)
                    : workspaceHint !== undefined && workspaceHint.length > 0
                      ? candidateWorkspaces.find((w) => w.name === workspaceHint)
                      : cwdHint !== undefined && cwdHint.length > 0 && cwdHint !== "/"
                        ? candidateWorkspaces.find((w) => w.projectRoot === cwdHint)
                        : candidateWorkspaces.find((w) => w.name === "default");
            if (matched === undefined) {
                throw toRequestError({
                    problem: Problems.create(
                        "core",
                        "workspace-not-found",
                        404,
                        explicitWsId !== undefined
                            ? `Workspace ${explicitWsId} does not exist.`
                            : `Workspace ${JSON.stringify(workspaceHint ?? cwdHint ?? "default")} does not exist.`,
                        { code: "core/workspace-not-found" },
                    ),
                });
            }
            workspaceId = matched.id;
            const wsTarget = workspaceScopeTarget(matched.id, matched.name);
            const wsFull = isWorkspaceFullAuthority(caps, wsTarget);
            const wsSession = hasWorkspaceSessionAccess(caps, wsTarget);
            const hasEntriesWrite =
                effectiveWorkspaceEntryAccess(caps, wsTarget) === "write" ||
                satisfiesCapabilityScope(caps, `entries:write:${workspaceId}`, granted);

            if (wsFull) {
                const target = await resolveActionTarget(
                    seam,
                    { ...rawParams, workspaceId },
                    { ...params, workspaceId },
                    false,
                );
                if (explicitSessionProvided && !target.hasSession) {
                    throwSessionNotFound(target.sessionName);
                }
                if (kind === "entry.delete" && isSessionEntryTarget && !target.hasSession) {
                    throw toRequestError({
                        problem: Problems.create(
                            "acp",
                            "session-required",
                            400,
                            "entry.delete on a session:// target requires a sessionId.",
                            { code: "acp/session-required", target: rawTarget, retryable: false },
                        ),
                    });
                }
                sessionId = target.hasSession ? target.sessionId : undefined;
            } else if (wsSession && (!isWorkspaceEntryTarget || !hasEntriesWrite || explicitSessionProvided)) {
                const target = await resolveActionTarget(
                    seam,
                    { ...rawParams, workspaceId },
                    { ...params, workspaceId },
                    false,
                );
                if (explicitSessionProvided && !target.hasSession) {
                    throwSessionNotFound(target.sessionName);
                }
                if (target.hasSession) {
                    assertPeerSessionCeiling(
                        seam,
                        verifiedScopes,
                        wsTarget,
                        target.sessionCapabilityScope,
                        target.sessionName,
                    );
                    if (isWorkspaceEntryTarget && !sessionAllowsEntries(target.sessionCapabilityScope, "write")) {
                        throwAcpInsufficientScope([`entries:write:${workspaceId}`]);
                    }
                    sessionId = target.sessionId;
                } else {
                    const derived = deriveWorkspaceSessionCapabilityScope(caps, wsTarget);
                    if (!derived.allowed) {
                        return throwAcpInsufficientScope([`acp:${workspaceId}`]);
                    }
                    if (isWorkspaceEntryTarget && !sessionAllowsEntries(derived.scope, "write")) {
                        return throwAcpInsufficientScope([`entries:write:${workspaceId}`]);
                    }
                    if (kind === "entry.delete" && isSessionEntryTarget) {
                        throw toRequestError({
                            problem: Problems.create(
                                "acp",
                                "session-required",
                                400,
                                "entry.delete on a session:// target requires a sessionId.",
                                { code: "acp/session-required", target: rawTarget, retryable: false },
                            ),
                        });
                    }
                }
            } else {
                if (!hasEntriesWrite) {
                    throwAcpInsufficientScope([`entries:write:${workspaceId}`]);
                }
                if (!isWorkspaceEntryTarget) {
                    throwAcpInsufficientScope([`acp:${workspaceId}`, `session:${workspaceId}`]);
                }
            }
        }

        const entryActor = (verifiedHandle ?? verifiedName) ?? callerActor;
        await seam.activateWorkspace?.({ workspaceId });

        if (kind === "entry.write") {
            return {
                handled: true,
                result: await seam.writeEntry!({
                    workspaceId,
                    ...(sessionId !== undefined ? { sessionId } : {}),
                    actor: entryActor,
                    target: rawTarget,
                    content: typeof params.content === "string" ? params.content : "",
                    ...(typeof params.mimetype === "string" ? { mimetype: params.mimetype } : {}),
                    ...(params.encoding === "utf8" || params.encoding === "base64"
                        ? { encoding: params.encoding }
                        : {}),
                    ...(params.mode === "replace" || params.mode === "append" ? { mode: params.mode } : {}),
                    ...(typeof params.expectedRevision === "string"
                        ? { expectedRevision: params.expectedRevision }
                        : {}),
                    ...(params.createOnly === true || params.expectedRevision === null
                        ? { createOnly: true }
                        : typeof params.createOnly === "boolean"
                          ? { createOnly: params.createOnly }
                          : {}),
                }),
            };
        }

        return {
            handled: true,
            result: await seam.deleteEntry!({
                workspaceId,
                ...(sessionId !== undefined ? { sessionId } : {}),
                actor: entryActor,
                target: rawTarget,
                ...(typeof params.channel === "string" ? { channel: params.channel } : {}),
                ...(typeof params.expectedRevision === "string"
                    ? { expectedRevision: params.expectedRevision }
                    : {}),
            }),
        };
    }

    if (kind === "entry.find") {
        if (typeof seam.findEntries !== "function") {
            throw RequestError.internalError({ detail: "entry.find is not supported by this daemon." });
        }
        const target = await resolveActionTarget(seam, rawParams, params, false);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        const { capabilities: peerCaps } = target.hasSession
            ? assertPeerSessionCeiling(seam, verifiedScopes, wsTarget, target.sessionCapabilityScope, target.sessionName)
            : (() => {
                  assertPeerWorkspaceFullAuthority(seam, verifiedScopes, wsTarget);
                  return { capabilities: evaluatePeerCapabilities(seam, verifiedScopes) };
              })();
        const callerIdentity = resolveCallerIdentity(seam, {
            subject: verifiedSubject,
            handle: verifiedHandle,
            name: verifiedName,
            picture: verifiedPicture,
            locale: verifiedLocale,
            zoneinfo: verifiedZoneinfo,
            canDelegateActor: delegationEnabled,
            scopes: verifiedScopes,
            wsTarget,
        });
        await seam.activateWorkspace?.({ workspaceId: target.workspaceId });
        const runFind = () =>
            seam.findEntries!({
                workspaceId: target.workspaceId,
                ...(target.hasSession ? { sessionId: target.sessionId } : {}),
                path: typeof params.path === "string" ? params.path : "",
                ...(typeof params.pattern === "string" ? { pattern: params.pattern } : {}),
                ...(typeof params.limit === "number" ? { limit: params.limit } : {}),
            });
        return {
            handled: true,
            result:
                actorDirectory !== undefined
                    ? await actorDirectory.withViewer(
                          {
                              isSteward: isWorkspaceFullAuthority(peerCaps, wsTarget),
                              callerActorId: callerIdentity.principalId,
                          },
                          runFind,
                      )
                    : await runFind(),
        };
    }

    if (kind === "stream.append") {
        if (typeof seam.appendPassiveStream !== "function") {
            throw RequestError.internalError({ detail: "stream.append is not supported by this daemon." });
        }
        const explicitSession =
            (typeof rawParams.sessionId === "string" && rawParams.sessionId.trim().length > 0)
            || (typeof params.sessionId === "string" && params.sessionId.trim().length > 0)
            || (typeof rawParams.session === "string" && rawParams.session.trim().length > 0)
            || (typeof params.session === "string" && params.session.trim().length > 0);
        const target = await resolveActionTarget(seam, rawParams, params, false);
        assertPeerWorkspaceFullAuthority(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        if (explicitSession && !target.hasSession) {
            throwSessionNotFound(target.sessionName);
        }
        return {
            handled: true,
            result: await seam.appendPassiveStream({
                workspaceId: target.workspaceId,
                ...(explicitSession ? { sessionId: target.sessionId } : {}),
                target: typeof params.target === "string" ? params.target : "",
                content: typeof params.content === "string" ? params.content : "",
                ...(typeof params.mimetype === "string" ? { mimetype: params.mimetype } : {}),
                ...(params.mode === "append" || params.mode === "replace" ? { mode: params.mode } : {}),
            }),
        };
    }

    if (kind === "stream.close") {
        if (typeof seam.closePassiveStream !== "function") {
            throw RequestError.internalError({ detail: "stream.close is not supported by this daemon." });
        }
        const target = await resolveActionTarget(seam, rawParams, params, false);
        assertPeerWorkspaceFullAuthority(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
        );
        return {
            handled: true,
            result: await seam.closePassiveStream({
                workspaceId: target.workspaceId,
                target: typeof params.target === "string" ? params.target : "",
            }),
        };
    }

    if (
        kind === "session.reference.bind"
        || kind === "session.reference.read"
        || kind === "session.reference.ensure"
        || kind === "session.reference.unbind"
    ) {
        const namespace = typeof params.namespace === "string" ? params.namespace.trim() : "acp";
        const reference = typeof params.reference === "string" ? params.reference.trim() : "";
        if (namespace.length === 0 || reference.length === 0) {
            throw RequestError.invalidParams({ detail: "namespace and reference must be non-empty strings." });
        }
        const projectRefBinding = async (binding: { readonly workspaceId: number; readonly sessionId: number }) => {
            const attached = await seam.attachWorkspace({ workspaceId: binding.workspaceId });
            const session = await seam.readSession({
                workspaceId: binding.workspaceId,
                identity: { id: binding.sessionId },
            });
            if (session === null) {
                return throwSessionNotFound(`${binding.workspaceId}#${binding.sessionId}`);
            }
            return {
                namespace,
                reference,
                workspaceId: attached.workspaceId,
                workspaceName: attached.workspaceName,
                sessionId: session.id,
                sessionName: session.name,
                canonicalSessionId: formatSessionId(attached.workspaceId, session.name),
            };
        };

        if (kind === "session.reference.read") {
            const found = await seam.readSessionReference({ namespace, reference });
            if (found === null) return { handled: true, result: null };
            const projected = await projectRefBinding(found);
            const session = await seam.readSession({
                workspaceId: found.workspaceId,
                identity: { id: found.sessionId },
            });
            assertPeerSessionCeiling(
                seam,
                verifiedScopes,
                workspaceScopeTarget(projected.workspaceId, projected.workspaceName),
                session?.capabilityScope ?? null,
                session?.name,
            );
            return { handled: true, result: projected };
        }
        if (kind === "session.reference.ensure") {
            const caps = evaluatePeerCapabilities(seam, verifiedScopes);
            if (!caps.acp && !caps.fullAuthority) {
                const granted = await seam.listWorkspaces({ archived: false, scopes: verifiedScopes });
                const defaultWs = granted.find((w) => w.name === "default") ?? granted[0];
                if (defaultWs === undefined) {
                    throwAcpInsufficientScope(["acp"]);
                }
                const defaultWsTarget = workspaceScopeTarget(defaultWs.id, defaultWs.name);
                const derived = deriveWorkspaceSessionCapabilityScope(caps, defaultWsTarget);
                if (!derived.allowed) {
                    return throwAcpInsufficientScope([`acp:${defaultWs.id}`, `session:${defaultWs.id}`]);
                }
                const existing = await seam.readSessionReference({ namespace, reference });
                if (existing !== null) {
                    const projected = await projectRefBinding(existing);
                    const existingSession = await seam.readSession({
                        workspaceId: existing.workspaceId,
                        identity: { id: existing.sessionId },
                    });
                    assertPeerSessionCeiling(
                        seam,
                        verifiedScopes,
                        workspaceScopeTarget(projected.workspaceId, projected.workspaceName),
                        existingSession?.capabilityScope ?? null,
                        existingSession?.name,
                    );
                    return { handled: true, result: projected };
                }
                if (!isWorkspaceFullAuthority(caps, defaultWsTarget) && defaultWs.name !== "default") {
                    throwAcpInsufficientScope(["acp"]);
                }
                const allocated = await seam.ensureSessionReference({
                    namespace,
                    reference,
                    ...(derived.scope === null ? {} : { capabilityScope: derived.scope }),
                });
                return { handled: true, result: await projectRefBinding(allocated) };
            }
            const allocated = await seam.ensureSessionReference({ namespace, reference });
            return { handled: true, result: await projectRefBinding(allocated) };
        }
        if (kind === "session.reference.unbind") {
            if (typeof seam.unbindSessionReference !== "function") {
                throw RequestError.internalError({ detail: "session.reference.unbind is not supported by this daemon." });
            }
            const existing = await seam.readSessionReference({ namespace, reference });
            if (existing !== null) {
                const projected = await projectRefBinding(existing);
                const existingSession = await seam.readSession({
                    workspaceId: existing.workspaceId,
                    identity: { id: existing.sessionId },
                });
                assertPeerSessionCeiling(
                    seam,
                    verifiedScopes,
                    workspaceScopeTarget(projected.workspaceId, projected.workspaceName),
                    existingSession?.capabilityScope ?? null,
                    existingSession?.name,
                );
            }
            const unbound = await seam.unbindSessionReference({ namespace, reference });
            return { handled: true, result: { namespace, reference, unbound } };
        }
        if (typeof seam.bindSessionReference !== "function") {
            throw RequestError.internalError({ detail: "session.reference.bind is not supported by this daemon." });
        }
        const target = await resolveActionTarget(seam, rawParams, params, false);
        if (!target.hasSession) {
            return throwSessionNotFound(target.sessionName);
        }
        assertPeerSessionCeiling(
            seam,
            verifiedScopes,
            workspaceScopeTarget(target.workspaceId, target.workspaceName),
            target.sessionCapabilityScope,
            target.sessionName,
        );
        const bound = await seam.bindSessionReference({
            workspaceId: target.workspaceId,
            sessionId: target.sessionId,
            namespace,
            reference,
        });
        return { handled: true, result: await projectRefBinding(bound) };
    }

    if (kind === "op.exec") {
        const peerCaps = evaluatePeerCapabilities(seam, verifiedScopes);
        const hasCwd =
            (typeof rawParams.cwd === "string" && rawParams.cwd.length > 0 && rawParams.cwd !== "/")
            || (typeof params.cwd === "string" && params.cwd.length > 0 && params.cwd !== "/");
        const allowCreateWs = hasCwd && (peerCaps.acp || peerCaps.fullAuthority);
        const target = await resolveActionTarget(seam, rawParams, params, allowCreateWs);
        const wsTarget = workspaceScopeTarget(target.workspaceId, target.workspaceName);
        const { ceiling } = target.hasSession
            ? assertPeerSessionCeiling(
                  seam,
                  verifiedScopes,
                  wsTarget,
                  target.sessionCapabilityScope,
                  target.sessionName,
              )
            : assertPeerWorkspaceCeiling(seam, verifiedScopes, wsTarget);
        const callerIdentity = resolveCallerIdentity(seam, {
            subject: verifiedSubject,
            handle: verifiedHandle,
            name: verifiedName,
            picture: verifiedPicture,
            locale: verifiedLocale,
            zoneinfo: verifiedZoneinfo,
            canDelegateActor: delegationEnabled,
            scopes: verifiedScopes,
            wsTarget,
        });
        if (actorDirectory !== undefined) {
            await actorDirectory.assertActorRosterAdmitted({
                workspaceId: target.workspaceId,
                actorId: callerIdentity.principalId,
                isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
                isDelegatedExteriorActor: callerIdentity.isDelegatedExteriorActor,
            });
            if (callerIdentity.claims !== undefined) {
                await actorDirectory.autoUpsertActorClaims(target.workspaceId, callerIdentity.claims);
            }
        }
        await seam.activateWorkspace?.({ workspaceId: target.workspaceId });
        const text = typeof params.text === "string" ? params.text : "";
        const executors = seam.executorTags?.(target.workspaceId) ?? ["sh", "js"];
        const parsed = PlurnkParser.parseStatements(text, { executors });
        const parseErrors = parsed.items.filter(
            (i): i is Extract<typeof i, { kind: "error" }> => i.kind === "error" && i.error.severity === "error",
        );
        const statements = parsed.items
            .filter((i): i is Extract<typeof i, { kind: "statement" }> => i.kind === "statement")
            .map((i) => i.statement);
        if (parseErrors.length > 0 || statements.length === 0) {
            const firstErr = parseErrors[0]?.error;
            const detail = firstErr?.message ?? PlurnkParser.NO_VALID_EXPRESSION;
            return {
                handled: true,
                result: {
                    results: [
                        Validator.assertOperationResult({
                            status: 400,
                            problem: {
                                type: "https://problems.plurnk.xyz/acp/parse-failed",
                                title: "Statement parse failed",
                                status: 400,
                                detail,
                                ...(firstErr?.recovery !== undefined ? { recovery: firstErr.recovery } : {}),
                            },
                        }),
                    ],
                },
            };
        }
        const authActive = seam.credentials?.face() !== null || peerCaps.hasRecognizedCapability;
        const enrichedStatements: PlurnkStatement[] = [];
        for (const stmt of statements) {
            if (stmt.op === "send" && stmt.actor !== undefined && stmt.actor !== null) {
                const parsedActor = parseExteriorActor(stmt.actor, "acp");
                if (parsedActor === null) {
                    const formatted = formatExteriorActorInput(stmt.actor);
                    return {
                        handled: true,
                        result: {
                            results: [
                                Validator.assertOperationResult({
                                    status: 400,
                                    problem: Problems.create(
                                        "acp",
                                        "actor-invalid",
                                        400,
                                        `Invalid exterior actor '${formatted}'.`,
                                    ),
                                }),
                            ],
                        },
                    };
                }
                const subjectMatches = verifiedSubject !== null && actorsMatch(stmt.actor, verifiedSubject);
                const canDelegateInWs = canPeerDelegateInWorkspace(
                    seam,
                    peerCaps,
                    delegationEnabled,
                    wsTarget,
                );
                const delegatedAllowed = canDelegateInWs && !isDefaultExteriorActor(parsedActor.id);
                if (authActive && !subjectMatches && !delegatedAllowed) {
                    return {
                        handled: true,
                        result: {
                            results: [
                                Validator.assertOperationResult({
                                    status: 403,
                                    problem: Problems.create(
                                        "acp",
                                        "actor-not-authorized",
                                        403,
                                        `Actor '${parsedActor.id}' does not match authenticated subject '${verifiedSubject ?? ""}'.`,
                                    ),
                                }),
                            ],
                        },
                    };
                }
                if (actorDirectory !== undefined) {
                    try {
                        await actorDirectory.assertActorRosterAdmitted({
                            workspaceId: target.workspaceId,
                            actorId: parsedActor.id,
                            isFullWorkspaceAuthority: isWorkspaceFullAuthority(peerCaps, wsTarget),
                            isDelegatedExteriorActor: !subjectMatches && !isDefaultExteriorActor(parsedActor.id),
                        });
                        if (!isDefaultExteriorActor(parsedActor.id)) {
                            await actorDirectory.autoUpsertActorClaims(target.workspaceId, {
                                id: parsedActor.id,
                                handle: subjectMatches ? (verifiedHandle ?? parsedActor.handle) : parsedActor.handle,
                                ...(subjectMatches && verifiedName !== undefined
                                    ? { name: verifiedName }
                                    : parsedActor.name !== undefined
                                      ? { name: parsedActor.name }
                                      : {}),
                            });
                        }
                    } catch (err) {
                        const problem = Problems.fromError(err);
                        if (problem !== null) {
                            return {
                                handled: true,
                                result: {
                                    results: [
                                        Validator.assertOperationResult({
                                            status: problem.status ?? 403,
                                            problem,
                                        }),
                                    ],
                                },
                            };
                        }
                        throw err;
                    }
                }
                if (
                    typeof stmt.actor === "string" &&
                    subjectMatches &&
                    !isDefaultExteriorActor(parsedActor.id) &&
                    (verifiedHandle !== undefined || verifiedName !== undefined)
                ) {
                    enrichedStatements.push({
                        ...stmt,
                        actor: {
                            id: parsedActor.id,
                            handle: verifiedHandle ?? parsedActor.handle,
                            ...(verifiedName !== undefined ? { name: verifiedName } : {}),
                        },
                    });
                    continue;
                }
            } else if (
                stmt.op === "send" &&
                (stmt.actor === undefined || stmt.actor === null) &&
                stmt.target?.kind === "url" &&
                stmt.target.scheme === "session" &&
                (stmt.target.pathname === null || stmt.target.pathname === "" || stmt.target.pathname === "/") &&
                verifiedSubject !== null &&
                (verifiedHandle !== undefined || verifiedName !== undefined)
            ) {
                const parsedSub = parseExteriorActor(verifiedSubject, "acp");
                if (parsedSub !== null && !isDefaultExteriorActor(parsedSub.id)) {
                    enrichedStatements.push({
                        ...stmt,
                        actor: {
                            id: parsedSub.id,
                            handle: verifiedHandle ?? parsedSub.handle,
                            ...(verifiedName !== undefined ? { name: verifiedName } : {}),
                        },
                    });
                    continue;
                }
            }
            enrichedStatements.push(stmt);
        }
        await seam.ensureRuntimeSession(target.workspaceId);
        const hasExecStatements = enrichedStatements.some((stmt) => isExecution(stmt));
        const concludedByTarget = new Map<string, Record<string, unknown>>();
        const waitersByTarget = new Map<string, Set<(res: Record<string, unknown> | null) => void>>();
        const unsubscribeConcluded =
            hasExecStatements && typeof seam.subscribeToEvents === "function"
                ? seam.subscribeToEvents(
                      (wsId, method, eventParams) => {
                          if (wsId !== target.workspaceId || method !== "stream/concluded" || !isRecord(eventParams)) {
                              return;
                          }
                          const streamTarget = typeof eventParams.target === "string" ? eventParams.target : "";
                          if (!streamTarget) return;
                          const concludedResult = isRecord(eventParams.result) ? eventParams.result : {};
                          concludedByTarget.set(streamTarget, concludedResult);
                          const waiters = waitersByTarget.get(streamTarget);
                          if (waiters !== undefined) {
                              waitersByTarget.delete(streamTarget);
                              for (const resolveWaiter of waiters) resolveWaiter(concludedResult);
                          }
                      },
                      { events: ["stream/concluded"] },
                  )
                : null;

        let capturedLoop: { readonly sessionId: number; readonly loopId: number } | null = null;
        try {
            const runDispatch = () =>
                seam.dispatchClientAction({
                    workspaceId: target.workspaceId,
                    actor: callerActor,
                    ...(target.hasSession ? { contextSessionId: target.sessionId } : {}),
                    ...(ceiling !== null ? { capabilityScope: ceiling } : {}),
                    statements: enrichedStatements,
                    onLoop: (loop) => {
                        capturedLoop = loop;
                    },
                });
            const rawResults =
                actorDirectory !== undefined
                    ? await actorDirectory.withViewer(
                          {
                              isSteward: isWorkspaceFullAuthority(peerCaps, wsTarget),
                              callerActorId: callerIdentity.principalId,
                          },
                          runDispatch,
                      )
                    : await runDispatch();

            const activeLoop = capturedLoop as { readonly sessionId: number; readonly loopId: number } | null;
            if (!hasExecStatements || activeLoop === null || typeof seam.readLog !== "function") {
                return { handled: true, result: { results: rawResults } };
            }

            const loopLogs = (
                await readAllLogEntries(seam, {
                    workspaceId: target.workspaceId,
                    sessionId: activeLoop.sessionId,
                    loopId: activeLoop.loopId,
                })
            ).toSorted((a, b) => a.id - b.id);

            const waitStreamConcluded = async (streamTarget: string): Promise<Record<string, unknown> | null> => {
                const already = concludedByTarget.get(streamTarget);
                if (already !== undefined) return already;
                if (typeof seam.readStreams !== "function") return null;
                const pending = Promise.withResolvers<Record<string, unknown> | null>();
                let settled = false;
                const finish = (outcome: Record<string, unknown> | null): void => {
                    if (settled) return;
                    settled = true;
                    const set = waitersByTarget.get(streamTarget);
                    set?.delete(finish);
                    if (set?.size === 0) waitersByTarget.delete(streamTarget);
                    pending.resolve(outcome);
                };
                let set = waitersByTarget.get(streamTarget);
                if (set === undefined) {
                    set = new Set();
                    waitersByTarget.set(streamTarget, set);
                }
                set.add(finish);
                try {
                    const openStreams = await seam.readStreams({
                        workspaceId: target.workspaceId,
                        sessionId: activeLoop.sessionId,
                    });
                    if (!settled && !openStreams.some((st) => st.target === streamTarget)) {
                        finish(concludedByTarget.get(streamTarget) ?? null);
                    }
                } catch (err) {
                    const cur = waitersByTarget.get(streamTarget);
                    cur?.delete(finish);
                    if (cur?.size === 0) waitersByTarget.delete(streamTarget);
                    throw err;
                }
                return await pending.promise;
            };

            const settledResults: Array<{ status: number; [key: string]: unknown }> = [];
            for (const [index, opResult] of rawResults.entries()) {
                const stmt = enrichedStatements[index];
                if (stmt === undefined || !isExecution(stmt) || opResult.status >= 400) {
                    settledResults.push(opResult);
                    continue;
                }
                const logRow: LogEntryWire | undefined =
                    loopLogs.find((r) => r.turnSeq === index + 1) ?? loopLogs[index];
                const streamTarget = resolveExecutionStreamTarget(stmt, opResult, logRow);
                if (streamTarget === null) {
                    settledResults.push(opResult);
                    continue;
                }

                const concluded = await waitStreamConcluded(streamTarget);
                const summary =
                    typeof seam.readEntry === "function"
                        ? summarizeExecutionChannels(
                              (
                                  await seam.readEntry({
                                      workspaceId: target.workspaceId,
                                      sessionId: activeLoop.sessionId,
                                      target: streamTarget,
                                  })
                              ).entry?.channels,
                          )
                        : { errored: false };
                const stdoutText = summary.stdout;
                const stderrText = summary.stderr;
                const combinedContent =
                    summary.content ?? (typeof opResult.content === "string" ? opResult.content : undefined);
                const channelErrored = summary.errored;

                let finalStatus =
                    typeof concluded?.status === "number" ? concluded.status : opResult.status;
                if (channelErrored && finalStatus < 400) {
                    finalStatus = 500;
                }
                const exitCode =
                    typeof concluded?.exitCode === "number"
                        ? concluded.exitCode
                        : typeof opResult.exitCode === "number"
                          ? opResult.exitCode
                          : undefined;
                const { problem: existingProblem, ...restOp } = opResult;
                if (finalStatus >= 400) {
                    const resolvedProblem =
                        Problems.fromError({ problem: concluded?.problem }) ??
                        Problems.fromError({ problem: existingProblem }) ??
                        Problems.create(
                            "acp",
                            "action-failed",
                            finalStatus,
                            `Execution '${stmt.runtime}' failed with status ${String(finalStatus)}.`,
                        );
                    settledResults.push(
                        Validator.assertOperationResult({
                            ...restOp,
                            status: finalStatus,
                            problem: resolvedProblem,
                            resource: streamTarget,
                            ...(exitCode !== undefined ? { exitCode } : {}),
                            ...(stdoutText !== undefined ? { stdout: stdoutText } : {}),
                            ...(stderrText !== undefined ? { stderr: stderrText } : {}),
                            ...(combinedContent !== undefined ? { content: combinedContent } : {}),
                        }),
                    );
                } else {
                    settledResults.push(
                        Validator.assertOperationResult({
                            ...restOp,
                            status: finalStatus,
                            resource: streamTarget,
                            ...(exitCode !== undefined ? { exitCode } : {}),
                            ...(stdoutText !== undefined ? { stdout: stdoutText } : {}),
                            ...(stderrText !== undefined ? { stderr: stderrText } : {}),
                            ...(combinedContent !== undefined ? { content: combinedContent } : {}),
                        }),
                    );
                }
            }
            return { handled: true, result: { results: settledResults } };
        } finally {
            unsubscribeConcluded?.();
        }
    }

    return { handled: false };
};
