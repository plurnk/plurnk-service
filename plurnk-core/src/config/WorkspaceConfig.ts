// {§operator-config-workspace-settings} — per-workspace configuration rows (`workspace_config`
// plus encrypted workspace secrets in `ServiceSecretStore`) composing strictly inward over the
// daemon's effective environment (`host -> service -> workspace`).

import type { Db } from "../sql/Db.ts";
import ConfigPolicy from "./ConfigPolicy.ts";

export type WorkspaceSecretLoader = (workspaceId: number) => Promise<ReadonlyMap<string, string>>;

const secretLoaders = new WeakMap<Db, WorkspaceSecretLoader>();

export default class WorkspaceConfig {
    static registerSecretLoader(db: Db, loader: WorkspaceSecretLoader): void {
        secretLoaders.set(db, loader);
    }

    static async readSecrets(db: Db, workspaceId: number): Promise<Map<string, string>> {
        const loader = secretLoaders.get(db);
        if (loader === undefined) return new Map();
        return new Map(await loader(workspaceId));
    }

    static async readRaw(db: Db, workspaceId: number): Promise<Map<string, string>> {
        if (db.workspace_config_list === undefined) return new Map();
        const rows = await db.workspace_config_list.all<{ key: string; value: string }>({
            workspace_id: workspaceId,
        });
        return new Map(rows.map(({ key, value }) => [key, value]));
    }

    static async readRawKey(db: Db, workspaceId: number, key: string): Promise<string | undefined> {
        if (db.workspace_config_get === undefined) return undefined;
        const row = await db.workspace_config_get.get<{ value: string }>({
            workspace_id: workspaceId,
            key,
        });
        return row?.value;
    }

    // Effective value for one workspace-overridable key, applying monotonic ceiling composition
    // against the enclosing environment (`host -> service`).
    static async readEffectiveKey(
        db: Db,
        workspaceId: number,
        key: string,
        baseEnv: NodeJS.ProcessEnv = process.env,
    ): Promise<string | undefined> {
        const outer = baseEnv[key];
        if (ConfigPolicy.isHostOnly(key)) return outer;
        const secrets = await WorkspaceConfig.readSecrets(db, workspaceId);
        const secretVal = secrets.get(key);
        if (secretVal !== undefined) {
            return ConfigPolicy.composeCeiling(key, outer, secretVal);
        }
        if (!ConfigPolicy.isWorkspaceKey(key, baseEnv)) return outer;
        const inner = await WorkspaceConfig.readRawKey(db, workspaceId, key);
        if (inner === undefined) return outer;
        return ConfigPolicy.composeCeiling(key, outer, inner);
    }

    // Complete workspace-resolved environment projection (`baseEnv` overlaid with `workspace_config` and encrypted workspace secrets).
    static async resolve(
        db: Db,
        workspaceId: number,
        baseEnv: NodeJS.ProcessEnv = process.env,
        workspaceSecrets?: ReadonlyMap<string, string>,
    ): Promise<NodeJS.ProcessEnv> {
        const [raw, secrets] = await Promise.all([
            WorkspaceConfig.readRaw(db, workspaceId),
            workspaceSecrets !== undefined ? Promise.resolve(workspaceSecrets) : WorkspaceConfig.readSecrets(db, workspaceId),
        ]);
        if (raw.size === 0 && secrets.size === 0) return baseEnv;
        const resolved: NodeJS.ProcessEnv = { ...baseEnv };
        for (const [key, value] of raw) {
            if (!ConfigPolicy.isWorkspaceKey(key, baseEnv) || ConfigPolicy.isHostOnly(key)) continue;
            resolved[key] = ConfigPolicy.composeCeiling(key, baseEnv[key], value);
        }
        for (const [key, value] of secrets) {
            if (ConfigPolicy.isHostOnly(key)) continue;
            if (!ConfigPolicy.isWorkspaceKey(key, baseEnv, { secret: true })) continue;
            resolved[key] = ConfigPolicy.composeCeiling(key, baseEnv[key], value);
        }
        return resolved;
    }

    static async put(db: Db, workspaceId: number, key: string, value: string): Promise<void> {
        await db.workspace_config_put.run({ workspace_id: workspaceId, key, value });
    }

    static async remove(db: Db, workspaceId: number, key: string): Promise<boolean> {
        const existing = await WorkspaceConfig.readRawKey(db, workspaceId, key);
        if (existing === undefined) return false;
        await db.workspace_config_delete.run({ workspace_id: workspaceId, key });
        return true;
    }
}
