// {§acp-daemon-client} {§acp-session-owner} ACP session configOptions, session/options preflight, and additionalDirectories binding.

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
    RequestError,
    SessionConfigOption,
    type InitialSessionConfigOption,
    type SessionOptionsRequest,
    type SessionOptionsResponse,
} from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { Problems, isRecord, type ModelRoute } from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import { buildAvailableCommands } from "./session-commands.ts";
import {
    assertPeerWorkspaceCeiling,
    extractPlurnkMeta,
    extractProblemFromError,
    lookupSessionTarget,
    resolveWorkspace,
    tryListProvidersAsync,
    type BoundSession,
} from "./sessions.ts";

export interface SessionPolicyHint {
    readonly model: ModelRoute | null;
    readonly childModel: ModelRoute | null;
    readonly persona?: string | null;
}

export const isWorkspaceScopedConfigId = (configId: string, seam?: ApplicationPort): boolean => {
    const colonIdx = configId.indexOf(":");
    if (colonIdx <= 0) return false;
    const family = configId.slice(0, colonIdx);
    if (family === "schedule" || family === "personas") return true;
    if (family === "mcp" || family === "skills") {
        if (seam?.listModuleActions !== undefined) {
            return !seam.listModuleActions().some((a) => a.name === `session.${family}.enable`);
        }
        return true;
    }
    return false;
};

export const isCommandAffectingConfigId = (configId: string): boolean =>
    configId === "persona" ||
    configId.startsWith("skills:") ||
    configId.startsWith("mcp:") ||
    configId.startsWith("personas:");

export const buildConfigOptions = async (
    seam: ApplicationPort,
    workspaceId?: number,
    sessionId?: number,
    policyHint?: SessionPolicyHint,
): Promise<SessionConfigOption[]> => {
    const providerCatalog = await tryListProvidersAsync(seam, workspaceId);
    const aliases = providerCatalog.aliases ?? [];
    const [{ model, childModel }, proposalPolicy, personas, session] = await Promise.all([
        policyHint !== undefined
            ? Promise.resolve({ model: policyHint.model, childModel: policyHint.childModel })
            : workspaceId !== undefined && sessionId !== undefined
              ? seam.readSessionModel({ workspaceId, sessionId })
              : Promise.resolve({ model: null, childModel: null }),
        workspaceId !== undefined && sessionId !== undefined
            ? seam.readSessionProposalPolicy({ workspaceId, sessionId })
            : workspaceId !== undefined
              ? seam.readWorkspaceProposalPolicy({ workspaceId })
              : Promise.resolve({ policy: null, effective: "review" as const }),
        workspaceId !== undefined
            ? (seam.listPersonas?.({ workspaceId }) ?? Promise.resolve([]))
            : Promise.resolve([]),
        workspaceId !== undefined && sessionId !== undefined
            ? seam.readSession({ workspaceId, identity: { id: sessionId } }).catch(() => null)
            : Promise.resolve(null),
    ]);
    const effectivePersona = policyHint?.persona !== undefined ? policyHint.persona : session?.persona;
    const currentPersonaValue =
        typeof effectivePersona === "string" && effectivePersona.length > 0 ? effectivePersona : "none";
    const personaOptions = [
        { value: "none", name: "None (default)", description: null },
        ...personas.map((p) => ({
            value: p.name,
            name: p.title ?? p.name,
            description: p.description,
        })),
        ...(currentPersonaValue !== "none" && !personas.some((p) => p.name === currentPersonaValue)
            ? [{ value: currentPersonaValue, name: currentPersonaValue, description: null }]
            : []),
    ];
    const activeAlias = aliases.find((a) => a.active);
    const activeCatalogEfforts =
        model === null && activeAlias !== undefined
            ? await (async () => {
                  try {
                      const listed = await seam.listModels?.(
                          { provider: activeAlias.provider, search: activeAlias.model, limit: 25 },
                          workspaceId === undefined ? undefined : { workspaceId },
                      );
                      return listed?.items.find((e) => e.provider === activeAlias.provider && e.model === activeAlias.model)
                          ?.capabilities?.efforts;
                  } catch {
                      return undefined;
                  }
              })()
            : undefined;
    const rawEffortInfo =
        model !== null && workspaceId !== undefined && sessionId !== undefined
            ? await seam.readSessionEffort({ workspaceId, sessionId })
            : {
                  effort: activeAlias?.effort ?? null,
                  supportedEfforts:
                      activeCatalogEfforts !== undefined && activeCatalogEfforts.length > 0
                          ? activeCatalogEfforts
                          : activeAlias?.effort
                            ? [activeAlias.effort]
                            : ([] as const),
              };
    const effortInfo =
        policyHint !== undefined && model?.effort !== undefined && model.effort !== rawEffortInfo.effort
            ? {
                  effort: model.effort,
                  supportedEfforts: rawEffortInfo.supportedEfforts.some((e) => e === model.effort)
                      ? rawEffortInfo.supportedEfforts
                      : [...rawEffortInfo.supportedEfforts, model.effort],
              }
            : rawEffortInfo;

    const modelOptions = aliases.map((a) => ({
        value: a.alias,
        name: `${a.alias} (${a.provider}/${a.model})`,
        description: a.inputCapacity ? `${Math.round(a.inputCapacity / 1000)}k context` : null,
    }));
    const resolvedModelValue = model !== null
        ? (model.alias ?? `${model.provider}/${model.model}`)
        : (activeAlias?.alias ?? "");
    const currentModelValue = resolvedModelValue.length > 0 ? resolvedModelValue : "none";
    if (resolvedModelValue.length > 0 && !modelOptions.some((o) => o.value === resolvedModelValue)) {
        modelOptions.unshift({
            value: resolvedModelValue,
            name: resolvedModelValue,
            description: null,
        });
    }
    const selectModelOptions =
        resolvedModelValue.length === 0
            ? [{ value: "none", name: "None (unselected)", description: null }, ...modelOptions]
            : modelOptions;

    const effortLevels = effortInfo.supportedEfforts;
    const currentEffort = effortInfo.effort ?? "";

    const currentChildValue = childModel !== null
        ? (childModel.alias ?? `${childModel.provider}/${childModel.model}`)
        : "inherit";
    const baseChildOptions = aliases.map((a) => ({
        value: a.alias,
        name: `${a.alias} (${a.provider}/${a.model})`,
        description: a.inputCapacity ? `${Math.round(a.inputCapacity / 1000)}k context` : null,
    }));
    if (
        currentChildValue !== "inherit" &&
        currentChildValue.length > 0 &&
        !baseChildOptions.some((o) => o.value === currentChildValue)
    ) {
        baseChildOptions.unshift({
            value: currentChildValue,
            name: currentChildValue,
            description: null,
        });
    }
    const childOptions = [
        { value: "inherit", name: "Inherit from parent", description: null },
        ...baseChildOptions,
    ];

    const options: SessionConfigOption[] = [
        {
            configId: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModelValue,
            options: selectModelOptions,
        },
        {
            configId: "thought_level",
            name: "Thinking Effort",
            category: "thought_level",
            type: "select",
            currentValue: currentEffort,
            options: effortLevels.map((lvl) => ({
                value: lvl,
                name: lvl,
                description: null,
            })),
        },
        {
            configId: "child",
            name: "Child Session Model",
            category: "model_config",
            type: "select",
            currentValue: currentChildValue,
            options: childOptions,
        },
        {
            configId: "mode",
            name: "Approval Policy",
            category: "mode",
            type: "select",
            currentValue: proposalPolicy.effective,
            options: [
                { value: "review", name: "Ask before external mutations", description: null },
                { value: "accept", name: "Auto-approve all operations", description: null },
                { value: "reject", name: "Deny gated operations", description: null },
            ],
        },
        {
            configId: "persona",
            name: "Persona",
            category: "_persona",
            type: "select",
            currentValue: currentPersonaValue,
            options: personaOptions,
        },
    ];

    if (workspaceId !== undefined) {
        const registeredActions = seam.listModuleActions?.() ?? [];
        for (const family of ["mcp", "skills", "schedule", "personas"] as const) {
            const useSessionList =
                sessionId !== undefined &&
                (family === "mcp" || family === "skills") &&
                registeredActions.some((a) => a.name === `session.${family}.list`);
            if (!useSessionList && !registeredActions.some((a) => a.name === `workspace.${family}.list`)) continue;
            const listed = await (useSessionList
                ? seam.invokeModuleAction(
                      `session.${family}.list`,
                      {},
                      { scope: "session", workspaceId, sessionId },
                  )
                : seam.invokeModuleAction(`workspace.${family}.list`, {}, { scope: "workspace", workspaceId })
            ).catch(() => null);
            if (!isRecord(listed) || !Array.isArray(listed.definitions)) continue;
            for (const item of listed.definitions) {
                if (!isRecord(item) || typeof item.alias !== "string" || item.alias.length === 0) continue;
                const enabled = item.state !== "disabled" && item.state !== "opt-in";
                const toolNames =
                    family === "mcp" && isRecord(item.detail) && Array.isArray(item.detail.tools)
                        ? item.detail.tools
                              .map((t) =>
                                  typeof t === "string"
                                      ? t
                                      : isRecord(t) && typeof t.name === "string"
                                        ? t.name
                                        : "",
                              )
                              .filter((name) => name.length > 0)
                        : [];
                const mcpMeta =
                    family === "mcp"
                        ? {
                              _meta: {
                                  plurnk: {
                                      state: typeof item.state === "string" ? item.state : "active",
                                      ...(toolNames.length > 0 ? { tools: toolNames } : {}),
                                  },
                              },
                          }
                        : {};
                options.push({
                    configId: `${family}:${item.alias}`,
                    name: `${family}:${item.alias}`,
                    category: "other",
                    type: "boolean",
                    currentValue: enabled,
                    ...mcpMeta,
                });
            }
        }
    }

    return options;
};

export const applyConfigOption = async (
    seam: ApplicationPort,
    bound: BoundSession,
    configId: string,
    rawValue: unknown,
    rawType?: unknown,
): Promise<SessionConfigOption[]> => {
    if (rawType !== undefined && rawType !== "id" && rawType !== "boolean") {
        throw RequestError.invalidParams({
            detail: `Unsupported config option value type '${typeof rawType === "string" ? rawType : JSON.stringify(rawType)}'.`,
        });
    }
    const assertSelectValue = (): string => {
        if ((rawType !== undefined && rawType !== "id") || typeof rawValue !== "string") {
            throw RequestError.invalidParams({
                detail: `Config option '${configId}' requires type 'id' with a string value.`,
            });
        }
        return rawValue;
    };
    const rethrowInvalidOptionValue = (err: unknown): never => {
        const problem = extractProblemFromError(err);
        if (problem !== null && (problem.status === 400 || problem.status === 404 || problem.status === 409)) {
            throw new RequestError(-32602, problem.detail, { ...problem, problem });
        }
        throw err;
    };
    switch (configId) {
        case "model": {
            const value = assertSelectValue();
            try {
                await seam.setSessionModel({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                    selector: value,
                });
            } catch (err) {
                rethrowInvalidOptionValue(err);
            }
            break;
        }
        case "thought_level": {
            const value = assertSelectValue();
            try {
                await seam.setSessionEffort({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                    effort: value,
                });
            } catch (err) {
                rethrowInvalidOptionValue(err);
            }
            break;
        }
        case "child": {
            const value = assertSelectValue();
            try {
                await seam.setSessionChildModel({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                    selector: value === "inherit" ? null : value,
                });
            } catch (err) {
                rethrowInvalidOptionValue(err);
            }
            break;
        }
        case "mode": {
            const value = assertSelectValue();
            if (value === "review" || value === "accept" || value === "reject") {
                await seam.setSessionProposalPolicy({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                    policy: value,
                });
            } else {
                throw RequestError.invalidParams({ detail: `Unsupported mode '${value}'.` });
            }
            break;
        }
        case "persona": {
            const value = assertSelectValue();
            if (seam.setSessionPersona === undefined) {
                throw RequestError.invalidParams({ detail: "Session persona selection is unavailable." });
            }
            try {
                await seam.setSessionPersona({
                    workspaceId: bound.workspaceId,
                    sessionId: bound.sessionId,
                    persona: value === "none" ? null : value,
                });
                const refreshed = await seam
                    .readSession({
                        workspaceId: bound.workspaceId,
                        identity: { id: bound.sessionId },
                    })
                    .catch(() => null);
                if (refreshed !== null) {
                    bound.persona = refreshed.persona ?? null;
                    bound.capabilityScope = refreshed.capabilityScope ?? null;
                    if (refreshed.visibility !== undefined) {
                        bound.visibility = refreshed.visibility;
                    }
                }
            } catch (err) {
                rethrowInvalidOptionValue(err);
            }
            break;
        }
        default: {
            const colonIdx = configId.indexOf(":");
            const family = colonIdx > 0 ? configId.slice(0, colonIdx) : "";
            const alias = colonIdx > 0 ? configId.slice(colonIdx + 1) : "";
            if ((family === "mcp" || family === "skills" || family === "schedule" || family === "personas") && alias.length > 0) {
                if ((rawType !== undefined && rawType !== "boolean") || typeof rawValue !== "boolean") {
                    throw RequestError.invalidParams({
                        detail: `Config option '${configId}' requires type 'boolean' with a boolean value.`,
                    });
                }
                const verb = rawValue ? "enable" : "disable";
                const useSessionToggle =
                    (family === "mcp" || family === "skills") &&
                    (seam.listModuleActions?.().some((a) => a.name === `session.${family}.${verb}`) ?? false);
                try {
                    if (useSessionToggle) {
                        await seam.invokeModuleAction(
                            `session.${family}.${verb}`,
                            { alias },
                            { scope: "session", workspaceId: bound.workspaceId, sessionId: bound.sessionId },
                        );
                    } else {
                        await seam.invokeModuleAction(
                            `workspace.${family}.${verb}`,
                            { alias },
                            { scope: "workspace", workspaceId: bound.workspaceId },
                        );
                    }
                } catch (err) {
                    rethrowInvalidOptionValue(err);
                }
                break;
            }
            throw RequestError.invalidParams({ detail: `Unknown configId '${configId}'.` });
        }
    }
    return await buildConfigOptions(seam, bound.workspaceId, bound.sessionId);
};

export const applyInitialConfigOptions = async (
    seam: ApplicationPort,
    bound: BoundSession,
    raw: readonly InitialSessionConfigOption[] | null | undefined,
): Promise<boolean> => {
    if (!Array.isArray(raw) || raw.length === 0) return false;
    let applied = false;
    let currentOptions = await buildConfigOptions(seam, bound.workspaceId, bound.sessionId);
    for (const entry of raw) {
        const matched = currentOptions.find((opt) => opt.configId === entry.configId);
        if (matched === undefined) continue;
        if (SessionConfigOption.isSelect(matched)) {
            if (entry.type !== "id" || typeof entry.value !== "string") continue;
            const inOptions = matched.options.some((optOrGroup) =>
                "value" in optOrGroup
                    ? optOrGroup.value === entry.value
                    : optOrGroup.options.some((choice) => choice.value === entry.value),
            );
            const allowedCatalogRoute =
                !inOptions &&
                (entry.configId === "model" || entry.configId === "child") &&
                entry.value !== "none" &&
                entry.value.includes("/") &&
                (() => {
                    try {
                        return (
                            seam
                                .listModels?.({ search: entry.value, availability: "configured", limit: 25 })
                                ?.items.some((m) => m.selector === entry.value && m.readiness.ready) ?? false
                        );
                    } catch {
                        return false;
                    }
                })();
            if (!inOptions && !allowedCatalogRoute) continue;
        } else if (SessionConfigOption.isBoolean(matched)) {
            if (entry.type !== "boolean" || typeof entry.value !== "boolean") continue;
        } else {
            continue;
        }
        try {
            currentOptions = await applyConfigOption(seam, bound, entry.configId, entry.value);
            applied = true;
        } catch {
            currentOptions = await buildConfigOptions(seam, bound.workspaceId, bound.sessionId);
        }
    }
    return applied;
};

export const resolveSessionOptions = async (
    seam: ApplicationPort,
    params: SessionOptionsRequest,
    options?: { readonly includeSkills?: boolean; readonly scopes?: readonly string[] },
): Promise<SessionOptionsResponse> => {
    if (!isRecord(params) || typeof params.cwd !== "string" || !isAbsolute(params.cwd)) {
        throw RequestError.invalidParams({
            detail: "session/options requires an absolute 'cwd' path.",
        });
    }
    if (params.additionalDirectories !== undefined && params.additionalDirectories !== null) {
        if (
            !Array.isArray(params.additionalDirectories) ||
            !params.additionalDirectories.every((dir) => typeof dir === "string" && isAbsolute(dir))
        ) {
            throw RequestError.invalidParams({
                detail: "session/options 'additionalDirectories' entries must be absolute paths.",
            });
        }
    }
    if (params.sessionId !== undefined && params.sessionId !== null) {
        if (typeof params.sessionId !== "string" || params.sessionId.length === 0) {
            throw RequestError.invalidParams({
                detail: "session/options 'sessionId' must be a non-empty string when provided.",
            });
        }
        const target = await lookupSessionTarget(seam, params.sessionId, params.cwd, params._meta, options?.scopes);
        const [configOptions, availableCommands] = await Promise.all([
            buildConfigOptions(seam, target.workspaceId, target.session.id),
            buildAvailableCommands(seam, target.workspaceId, {
                ...options,
                sessionId: target.session.id,
            }),
        ]);
        return {
            configOptions,
            availableCommands,
        };
    }

    const plurnkMeta = extractPlurnkMeta(params._meta);
    let existingWorkspaceId: number | undefined;
    try {
        const resolved = await resolveWorkspace(
            seam,
            params.cwd,
            plurnkMeta.workspaceId,
            plurnkMeta.workspaceName,
            false,
            plurnkMeta.projectRoot,
        );
        existingWorkspaceId = resolved.workspaceId;
        if (options?.scopes !== undefined) {
            assertPeerWorkspaceCeiling(
                seam,
                options.scopes,
                { id: resolved.workspaceId, name: resolved.workspaceName },
            );
        }
    } catch (err) {
        const problem = extractProblemFromError(err);
        if (problem === null || problem.status !== 404) {
            throw err;
        }
    }

    const [configOptions, availableCommands] = await Promise.all([
        buildConfigOptions(seam, existingWorkspaceId),
        buildAvailableCommands(seam, existingWorkspaceId, options),
    ]);
    return {
        configOptions,
        availableCommands,
    };
};

export const applyAdditionalDirectories = async (
    seam: ApplicationPort,
    workspaceId: number,
    projectRoot: string | null,
    additionalDirectories: readonly string[] | null | undefined,
): Promise<void> => {
    if (!Array.isArray(additionalDirectories) || additionalDirectories.length === 0) return;
    const policy = seam.daemonPolicy?.();
    if (policy?.projectRoot === "none") {
        const problem = Problems.create(
            "acp",
            "project-root-forbidden",
            403,
            "additionalDirectories are disabled while project roots are forbidden by operator policy.",
            { recovery: "Omit additionalDirectories when connecting to a headless-only daemon.", retryable: false },
        );
        throw new RequestError(-32000, `${problem.detail} (project-root-forbidden)`, { ...problem, problem });
    }
    if (policy?.projectRoot === "confined" && (projectRoot === null || projectRoot.length === 0)) {
        const problem = Problems.create(
            "acp",
            "members-confined",
            403,
            "additionalDirectories require a workspace project root under confined operator policy.",
            { recovery: "Open a workspace with a confined project root or omit additionalDirectories.", retryable: false },
        );
        throw new RequestError(-32000, `${problem.detail} (members-confined)`, { ...problem, problem });
    }
    const files: string[] = [];
    for (const rawDir of additionalDirectories) {
        if (typeof rawDir !== "string" || rawDir.trim().length === 0) continue;
        const normalized = rawDir.trim().replace(/\/+$/u, "");
        if (normalized.length === 0) continue;
        if (projectRoot !== null && projectRoot.length > 0 && isAbsolute(normalized)) {
            const rel = relative(projectRoot, resolve(normalized)).split(sep).join("/");
            files.push(rel.length === 0 ? "**" : `${rel}/**`);
        } else {
            files.push(`${normalized}/**`);
        }
    }
    if (files.length === 0) return;
    await seam.invokeModuleAction(
        "workspace.members.add",
        { files },
        { scope: "workspace", workspaceId },
    );
};
