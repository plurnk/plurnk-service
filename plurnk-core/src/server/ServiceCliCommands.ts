// {§operator-config-precedence} {§share}
// `plurnk-service` CLI subcommands for configuration inspection/mutation, forensic share, and requiem interviews.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Mimetypes } from "@plurnk/plurnk-mimetypes/runtime";
import { SqlRiteSync } from "@possumtech/sqlrite";
import { parseAliasesFromEnv, resolveActiveRoute, resolveChildRoute, type ProviderSpec } from "@plurnk/plurnk-providers";
import ConfigPolicy from "../core/ConfigPolicy.ts";
import type { Db } from "../core/Db.ts";
import type HostPaths from "../core/HostPaths.ts";
import OperatorConfig from "../core/OperatorConfig.ts";
import type OperatorEnvCascade from "../core/OperatorEnvCascade.ts";
import type { ServiceConfigOverride } from "../core/OperatorEnvCascade.ts";
import ServiceSecretStore from "../core/ServiceSecretStore.ts";
import Paths from "../Paths.ts";
import ExecEnv from "../schemes/exec-env.ts";
import type ConfigurationDiagnostics from "./ConfigurationDiagnostics.ts";
import DaemonLock, { type DaemonStatus } from "./DaemonLock.ts";
import {
    formatLaunchdLine,
    formatRestartRequired,
    formatSystemdLines,
    inspectLaunchdAgent,
    inspectSystemdUnits,
    staleOperatorFiles,
} from "./ServiceSupervision.ts";
import { contentWeight } from "../core/content-weight.ts";
import HostResourceCache from "./HostResourceCache.ts";
import PlurnkSkill from "./PlurnkSkill.ts";
import { formatServiceUsageReport, readOfflineUsageStatus } from "./ServiceUsage.ts";

export interface ResolvedCliConfigEntry {
    readonly key: string;
    readonly value: string;
    readonly source: string;
    readonly overridden: boolean;
}

export const loadPersistedServiceEntriesSync = (
    codeDir: string,
    hostPaths: HostPaths,
    dbPath: string,
): Map<string, ServiceConfigOverride> => {
    const merged = new Map<string, ServiceConfigOverride>();
    if (existsSync(dbPath)) {
        let reader: SqlRiteSync | null = null;
        try {
            reader = new SqlRiteSync({
                path: dbPath,
                readOnly: true,
                dir: [resolve(codeDir, "core")],
            });
            const rows = reader.service_config_list.all<{ key: string; value: string }>({});
            for (const row of rows) {
                if (typeof row.key === "string" && typeof row.value === "string" && !ConfigPolicy.isHostOnly(row.key)) {
                    merged.set(row.key, { value: row.value, secret: false });
                }
            }
        } catch {
            // Unmigrated or newly created database with no service_config table yet.
        } finally {
            reader?.close();
        }
    }
    try {
        const secretStore = new ServiceSecretStore(hostPaths);
        for (const [key, value] of secretStore.loadSync()) {
            if (!ConfigPolicy.isHostOnly(key)) {
                merged.set(key, { value, secret: true });
            }
        }
    } catch {
        // Unreadable secret store surfaces on daemon start / config set.
    }
    return merged;
};

const readStdinValue = async (): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/u, "");
};

export const runConfigSet = async (args: {
    readonly key: string;
    readonly rawValue: string | undefined;
    readonly cascade: OperatorEnvCascade | null;
    readonly hostPaths: HostPaths;
    readonly dbPath: string;
    readonly openDb: (dbPath: string, exclusive: boolean) => Promise<Db>;
    readonly signalReload: (dbPath: string) => Promise<boolean>;
}): Promise<void> => {
    const hostEnv = args.cascade?.hostEnv() ?? process.env;
    const { secret } = ConfigPolicy.assertEditable(args.key, "service", hostEnv, { enforceAllowlist: false });
    const value = ConfigPolicy.validateValue(
        args.key,
        args.rawValue === undefined ? await readStdinValue() : args.rawValue,
    );
    const secretStore = new ServiceSecretStore(args.hostPaths);
    if (secret) {
        await secretStore.set(args.key, value);
        if (existsSync(args.dbPath)) {
            const db = await args.openDb(args.dbPath, false);
            try {
                await db.service_config_delete.run({ key: args.key });
            } finally {
                await db.close();
            }
        }
    } else {
        const db = await args.openDb(args.dbPath, false);
        try {
            await db.service_config_put.run({ key: args.key, value });
        } finally {
            await db.close();
        }
        await secretStore.delete(args.key);
    }
    const reloaded = await args.signalReload(args.dbPath);
    const redacted = OperatorConfig.redactValue(args.key, value, hostEnv);
    process.stdout.write(`${args.key}=${redacted} (${secret ? "service secret" : "service"}${reloaded ? ", reloaded running daemon" : ""})\n`);
};

export const runConfigUnset = async (args: {
    readonly key: string;
    readonly cascade: OperatorEnvCascade | null;
    readonly hostPaths: HostPaths;
    readonly dbPath: string;
    readonly openDb: (dbPath: string, exclusive: boolean) => Promise<Db>;
    readonly signalReload: (dbPath: string) => Promise<boolean>;
}): Promise<void> => {
    const hostEnv = args.cascade?.hostEnv() ?? process.env;
    ConfigPolicy.assertEditable(args.key, "service", hostEnv, { enforceAllowlist: false });
    const secretStore = new ServiceSecretStore(args.hostPaths);
    let removed = (await secretStore.delete(args.key)).removed;
    if (existsSync(args.dbPath)) {
        const db = await args.openDb(args.dbPath, false);
        try {
            const existing = await db.service_config_get.get<{ key: string }>({ key: args.key });
            if (existing !== undefined) {
                await db.service_config_delete.run({ key: args.key });
                removed = true;
            }
        } finally {
            await db.close();
        }
    }
    const reloaded = await args.signalReload(args.dbPath);
    process.stdout.write(`${removed ? "unset" : "not set"}: ${args.key}${reloaded ? " (reloaded running daemon)" : ""}\n`);
};

export const resolveEffectiveEntries = (args: {
    readonly cascade: OperatorEnvCascade | null;
    readonly defaultsMap: ReadonlyMap<string, { value: string; owner: string }>;
    readonly declares: (key: string) => boolean;
}): ResolvedCliConfigEntry[] => {
    const entries: ResolvedCliConfigEntry[] = [];
    const sources = args.cascade?.sources;
    for (const key of Object.keys(process.env).toSorted()) {
        const rawValue = process.env[key];
        if (rawValue === undefined) continue;
        const source = sources?.get(key) ?? "process environment";
        const def = args.defaultsMap.get(key);
        const fromLayer = source !== "process environment" && !source.startsWith("defaults (");
        const isProviderKey = !key.startsWith("PLURNK_") && ExecEnv.ownSecretTest(process.env)(key);
        if (def === undefined && !args.declares(key) && !fromLayer && !key.startsWith("OTEL_") && !isProviderKey) {
            continue;
        }
        const overridden = def === undefined || rawValue !== def.value || !source.startsWith("defaults (");
        const value = OperatorConfig.redactValue(key, rawValue);
        entries.push({ key, value, source, overridden });
    }
    return entries;
};

export const liveDaemonStatus = async (
    dbPath: string,
    operatorFiles: readonly string[],
): Promise<DaemonStatus | null> => {
    const initial = await DaemonLock.status(dbPath);
    if (
        initial !== null
        && initial.healthUrl !== undefined
        && staleOperatorFiles(initial, operatorFiles).length > 0
    ) {
        await fetch(initial.healthUrl).catch(() => {});
        return (await DaemonLock.status(dbPath)) ?? initial;
    }
    return initial;
};

export const runConfigStatus = async (args: {
    readonly showAll: boolean;
    readonly json: boolean;
    readonly diagnostics: ConfigurationDiagnostics;
    readonly hostPaths: HostPaths;
    readonly dbPath: string;
    readonly dropInFiles?: readonly string[];
    readonly operatorFiles: readonly string[];
    readonly explicitFiles: readonly string[];
    readonly configFile: string | null;
    readonly entries: readonly ResolvedCliConfigEntry[];
    readonly assertRouteReady: (route: ProviderSpec, env: NodeJS.ProcessEnv, key: "PLURNK_MODEL" | "PLURNK_MODEL_CHILD") => void;
    readonly formatModelRoute: (route: ProviderSpec | null) => string;
}): Promise<void> => {
    const aliases = await args.diagnostics.capture("model-aliases", () => parseAliasesFromEnv());
    const active = await args.diagnostics.capture("model", () => resolveActiveRoute());
    const child = await args.diagnostics.capture("model-child", () => resolveChildRoute());
    if (active !== null) await args.diagnostics.capture("model", () => args.assertRouteReady(active, process.env, "PLURNK_MODEL"));
    if (child !== null) await args.diagnostics.capture("model-child", () => args.assertRouteReady(child, process.env, "PLURNK_MODEL_CHILD"));
    const daemonStatus = await liveDaemonStatus(args.dbPath, args.operatorFiles);
    const systemdUnits = inspectSystemdUnits({
        userUnitPath: args.hostPaths.userSystemdUnitFile,
        systemUnitPath: args.hostPaths.systemSystemdUnitFile,
        daemonPid: daemonStatus?.pid ?? null,
    });
    const launchdAgent = inspectLaunchdAgent({
        agentPath: args.hostPaths.userLaunchdAgentFile,
        daemonPid: daemonStatus?.pid ?? null,
    });
    const overridden = args.entries.filter((e) => e.overridden);
    const currentOverridesMap = Object.fromEntries(overridden.map((e) => [e.key, { value: e.value, source: e.source }]));
    const daemonOverridesDiffer = daemonStatus?.overrides !== undefined
        && JSON.stringify(daemonStatus.overrides) !== JSON.stringify(currentOverridesMap);
    const staleFiles = staleOperatorFiles(daemonStatus, args.operatorFiles);
    const restartRequired = formatRestartRequired(daemonStatus, staleFiles, daemonOverridesDiffer);
    const modelText = active === null && process.env.PLURNK_MODEL ? "invalid configuration" : args.formatModelRoute(active);
    if (args.json) {
        process.stdout.write(`${JSON.stringify({
            configFile: args.hostPaths.configFile,
            localConfigFile: args.hostPaths.localConfigFile,
            dropInFiles: args.dropInFiles ?? [],
            database: args.dbPath,
            daemon: daemonStatus,
            restartRequired: restartRequired !== null,
            staleConfigFiles: staleFiles,
            systemd: systemdUnits,
            launchd: launchdAgent,
            model: modelText,
            declaredAliases: aliases === null ? null : aliases.map(({ alias }) => alias),
            templates: {
                installGuide: Paths.installGuide,
                systemdUnit: Paths.systemdUnit,
                systemdSocket: Paths.systemdSocket,
                launchdAgent: Paths.launchdAgent,
                nginxConfig: Paths.nginxConfig,
            },
            entries: args.showAll ? args.entries : overridden,
        }, null, 2)}\n`);
    } else if (args.showAll) {
        const lines = args.entries.map((e) => `${e.key}=${e.value}  # ${e.source}`);
        process.stdout.write(`${lines.join("\n")}\n`);
    } else {
        const daemonLine = daemonStatus === null
            ? `daemon: not running (${args.dbPath})`
            : `daemon: running (pid ${daemonStatus.pid}${daemonStatus.acpUrl ? `, acp=${daemonStatus.acpUrl}` : ""}${daemonStatus.healthUrl ? `, health=${daemonStatus.healthUrl}` : ""}${daemonStatus.auth === undefined ? "" : `, auth=${daemonStatus.auth ? "on" : "off"}`}${daemonStatus.route ? `, model=${daemonStatus.route}` : ""})`;
        const daemonOverrideEntries = daemonStatus?.overrides === undefined ? [] : Object.entries(daemonStatus.overrides);
        const lines = [
            `config: ${args.hostPaths.configFile} (${existsSync(args.hostPaths.configFile) ? "present" : "absent"})`,
            daemonLine,
            ...(restartRequired === null ? [] : [restartRequired]),
            ...(process.platform === "darwin"
                ? [formatLaunchdLine(launchdAgent, daemonStatus?.pid ?? null)]
                : formatSystemdLines(systemdUnits, daemonStatus?.pid ?? null)),
            "sources (low -> high):",
            "  package .env.defaults floor",
            ...(args.dropInFiles ?? []).map((path) => `  ${path}`),
            `  ${args.hostPaths.configFile}${existsSync(args.hostPaths.configFile) ? "" : " (absent)"}`,
            ...(existsSync(args.hostPaths.localConfigFile) ? [`  ${args.hostPaths.localConfigFile}`] : []),
            ...(args.configFile === null ? [] : [`  ${resolve(args.configFile)}${existsSync(args.configFile) ? "" : " (absent)"}`]),
            ...args.explicitFiles.map((path) => `  ${path}${existsSync(path) ? "" : " (absent)"}`),
            "  process environment",
            "  CLI flags",
            "  service tier (plurnk.db + encrypted secrets)",
            `model: ${modelText}`,
            `declared aliases: ${aliases === null ? "unavailable" : aliases.length === 0 ? "none" : aliases.map(({ alias }) => alias).join(", ")}`,
            `database: ${args.dbPath}`,
            ...(overridden.length === 0
                ? ["overrides: none"]
                : [
                    "overrides:",
                    ...overridden.map((e) => `  ${e.key}=${e.value}  # ${e.source}`),
                ]),
            ...(daemonOverridesDiffer
                ? [
                    daemonOverrideEntries.length === 0
                        ? "daemon overrides (at boot): none"
                        : "daemon overrides (at boot):",
                    ...daemonOverrideEntries.map(([k, v]) => `  ${k}=${v.value}  # ${v.source}`),
                ]
                : []),
            "templates:",
            `  install guide: ${Paths.installGuide}`,
            `  systemd unit template (user scope): ${Paths.systemdUnit} (skill://plurnk/configuration/plurnk.service)`,
            `  systemd socket template (user scope): ${Paths.systemdSocket} (skill://plurnk/configuration/plurnk.socket)`,
            `  launchd agent template (user scope): ${Paths.launchdAgent} (skill://plurnk/configuration/plurnk.plist)`,
            `  nginx reverse proxy: ${Paths.nginxConfig} (skill://plurnk/configuration/plurnk.nginx.conf)`,
            "effective: plurnk-service config show",
            "defaults: plurnk-service config defaults",
            "validation: plurnk-service config check",
        ];
        process.stdout.write(`${lines.join("\n")}\n`);
    }
    for (const notice of args.diagnostics.notices()) process.stderr.write(`${notice.message}\n`);
};

export const runConfigCheck = async (args: {
    readonly diagnostics: ConfigurationDiagnostics;
    readonly hostPaths: HostPaths;
    readonly dbPath: string;
    readonly operatorFiles: readonly string[];
    readonly modelConfiguration: () => {
        readonly aliases: ReturnType<typeof parseAliasesFromEnv>;
        readonly active: ReturnType<typeof resolveActiveRoute>;
    };
    readonly validateConfiguration: () => Promise<void>;
    readonly formatModelRoute: (route: ProviderSpec | null) => string;
}): Promise<void> => {
    if (args.hostPaths.invalidXdg.length > 0) {
        throw new Error(
            `relative XDG variable(s) are invalid and ignored: ${args.hostPaths.invalidXdg.join(", ")}`,
        );
    }
    const unavailable = args.diagnostics.notices().filter(({ level }) => level === "warn" || level === "error");
    if (unavailable.length > 0) throw new Error(unavailable.map(({ message }) => message).join("\n"));
    const { aliases, active } = args.modelConfiguration();
    await args.validateConfiguration();
    const daemonStatus = await liveDaemonStatus(args.dbPath, args.operatorFiles);
    const staleFiles = staleOperatorFiles(daemonStatus, args.operatorFiles);
    const restartRequired = formatRestartRequired(daemonStatus, staleFiles);
    for (const notice of args.diagnostics.notices()) process.stderr.write(`${notice.message}\n`);
    if (restartRequired !== null) process.stderr.write(`${restartRequired}\n`);
    process.stdout.write([
        "configuration valid",
        `config: ${args.hostPaths.configFile}`,
        `model: ${args.formatModelRoute(active)}`,
        `declared aliases: ${aliases.length === 0 ? "none" : aliases.map(({ alias }) => alias).join(", ")}`,
        `database: ${args.dbPath}`,
        "provider requests: none",
        "",
    ].join("\n"));
};

export const runConfigEdit = async (configFile: string): Promise<void> => {
    const editor = process.env.VISUAL || process.env.EDITOR;
    if (editor === undefined || editor.length === 0) {
        throw new Error(
            `VISUAL and EDITOR are unset; edit ${configFile}, `
            + "then run plurnk-service config check",
        );
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn(
            "/bin/sh",
            ["-c", `${editor} "$1"`, "plurnk-service config edit", configFile],
            { stdio: "inherit" },
        );
        child.once("error", rejectPromise);
        child.once("exit", (code, signal) => {
            if (code === 0) resolvePromise();
            else rejectPromise(new Error(`${editor} exited ${code ?? `on ${signal ?? "unknown signal"}`}`));
        });
    });
};

export const runShareCli = async (args: {
    readonly dbPath: string;
    readonly folder: string;
    readonly workspace: string | undefined;
    readonly requiem: boolean;
}): Promise<void> => {
    const provider = args.requiem
        ? await (await import("../core/ProviderInstantiate.ts")).default.loadActiveProvider()
        : undefined;
    if (provider === null) throw new Error("no active provider — set PLURNK_MODEL");
    const [{ Share }, { default: EvidenceReader }] = await Promise.all([
        import("@plurnk/plurnk-digest"),
        import("@plurnk/plurnk-service/evidence"),
    ]);
    const shared = await Share.write({
        openEvidence: EvidenceReader.open,
        dbPath: args.dbPath,
        folder: args.folder,
        requiem: provider,
        ...(typeof args.workspace === "string" ? { workspaceId: Number(args.workspace) } : {}),
    });
    process.stdout.write(`${shared.folder}\n`);
    process.stderr.write("share: this holds what the models saw and wrote, unredacted; review it before sending.\n");
};

export const runRequiemCli = async (dbPath: string, digestDir: string): Promise<void> => {
    const [{ Digest }, { default: EvidenceReader }, { default: ProviderInstantiate }] = await Promise.all([
        import("@plurnk/plurnk-digest"),
        import("@plurnk/plurnk-service/evidence"),
        import("../core/ProviderInstantiate.ts"),
    ]);
    const { path, reportPath, sessions } = await Digest.requiem({
        openEvidence: EvidenceReader.open,
        dbPath,
        digestDir,
        provider: await ProviderInstantiate.loadActiveProvider(),
    });
    process.stdout.write(`requiem: interviewed ${sessions} session(s) -> ${path}, ${reportPath}\n`);
};

export const runUsageCli = async (args: {
    readonly dbPath: string;
    readonly codeDir: string;
    readonly projectRoot: string;
    readonly workspace: string | undefined;
    readonly days: number | undefined;
    readonly timeZone: string | undefined;
    readonly json: boolean;
}): Promise<void> => {
    const status = await readOfflineUsageStatus({
        dbPath: args.dbPath,
        codeDir: args.codeDir,
        projectRoot: args.projectRoot,
        ...(args.workspace === undefined ? {} : { workspace: args.workspace }),
        ...(args.days === undefined ? {} : { days: args.days }),
        ...(args.timeZone === undefined ? {} : { timeZone: args.timeZone }),
    });
    if (args.json) {
        process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
    } else {
        process.stdout.write(`${formatServiceUsageReport(status)}\n`);
    }
};

// {§host-resource-cache} Offline operator prebuild/validation for the shared read-only host.db cache (#1712).
export const runHostCacheCli = async (args: {
    readonly dbPath: string;
    readonly nodeModulesPath: string;
    readonly json: boolean;
}): Promise<void> => {
    const mimetypes = new Mimetypes({ discoverOptions: { cwd: dirname(args.nodeModulesPath) } });
    const cache = new HostResourceCache({
        dbPath: args.dbPath,
        loadTree: () => PlurnkSkill.load(args.nodeModulesPath),
        mimetypes,
        weigh: contentWeight,
    });
    try {
        await mimetypes.ready();
        const result = await cache.warm();
        if (args.json) {
            process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        } else {
            const state = result.rebuilt ? "built" : "up-to-date";
            process.stdout.write(
                `host-cache: ${result.dbPath} (${state}, ${result.resources} resources, ${result.bytes} bytes, fingerprint=${result.fingerprint.slice(0, 12)})\n`,
            );
        }
    } finally {
        cache.close();
        await mimetypes.dispose();
    }
};
