// {§acp-actor-directory} Durable SCIM 2.0 Core User workspace actor directory, roster policy, and OIDC claim auto-upsert.

import { AsyncLocalStorage } from "node:async_hooks";
import {
    Problems,
    isDefaultExteriorActor,
    isRecord,
    isValidActorPhotoUrl,
    normalizeScimUserInput,
    projectPublicScimUser,
    type ProblemDetails,
    type ScimUser,
} from "@plurnk/plurnk-contracts";
import type { ModuleSetupSeam } from "@plurnk/plurnk-modules";

export type ActorRosterPolicy = "open" | "closed";

export interface ActorViewerContext {
    readonly isSteward: boolean;
    readonly callerActorId?: string;
}

export type ActorPersistenceSeam = Partial<
    Pick<
        ModuleSetupSeam,
        | "readWorkspaceModuleEntry"
        | "listWorkspaceModuleEntries"
        | "writeWorkspaceModuleEntry"
        | "deleteWorkspaceModuleEntry"
        | "readWorkspaceConfigKey"
        | "readWorkspaceEnvironment"
        | "operatorEnvironment"
    >
>;

export interface VerifiedActorClaims {
    readonly id: string;
    readonly handle?: string;
    readonly name?: string;
    readonly picture?: string;
    readonly locale?: string;
    readonly zoneinfo?: string;
}

const MODULE_NAMESPACE = "@plurnk/plurnk-acp";
const ENTRY_KIND = "actor";
const SEED_TIMESTAMP = "1970-01-01T00:00:00.000Z";

class ActorDirectoryError extends Error {
    readonly problem: ProblemDetails;
    constructor(problem: ProblemDetails) {
        super(problem.detail);
        this.problem = problem;
    }
}

const throwActorProblem = (slug: string, status: number, detail: string, extra: Readonly<Record<string, unknown>> = {}): never => {
    throw new ActorDirectoryError(
        Problems.create("acp", slug, status, detail, {
            retryable: false,
            ...extra,
        }),
    );
};

const parseStoredScimValue = (rawValue: unknown): ScimUser | null => {
    const candidate: unknown =
        typeof rawValue === "string"
            ? (() => {
                  try {
                      return JSON.parse(rawValue);
                  } catch {
                      return null;
                  }
              })()
            : rawValue;
    if (!isRecord(candidate)) return null;
    const preservedTimestamp =
        isRecord(candidate.meta) && typeof candidate.meta.lastModified === "string" && candidate.meta.lastModified.length > 0
            ? candidate.meta.lastModified
            : SEED_TIMESTAMP;
    const normalized = normalizeScimUserInput(candidate, {
        mode: "replace",
        now: preservedTimestamp,
    });
    return normalized.ok ? normalized.user : null;
};

const parseSeededActors = (rawText: string | undefined): Map<string, ScimUser> => {
    const seeded = new Map<string, ScimUser>();
    if (rawText === undefined) return seeded;
    const trimmed = rawText.trim();
    if (trimmed.length === 0) return seeded;
    let parsed: unknown;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        return throwActorProblem(
            "actor-invalid",
            400,
            "Invalid PLURNK_ACTORS JSON; expected a JSON array of actor objects or an { '<id>': { ... } } map.",
        );
    }
    const items: unknown[] = [];
    if (Array.isArray(parsed)) {
        items.push(...parsed);
    } else if (isRecord(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
            if (!isRecord(value)) {
                return throwActorProblem(
                    "actor-invalid",
                    400,
                    `Invalid PLURNK_ACTORS entry '${key}'; expected an object.`,
                );
            }
            items.push(value.id !== undefined ? value : { ...value, id: key });
        }
    } else {
        return throwActorProblem(
            "actor-invalid",
            400,
            "Invalid PLURNK_ACTORS JSON; expected a JSON array of actor objects or an { '<id>': { ... } } map.",
        );
    }
    for (const item of items) {
        const preservedNow =
            isRecord(item) && isRecord(item.meta) && typeof item.meta.lastModified === "string" && item.meta.lastModified.length > 0
                ? item.meta.lastModified
                : SEED_TIMESTAMP;
        const normalized = normalizeScimUserInput(item, { mode: "replace", now: preservedNow });
        if (!normalized.ok) {
            return throwActorProblem("actor-invalid", 400, `Invalid PLURNK_ACTORS entry: ${normalized.detail}`);
        }
        seeded.set(normalized.user.id, normalized.user);
    }
    return seeded;
};

const resolveEffectivePolicy = (rawPolicy: string | undefined, seededCount: number): ActorRosterPolicy => {
    const trimmed = rawPolicy?.trim() ?? "";
    if (trimmed.length === 0) {
        return seededCount > 0 ? "closed" : "open";
    }
    if (trimmed === "open" || trimmed === "closed") {
        return trimmed;
    }
    return throwActorProblem(
        "actor-policy-invalid",
        400,
        `Invalid PLURNK_ACTORS_POLICY '${trimmed}'; expected 'open' or 'closed'.`,
    );
};

export class ActorDirectory {
    readonly #initialEnv: NodeJS.ProcessEnv | undefined;
    #seam: ActorPersistenceSeam | null = null;
    readonly #memoryEntries = new Map<string, Map<string, ScimUser>>();
    readonly #viewerStorage = new AsyncLocalStorage<ActorViewerContext>();

    constructor(initialEnv?: NodeJS.ProcessEnv) {
        this.#initialEnv = initialEnv;
    }

    bindSetupSeam(seam: ActorPersistenceSeam): void {
        this.#seam = seam;
    }

    withViewer<T>(viewer: ActorViewerContext, run: () => Promise<T>): Promise<T> {
        return this.#viewerStorage.run(viewer, run);
    }

    currentViewer(): ActorViewerContext | undefined {
        return this.#viewerStorage.getStore();
    }

    projectActorForViewer(actor: ScimUser, viewer: ActorViewerContext): ScimUser | undefined {
        if (viewer.isSteward) {
            return actor;
        }
        if (actor.active === false) {
            return undefined;
        }
        if (viewer.callerActorId !== undefined && viewer.callerActorId === actor.id) {
            return actor;
        }
        return projectPublicScimUser(actor);
    }

    async listActorsForViewer(
        workspaceId: number,
        viewer: ActorViewerContext,
        options?: { readonly includeInactive?: boolean },
    ): Promise<{ readonly policy: ActorRosterPolicy; readonly actors: ScimUser[] }> {
        const includeInactive = options?.includeInactive === true && viewer.isSteward;
        const { policy, actors } = await this.listActors(workspaceId, { includeInactive });
        const projected = actors
            .map((user) => this.projectActorForViewer(user, viewer))
            .filter((user): user is ScimUser => user !== undefined);
        return { policy, actors: projected };
    }

    async #readWorkspaceActorConfig(workspaceId: number): Promise<{
        readonly rawActors: string | undefined;
        readonly rawPolicy: string | undefined;
    }> {
        if (this.#seam?.readWorkspaceConfigKey !== undefined) {
            const [rawActors, rawPolicy] = await Promise.all([
                this.#seam.readWorkspaceConfigKey(workspaceId, "PLURNK_ACTORS", this.#initialEnv).catch(() => undefined),
                this.#seam.readWorkspaceConfigKey(workspaceId, "PLURNK_ACTORS_POLICY", this.#initialEnv).catch(() => undefined),
            ]);
            return { rawActors, rawPolicy };
        }
        const opEnv = this.#seam?.operatorEnvironment?.();
        const base: NodeJS.ProcessEnv = {
            ...process.env,
            ...opEnv,
            ...this.#initialEnv,
        };
        if (this.#seam?.readWorkspaceEnvironment !== undefined) {
            const reader = await this.#seam.readWorkspaceEnvironment(workspaceId).catch(() => null);
            if (reader !== null) {
                const resolved = { ...base, ...reader(base) };
                return {
                    rawActors: resolved.PLURNK_ACTORS,
                    rawPolicy: resolved.PLURNK_ACTORS_POLICY,
                };
            }
        }
        return {
            rawActors: base.PLURNK_ACTORS,
            rawPolicy: base.PLURNK_ACTORS_POLICY,
        };
    }

    async #listPersisted(workspaceId: number): Promise<Map<string, ScimUser>> {
        const out = new Map<string, ScimUser>();
        if (this.#seam?.listWorkspaceModuleEntries !== undefined) {
            const rows = await this.#seam.listWorkspaceModuleEntries(workspaceId, MODULE_NAMESPACE, ENTRY_KIND);
            for (const row of rows) {
                const parsed = parseStoredScimValue(row.value);
                if (parsed !== null) {
                    out.set(parsed.id, parsed);
                }
            }
            return out;
        }
        const bucket = this.#memoryEntries.get(String(workspaceId));
        if (bucket !== undefined) {
            for (const [key, user] of bucket.entries()) {
                out.set(key, structuredClone(user));
            }
        }
        return out;
    }

    async #readPersisted(workspaceId: number, actorId: string): Promise<ScimUser | undefined> {
        if (this.#seam?.readWorkspaceModuleEntry !== undefined) {
            const row = await this.#seam.readWorkspaceModuleEntry(
                workspaceId,
                MODULE_NAMESPACE,
                ENTRY_KIND,
                actorId,
            );
            if (row === null) return undefined;
            return parseStoredScimValue(row.value) ?? undefined;
        }
        const user = this.#memoryEntries.get(String(workspaceId))?.get(actorId);
        return user !== undefined ? structuredClone(user) : undefined;
    }

    async #writePersisted(workspaceId: number, user: ScimUser): Promise<void> {
        if (this.#seam?.writeWorkspaceModuleEntry !== undefined) {
            await this.#seam.writeWorkspaceModuleEntry(
                workspaceId,
                MODULE_NAMESPACE,
                ENTRY_KIND,
                user.id,
                user,
            );
            return;
        }
        const wsKey = String(workspaceId);
        let bucket = this.#memoryEntries.get(wsKey);
        if (bucket === undefined) {
            bucket = new Map();
            this.#memoryEntries.set(wsKey, bucket);
        }
        bucket.set(user.id, structuredClone(user));
    }

    async #deletePersisted(workspaceId: number, actorId: string): Promise<boolean> {
        if (this.#seam?.deleteWorkspaceModuleEntry !== undefined) {
            return await this.#seam.deleteWorkspaceModuleEntry(
                workspaceId,
                MODULE_NAMESPACE,
                ENTRY_KIND,
                actorId,
            );
        }
        const bucket = this.#memoryEntries.get(String(workspaceId));
        return bucket?.delete(actorId) ?? false;
    }

    async #loadWorkspaceSnapshot(workspaceId: number): Promise<{
        readonly policy: ActorRosterPolicy;
        readonly seeded: Map<string, ScimUser>;
        readonly persisted: Map<string, ScimUser>;
        readonly merged: Map<string, ScimUser>;
    }> {
        const { rawActors, rawPolicy } = await this.#readWorkspaceActorConfig(workspaceId);
        const seeded = parseSeededActors(rawActors);
        const policy = resolveEffectivePolicy(rawPolicy, seeded.size);
        const persisted = await this.#listPersisted(workspaceId);
        const merged = new Map<string, ScimUser>(seeded);
        for (const [id, user] of persisted.entries()) {
            merged.set(id, user);
        }
        return { policy, seeded, persisted, merged };
    }

    async listActors(
        workspaceId: number,
        options?: { readonly includeInactive?: boolean },
    ): Promise<{ readonly policy: ActorRosterPolicy; readonly actors: ScimUser[] }> {
        const { policy, merged } = await this.#loadWorkspaceSnapshot(workspaceId);
        const includeInactive = options?.includeInactive === true;
        const actors = [...merged.values()]
            .filter((user) => includeInactive || user.active !== false)
            .toSorted((a, b) => a.id.localeCompare(b.id));
        return { policy, actors };
    }

    async inspectActor(
        workspaceId: number,
        actorId: string,
    ): Promise<{
        readonly policy: ActorRosterPolicy;
        readonly actor: ScimUser | undefined;
        readonly persisted: ScimUser | undefined;
    }> {
        const { rawActors, rawPolicy } = await this.#readWorkspaceActorConfig(workspaceId);
        const seeded = parseSeededActors(rawActors);
        const policy = resolveEffectivePolicy(rawPolicy, seeded.size);
        const persisted = await this.#readPersisted(workspaceId, actorId);
        const actor = persisted ?? seeded.get(actorId);
        return { policy, actor, persisted };
    }

    async readActiveActor(workspaceId: number, actorId: string): Promise<ScimUser | undefined> {
        if (isDefaultExteriorActor(actorId)) return undefined;
        const { actor } = await this.inspectActor(workspaceId, actorId);
        return actor !== undefined && actor.active !== false ? actor : undefined;
    }

    async setActor(
        workspaceId: number,
        rawActor: unknown,
        options?: { readonly merge?: boolean },
    ): Promise<ScimUser> {
        if (!isRecord(rawActor)) {
            return throwActorProblem("actor-invalid", 400, "Actor input must be a SCIM 2.0 User or actor object.");
        }
        const candidateId = typeof rawActor.id === "string" ? rawActor.id.trim() : "";
        const existing =
            candidateId.length > 0 && !isDefaultExteriorActor(candidateId)
                ? (await this.inspectActor(workspaceId, candidateId)).actor
                : undefined;
        const normalized = normalizeScimUserInput(rawActor, {
            ...(existing !== undefined ? { existing } : {}),
            mode: options?.merge === true ? "merge" : "replace",
        });
        if (!normalized.ok) {
            return throwActorProblem("actor-invalid", 400, normalized.detail);
        }
        await this.#writePersisted(workspaceId, normalized.user);
        return normalized.user;
    }

    async patchActor(workspaceId: number, rawActor: unknown): Promise<ScimUser> {
        return this.setActor(workspaceId, rawActor, { merge: true });
    }

    async removeActor(
        workspaceId: number,
        rawId: string,
    ): Promise<{ readonly id: string; readonly removed: boolean }> {
        const trimmed = rawId.trim();
        if (trimmed.length === 0 || isDefaultExteriorActor(trimmed)) {
            return throwActorProblem(
                "actor-invalid",
                400,
                "Actor 'id' must be a valid non-default exterior actor identifier.",
            );
        }
        const removed = await this.#deletePersisted(workspaceId, trimmed);
        return { id: trimmed, removed };
    }

    async assertActorRosterAdmitted(args: {
        readonly workspaceId: number;
        readonly actorId: string;
        readonly isFullWorkspaceAuthority: boolean;
        readonly isDelegatedExteriorActor?: boolean;
    }): Promise<void> {
        if (isDefaultExteriorActor(args.actorId)) {
            return;
        }
        const { policy, actor } = await this.inspectActor(args.workspaceId, args.actorId);
        if (actor?.active === false) {
            return throwActorProblem(
                "actor-not-authorized",
                403,
                `Actor '${args.actorId}' is deactivated in this workspace.`,
                { actor: args.actorId },
            );
        }
        if (policy === "closed" && actor === undefined) {
            if (!args.isFullWorkspaceAuthority || args.isDelegatedExteriorActor === true) {
                return throwActorProblem(
                    "actor-not-authorized",
                    403,
                    `Actor '${args.actorId}' is not a member of this workspace.`,
                    { actor: args.actorId },
                );
            }
        }
    }

    async autoUpsertActorClaims(
        workspaceId: number,
        claims: VerifiedActorClaims,
    ): Promise<ScimUser | undefined> {
        if (isDefaultExteriorActor(claims.id)) {
            return undefined;
        }
        const { policy, actor: existing, persisted } = await this.inspectActor(workspaceId, claims.id);
        if (existing?.active === false) {
            return existing;
        }
        if (policy === "closed" && existing === undefined) {
            return undefined;
        }
        const cleanPicture =
            typeof claims.picture === "string" && isValidActorPhotoUrl(claims.picture.trim())
                ? claims.picture.trim()
                : undefined;
        const cleanLocale =
            typeof claims.locale === "string" && claims.locale.trim().length > 0
                ? claims.locale.trim()
                : undefined;
        const cleanZoneinfo =
            typeof claims.zoneinfo === "string" && claims.zoneinfo.trim().length > 0
                ? claims.zoneinfo.trim()
                : undefined;
        const cleanHandle =
            typeof claims.handle === "string" &&
            claims.handle.trim().length > 0 &&
            !isDefaultExteriorActor(claims.handle.trim())
                ? claims.handle.trim()
                : undefined;
        const cleanName =
            typeof claims.name === "string" && claims.name.trim().length > 0
                ? claims.name.trim()
                : undefined;

        const buildPatch = (includeTimezone: boolean): Record<string, unknown> => ({
            id: claims.id,
            ...(cleanHandle !== undefined && existing?.userName === undefined ? { userName: cleanHandle } : {}),
            ...(cleanName !== undefined && existing?.displayName === undefined ? { displayName: cleanName } : {}),
            ...(cleanPicture !== undefined ? { avatarUrl: cleanPicture } : {}),
            ...(cleanLocale !== undefined ? { locale: cleanLocale } : {}),
            ...(includeTimezone && cleanZoneinfo !== undefined ? { timezone: cleanZoneinfo } : {}),
        });

        const probeNow = persisted?.meta?.lastModified ?? existing?.meta?.lastModified ?? SEED_TIMESTAMP;
        let probe = normalizeScimUserInput(buildPatch(true), {
            ...(existing !== undefined ? { existing } : {}),
            mode: "upsertClaims",
            now: probeNow,
        });
        let usedTimezone = true;
        if (!probe.ok && cleanZoneinfo !== undefined) {
            usedTimezone = false;
            probe = normalizeScimUserInput(buildPatch(false), {
                ...(existing !== undefined ? { existing } : {}),
                mode: "upsertClaims",
                now: probeNow,
            });
        }
        if (!probe.ok) {
            return existing;
        }
        if (persisted !== undefined && JSON.stringify(probe.user) === JSON.stringify(persisted)) {
            return persisted;
        }
        const committed = normalizeScimUserInput(buildPatch(usedTimezone), {
            ...(existing !== undefined ? { existing } : {}),
            mode: "upsertClaims",
        });
        if (!committed.ok) {
            return existing;
        }
        await this.#writePersisted(workspaceId, committed.user);
        return committed.user;
    }
}
