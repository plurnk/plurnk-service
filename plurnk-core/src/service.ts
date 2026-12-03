#!/usr/bin/env node

// oxlint-disable-next-line import/no-unassigned-import -- {§startup-admission}: it must evaluate before every later import
import "./core/runtime-guard.ts";
import { parseArgs, parseEnv } from "node:util";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { isIPv6 } from "node:net";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import SqlRite, { SqlRiteSync } from "@possumtech/sqlrite";
import { errnoCode } from "@plurnk/plurnk-contracts";
import ConfigPolicy from "./core/ConfigPolicy.ts";
import type { Db } from "./core/Db.ts";
import { sqlFunctionPaths } from "./core/sql-functions.ts";
import { sqliteSynchronous, sqliteWorker } from "./core/sqlite-synchronous.ts";
import type Daemon from "./server/Daemon.ts";
import DaemonLock, { type DaemonStatus } from "./server/DaemonLock.ts";
import ServiceHelp from "./core/ServiceHelp.ts";
import EnvDefaults from "./core/env-defaults.ts";
import EnvCatalog from "./core/env-catalog.ts";
import HostPaths from "./core/HostPaths.ts";
import OperatorConfig from "./core/OperatorConfig.ts";
import OperatorEnvCascade, { type CascadeReloadResult, type CliFlagOverride, type ServiceConfigOverride } from "./core/OperatorEnvCascade.ts";
import ServiceSecretStore from "./core/ServiceSecretStore.ts";
import Meta, { ConfigurationError } from "@plurnk/plurnk-meta";
import { formatModelReadinessCauses, parseAliasesFromEnv, resolveActiveRoute, resolveChildRoute, routeReadiness } from "@plurnk/plurnk-providers";
import type { ProviderSpec } from "@plurnk/plurnk-providers";
import ConfigurationDiagnostics from "./server/ConfigurationDiagnostics.ts";
import { workspacePaths } from "./server/AgentRoots.ts";
import { formatBuildInfo, getBuildInfo } from "./build-info.ts";
import ServiceTeardown from "./core/ServiceTeardown.ts";
import Paths from "./Paths.ts";
import { loadCatalogCache } from "@plurnk/plurnk-models";
import ServiceUpdater from "./core/ServiceUpdater.ts";
import ExecEnv from "./schemes/exec-env.ts";

// How often `stop` looks for the signalled process to be gone.
const STOP_POLL_MS = 100;

const RELOADABLE_DIAGNOSTIC_OWNERS = new Set([
    "operator-env",
    "service-config",
    "credentials",
    "bind-time",
    "model-aliases",
    "model",
    "model-child",
    "file-creation",
    "effect-policy",
    "proposal-policy",
    "wait",
    "execution",
    "local-probe",
    "client-config",
    "updater",
    "notifications",
    "idle-hibernation",
    "retention",
    "storage",
    "workspace-config",
]);

export interface SystemdUnitProbeResult {
    readonly activeState?: string;
    readonly subState?: string;
    readonly mainPid?: number;
}

export interface SystemdUnitInspection {
    readonly scope: "user" | "system";
    readonly path: string;
    readonly installed: boolean;
    readonly activeState?: string;
    readonly subState?: string;
    readonly mainPid?: number;
    readonly ownsDaemon: boolean;
}

export interface LaunchdAgentProbeResult {
    readonly state?: string;
    readonly pid?: number;
}

export interface LaunchdAgentInspection {
    readonly path: string;
    readonly installed: boolean;
    readonly state?: string;
    readonly pid?: number;
    readonly ownsDaemon: boolean;
}

// The `plurnk-service` executable: launches the daemon (start) or applies the schema baseline.
// Not the user-facing client — that is the separate `plurnk` project.
export default class Service {
    // This file's own directory holds the runtime code + its .sql (src/ in dev, dist/ in a
    // published install); its parent is the package root (migrations/, .env.defaults).
    static #codeDir = dirname(fileURLToPath(import.meta.url));
    static #projectRoot = resolve(Service.#codeDir, "..");
    static #hostPaths = new HostPaths();
    static #configuration = new ConfigurationDiagnostics();
    static #cascade: OperatorEnvCascade | null = null;
    static #defaultsMap = new Map<string, { value: string; owner: string }>();
    static #declares: (key: string) => boolean = () => false;
    static #socketActivation: { readonly fd: number | null; readonly error: unknown } = { fd: null, error: null };

    // The node_modules holding the service's extension deps (exec/scheme/mimetype), resolved
    // from this file's REAL location by the shared membership walk. Falls back to CWD.
    static #installedNodeModules(): string {
        return Meta.nearestNodeModules(Service.#codeDir) ?? resolve(process.cwd(), "node_modules");
    }

    static #die(code: number, message: string): never {
        process.stderr.write(`${message}\n`);
        process.exit(code);
    }

    // Node loads pre-script env-file flags itself. The published bin receives post-script
    // flags here; main traverses them in reverse so loadEnvFile's set-if-unset behavior gives
    // both forms the same later-file-wins ordering ({§operator-config-precedence}).
    static #envFileArgs(): Array<{ path: string; required: boolean }> {
        return process.argv.flatMap((a): Array<{ path: string; required: boolean }> => {
            if (a.startsWith("--env-file-if-exists=")) return [{ path: a.slice(a.indexOf("=") + 1), required: false }];
            if (a.startsWith("--env-file=")) return [{ path: a.slice(a.indexOf("=") + 1), required: true }];
            return [];
        });
    }

    static #configFileArg(): string | null {
        const index = process.argv.findIndex((arg) => arg === "--config" || arg.startsWith("--config="));
        if (index === -1) return null;
        const arg = process.argv[index];
        const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : process.argv[index + 1];
        return value === undefined ? null : Service.#hostPaths.expandUserPath(value);
    }

    static #requireEnv(name: string): string {
        const value = process.env[name];
        if (value === undefined || value.length === 0) Service.#die(78, `missing required env ${name} (declare it in .env.defaults)`);
        return value;
    }

    static #databasePath(): string {
        const configured = process.env.PLURNK_SERVICE_DB_PATH;
        return configured === undefined || configured.length === 0
            ? Service.#hostPaths.databaseFile
            : resolve(Service.#hostPaths.expandUserPath(configured));
    }

    static #socketPath(): string | null {
        const configured = process.env.PLURNK_SOCKET?.trim();
        return configured === undefined || configured.length === 0
            ? null
            : resolve(Service.#hostPaths.expandUserPath(configured));
    }

    static assertRouteReady(
        route: ProviderSpec,
        env: NodeJS.ProcessEnv = process.env,
        key: "PLURNK_MODEL" | "PLURNK_MODEL_CHILD" = "PLURNK_MODEL",
    ): void {
        const readiness = routeReadiness(route, env);
        if (readiness === null || readiness.ready) return;
        const requirements = formatModelReadinessCauses(readiness);
        const label = route.alias === undefined
            ? `${route.provider}/${route.model}`
            : `${route.alias} (${route.provider}/${route.model})`;
        throw new ConfigurationError(
            key,
            `${key} selects ${label}, which requires ${requirements} in the daemon environment.`,
        );
    }

    static #modelConfiguration(): {
        readonly aliases: ReturnType<typeof parseAliasesFromEnv>;
        readonly active: ReturnType<typeof resolveActiveRoute>;
    } {
        const aliases = parseAliasesFromEnv(process.env);
        const active = resolveActiveRoute(process.env);
        const child = resolveChildRoute(process.env);
        if (active !== null) Service.assertRouteReady(active, process.env, "PLURNK_MODEL");
        if (child !== null) Service.assertRouteReady(child, process.env, "PLURNK_MODEL_CHILD");
        return { aliases, active };
    }

    static #formatModelRoute(route: ProviderSpec | null): string {
        if (route === null) return "not selected";
        const exact = `${route.provider}/${route.model}`;
        return route.alias === undefined ? exact : `${route.alias}=${exact}`;
    }

    static async #validateConfiguration(): Promise<void> {
        sqliteSynchronous();
        const worker = sqliteWorker();
        const timeout = Service.#sqliteKnob("PLURNK_SERVICE_SQLITE_TIMEOUT_MS");
        if (timeout !== undefined && timeout < 0) {
            throw new ConfigurationError("PLURNK_SERVICE_SQLITE_TIMEOUT_MS", `PLURNK_SERVICE_SQLITE_TIMEOUT_MS must be >= 0, got ${timeout}`);
        }
        const readers = Service.#sqliteKnob("PLURNK_SERVICE_SQLITE_READERS");
        if (readers !== undefined && readers < 0) {
            throw new ConfigurationError("PLURNK_SERVICE_SQLITE_READERS", `PLURNK_SERVICE_SQLITE_READERS must be a non-negative integer, got ${readers}`);
        }
        if (!worker && (readers ?? 0) > 0) {
            throw new ConfigurationError(
                "PLURNK_SERVICE_SQLITE_WORKER",
                "PLURNK_SERVICE_SQLITE_WORKER=0 cannot be combined with PLURNK_SERVICE_SQLITE_READERS > 0.",
            );
        }
        const [{ default: DaemonClass }, { default: ServiceModules }] = await Promise.all([
            import("./server/Daemon.ts"),
            import("./server/ServiceModules.ts"),
        ]);
        DaemonClass.validateConfiguration();
        DaemonClass.validateWorkspaceConfiguration();
        await ServiceModules.validateConfiguration(workspacePaths(Service.#hostPaths, process.cwd()).configurationRoots.map(({ directory }) => directory));
    }

    static async #ensureOperatorConfig(): Promise<void> {
        if (Service.#hostPaths.invalidXdg.length > 0) {
            process.stderr.write(
                `plurnk-service: ignored relative XDG variable(s): ${Service.#hostPaths.invalidXdg.join(", ")}; `
                + "run plurnk-service config check\n",
            );
        }
        if (await OperatorConfig.ensure(Service.#hostPaths)) {
            process.stderr.write(
                `plurnk-service: created ${Service.#hostPaths.configDir} — edit ${Service.#hostPaths.configFile}; `
                + "run plurnk-service config defaults for every installed option\n",
            );
        }
    }

    static #sqliteKnob(name: string): number | undefined {
        const raw = process.env[name];
        if (raw === undefined || raw.trim() === "") return undefined;
        const n = Number(raw);
        if (!Number.isInteger(n)) Service.#die(78, `${name} must be an integer, got ${JSON.stringify(raw)}`);
        return n;
    }

    static async #openDb(dbPath: string, exclusive: boolean = false): Promise<Db> {
        const synchronous = sqliteSynchronous();
        const worker = sqliteWorker();
        const tuning: Record<string, number> = {};
        for (const [env, opt] of [
            ["PLURNK_SERVICE_SQLITE_TIMEOUT_MS", "timeout"],
            ["PLURNK_SERVICE_SQLITE_CACHE_SIZE", "cacheSize"],
            ["PLURNK_SERVICE_SQLITE_MMAP_SIZE", "mmapSize"],
            ["PLURNK_SERVICE_SQLITE_MAX_PAGE_COUNT", "maxPageCount"],
        ] as const) {
            const v = Service.#sqliteKnob(env);
            if (v !== undefined) {
                if (opt === "timeout" && v < 0) {
                    Service.#die(78, `PLURNK_SERVICE_SQLITE_TIMEOUT_MS must be a non-negative integer, got ${v}`);
                }
                tuning[opt] = v;
            }
        }
        // sqlrite's own contract for the pool size; -1 is refused here, never read as "match cores".
        const readers = Service.#sqliteKnob("PLURNK_SERVICE_SQLITE_READERS");
        if (readers !== undefined) {
            if (!Number.isSafeInteger(readers) || readers < 0) {
                Service.#die(78, `PLURNK_SERVICE_SQLITE_READERS must be a non-negative integer (read-only database Sessions beside the writer), got ${readers}`);
            }
            tuning.readers = readers;
        }
        if (!worker && (readers ?? 0) > 0) {
            Service.#die(78, "PLURNK_SERVICE_SQLITE_WORKER=0 cannot be combined with PLURNK_SERVICE_SQLITE_READERS > 0.");
        }
        mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
        const lock = exclusive ? await DaemonLock.acquire(dbPath) : null;
        try {
            const db = await SqlRite.open({
                path: dbPath,
                synchronous,
                worker,
                dir: [resolve(Service.#projectRoot, "migrations"), Service.#codeDir],
                functions: sqlFunctionPaths,
                ...tuning,
            });
            if (lock !== null) {
                const close = db.close.bind(db);
                db.close = async () => {
                    try {
                        await close();
                    } finally {
                        await lock.release();
                    }
                };
            }
            return db;
        } catch (cause) {
            await lock?.release();
            // SQLite's bare "disk I/O error" names neither file nor culprit. The classic footgun fails
            // exactly this way: the main DB was deleted while -wal/-shm sidecars survived (often still
            // held by a running daemon). Fail hard, legibly — name the path and the stale sidecars.
            const sidecars = [`${dbPath}-wal`, `${dbPath}-shm`].filter((p) => existsSync(p));
            const hint = sidecars.length > 0
                ? ` — stale sidecar(s) present (${sidecars.join(", ")}): a prior daemon may still hold the old database; stop it and delete the sidecars`
                : "";
            // A missing column or table after migration means the shape disagrees with the version
            // ({§db-migrations}). Say so; the bare cause reads like a bug.
            const diagnosis = cause instanceof Error ? cause.message : String(cause);
            const baseline = /precedes the 8\.0\.0 support floor|is newer than this build/.test(diagnosis)
                ? ` — ${diagnosis}`
                : /^no such (?:column|table)\b|\bhas no column named\b/.test(diagnosis)
                    ? ` — the database shape disagrees with its schema version: point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped ({§db-migrations})`
                    : "";
            throw new Error(`open ${dbPath} failed${hint}${baseline}`, { cause });
        }
    }

    static async #migrate(): Promise<void> {
        const dbPath = Service.#databasePath();
        const db = await Service.#openDb(dbPath, true);
        try { process.stdout.write(`migrated: ${dbPath}\n`); }
        finally { await db.close(); }
    }

    static #applyCascadeDiagnostics(
        result: CascadeReloadResult,
        onRunningReload?: () => void,
    ): { readonly route: ProviderSpec | null; readonly routeText: string } {
        const configuration = Service.#configuration;
        configuration.clearReloadable(RELOADABLE_DIAGNOSTIC_OWNERS);
        for (const { key, file } of result.undeclared) configuration.undeclared(key, file);
        for (const err of result.parseErrors) configuration.record("operator-env", err);
        const bootEnv = Service.#cascade?.bootEnv ?? {};
        for (const drift of Service.detectCredentialDrift(bootEnv, result.operatorFiles, process.env)) {
            configuration.record("credentials", drift);
        }
        for (const item of result.restartRequired) {
            configuration.restartRequired(item.key, item.source, item.message);
        }
        for (const shadow of result.serviceShadows) {
            configuration.serviceShadow(shadow.key, shadow.hostSource, shadow.message);
        }
        configuration.captureSync("model-aliases", () => parseAliasesFromEnv());
        const route = configuration.captureSync("model", () => resolveActiveRoute());
        const childRoute = configuration.captureSync("model-child", () => resolveChildRoute());
        if (route !== null) {
            configuration.captureSync("model", () => Service.assertRouteReady(route, process.env, "PLURNK_MODEL"));
        }
        if (childRoute !== null) {
            configuration.captureSync("model-child", () => Service.assertRouteReady(childRoute, process.env, "PLURNK_MODEL_CHILD"));
        }
        onRunningReload?.();
        const invalidModel = route === null && Boolean(process.env.PLURNK_MODEL);
        const routeText = invalidModel ? "invalid model configuration" : route === null ? "no model" : Service.#formatModelRoute(route);
        return { route, routeText };
    }

    // Read persisted service-tier overrides (SQLite service_config + encrypted ServiceSecretStore)
    // read-only without acquiring DaemonLock, for CLI inspection commands (`config`, `config show`, `config check`).
    static #loadPersistedServiceEntriesSync(dbPath: string): Map<string, ServiceConfigOverride> {
        const merged = new Map<string, ServiceConfigOverride>();
        if (existsSync(dbPath)) {
            let reader: SqlRiteSync | null = null;
            try {
                reader = new SqlRiteSync({
                    path: dbPath,
                    readOnly: true,
                    dir: [resolve(Service.#codeDir, "core")],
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
            const secretStore = new ServiceSecretStore(Service.#hostPaths);
            for (const [key, value] of secretStore.loadSync()) {
                if (!ConfigPolicy.isHostOnly(key)) {
                    merged.set(key, { value, secret: true });
                }
            }
        } catch {
            // Unreadable secret store surfaces on daemon start / config set.
        }
        return merged;
    }

    static async #readStdinValue(): Promise<string> {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        }
        return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/u, "");
    }

    static async #signalRunningDaemonReload(dbPath: string): Promise<boolean> {
        const status = await DaemonLock.status(dbPath);
        if (status === null) return false;
        try {
            process.kill(status.pid, "SIGHUP");
        } catch (cause) {
            if (errnoCode(cause) === "ESRCH") return false;
            throw cause;
        }
        if (status.healthUrl !== undefined) {
            await fetch(status.healthUrl).catch(() => {});
        } else {
            await sleep(STOP_POLL_MS);
        }
        return true;
    }

    static async #configSet(key: string, rawValue: string | undefined): Promise<void> {
        const hostEnv = Service.#cascade?.hostEnv() ?? process.env;
        const { secret } = ConfigPolicy.assertEditable(key, "service", hostEnv, { enforceAllowlist: false });
        const value = ConfigPolicy.validateValue(key, rawValue === undefined ? await Service.#readStdinValue() : rawValue);
        const dbPath = Service.#databasePath();
        const secretStore = new ServiceSecretStore(Service.#hostPaths);
        if (secret) {
            await secretStore.set(key, value);
            if (existsSync(dbPath)) {
                const db = await Service.#openDb(dbPath, false);
                try {
                    await db.service_config_delete.run({ key });
                } finally {
                    await db.close();
                }
            }
        } else {
            const db = await Service.#openDb(dbPath, false);
            try {
                await db.service_config_put.run({ key, value });
            } finally {
                await db.close();
            }
            await secretStore.delete(key);
        }
        const reloaded = await Service.#signalRunningDaemonReload(dbPath);
        const redacted = OperatorConfig.redactValue(key, value, hostEnv);
        process.stdout.write(`${key}=${redacted} (${secret ? "service secret" : "service"}${reloaded ? ", reloaded running daemon" : ""})\n`);
    }

    static async #configUnset(key: string): Promise<void> {
        const hostEnv = Service.#cascade?.hostEnv() ?? process.env;
        ConfigPolicy.assertEditable(key, "service", hostEnv, { enforceAllowlist: false });
        const dbPath = Service.#databasePath();
        const secretStore = new ServiceSecretStore(Service.#hostPaths);
        let removed = (await secretStore.delete(key)).removed;
        if (existsSync(dbPath)) {
            const db = await Service.#openDb(dbPath, false);
            try {
                const existing = await db.service_config_get.get<{ key: string }>({ key });
                if (existing !== undefined) {
                    await db.service_config_delete.run({ key });
                    removed = true;
                }
            } finally {
                await db.close();
            }
        }
        const reloaded = await Service.#signalRunningDaemonReload(dbPath);
        process.stdout.write(`${removed ? "unset" : "not set"}: ${key}${reloaded ? " (reloaded running daemon)" : ""}\n`);
    }

    // {§startup-admission} — client admission does not construct providers.
    static async #start(): Promise<void> {
        const [{ default: DaemonClass }, { default: HttpListener }] = await Promise.all([
            import("./server/Daemon.ts"),
            import("./server/HttpListener.ts"),
        ]);
        const cascade = Service.#cascade;
        if (cascade !== null) {
            const refreshed = cascade.refreshIfChanged({ force: true });
            Service.#applyCascadeDiagnostics(refreshed);
            cascade.pinBindTimeValues();
        }
        const dbPath = Service.#databasePath();
        const host = Service.#requireEnv("PLURNK_HOST");
        // {§http-host} — PLURNK_PORT / PLURNK_SOCKET is the daemon's one listener for all module mounts.
        const port = Number(Service.#requireEnv("PLURNK_PORT"));
        const socketPath = Service.#socketPath();

        const configuration = Service.#configuration;
        await configuration.capture("model-aliases", () => parseAliasesFromEnv());
        const route = await configuration.capture("model", () => resolveActiveRoute());
        const childRoute = await configuration.capture("model-child", () => resolveChildRoute());
        if (route !== null) await configuration.capture("model", () => Service.assertRouteReady(route, process.env, "PLURNK_MODEL"));
        if (childRoute !== null) await configuration.capture("model-child", () => Service.assertRouteReady(childRoute, process.env, "PLURNK_MODEL_CHILD"));

        let daemon: Daemon | null = null;
        let admitted = false;
        let acpUrl = "";
        let healthUrl = "";
        let lockWriteChain = Promise.resolve();

        const queueLockAnnotation = (nextRouteText: string): Promise<void> => {
            if (!admitted || daemon === null) return lockWriteChain;
            const auth = daemon.credentials.face() !== null;
            const overrides = Object.fromEntries(
                Service.#resolvedEntries()
                    .filter((e) => e.overridden)
                    .map((e) => [e.key, { value: e.value, source: e.source }]),
            );
            const restartRequired = (Service.#cascade?.restartRequired ?? []).map((item) => item.message);
            lockWriteChain = lockWriteChain
                .then(() => DaemonLock.annotate(dbPath, {
                    reloadedAt: Date.now(),
                    acpUrl,
                    healthUrl,
                    auth,
                    route: nextRouteText,
                    overrides,
                    restartRequired,
                }))
                .catch(() => {});
            return lockWriteChain;
        };

        const reloadEnvironment = (options?: { readonly force?: boolean }): { readonly generation: number } => {
            if (cascade === null) return { generation: 0 };
            const result = cascade.refreshIfChanged(options);
            if (result.changed) {
                const { routeText: nextRouteText } = Service.#applyCascadeDiagnostics(
                    result,
                    () => DaemonClass.captureReloadableConfiguration(configuration, Service.#hostPaths),
                );
                void queueLockAnnotation(nextRouteText);
            }
            return { generation: cascade.generation };
        };

        // {§startup-admission}: the daemon's one listener wins the configured
        // address (or adopts systemd LISTEN_FDS=1 fd 3) before anything may mutate
        // durable state ({§http-host}). It answers 503 until daemon activation admits it,
        // after every module has started.
        if (Service.#socketActivation.error !== null) {
            throw Service.#socketActivation.error;
        }
        const listener = await HttpListener.bind({
            host,
            port,
            socketPath,
            fd: Service.#socketActivation.fd,
            onHealthProbe: async () => {
                await daemon?.reloadEnvironmentNow();
                await lockWriteChain;
            },
            onActivity: () => {
                daemon?.noteActivity();
            },
        });
        let db: Db | null = null;
        const teardown = new ServiceTeardown(
            async (deadline) => { await daemon?.stop(deadline); },
            ["database close", async () => { await db?.close(); }],
            ["HTTP listener close", async () => { await listener.close(); }],
        );
        try {
            // {§startup-admission}: after listener ownership, persistence
            // and its exclusive owner precede capability activation.
            db = await Service.#openDb(dbPath, true);
            // {§observability-boundary} — the SDK is the plurnk-otel module's, composed and set up with every
            // other first-party module ({§otel-module}); the service loads none directly.
            const configBridge = cascade === null ? undefined : {
                hostEnv: () => cascade.hostEnv(),
                hostSources: () => cascade.hostSources,
                hostEffective: () => cascade.hostEffective,
                sources: () => cascade.sources,
                defaultsMap: () => cascade.defaultsMap,
                setServiceEntries: (entries: ReadonlyMap<string, ServiceConfigOverride>) => cascade.setServiceEntries(entries),
            };
            daemon = new DaemonClass({
                db,
                dbPath,
                nodeModulesPath: Service.#installedNodeModules(),
                hostPaths: Service.#hostPaths,
                http: listener,
                configuration,
                configBridge,
                reloadEnvironment,
            });
            // {§module-lifecycle} — first-party daemon modules compose inside Daemon.start(),
            // and the socket never closes or rebinds between admission and readiness.
            await daemon.start();
            const acpAddr = listener.httpAddress();
            for (const notice of configuration.notices()) process.stderr.write(`plurnk-service: ${notice.message}\n`);
            const authEnabled = daemon.credentials.face() !== null;
            const configuredIssuer = process.env.PLURNK_AUTH_ISSUER;
            process.stderr.write(authEnabled
                ? `plurnk-service: authentication on (OIDC issuer ${(configuredIssuer || "").trim()})\n`
                : "plurnk-service: authentication off (loopback/proxy mode)\n");
            if (acpAddr.port > 0 && acpAddr.socketPath === undefined) {
                for (const warning of Service.startupSecurityWarnings({
                    authenticated: authEnabled,
                    host: acpAddr.host,
                    port: acpAddr.port,
                    issuer: process.env.PLURNK_AUTH_ISSUER,
                })) {
                    process.stderr.write(`${warning}\n`);
                }
            }
            const activeRoute = configuration.captureSync("model", () => resolveActiveRoute());
            const invalidModel = activeRoute === null && Boolean(process.env.PLURNK_MODEL);
            if (activeRoute === null && !invalidModel) {
                process.stderr.write(
                    `plurnk-service: no model configured — choose a profile in ${Service.#hostPaths.configFile}; `
                    + "run plurnk-service config defaults for every installed option. Loops fail legibly until then.\n",
                );
            }
            const routeText = invalidModel ? "invalid model configuration" : activeRoute === null ? "no model" : Service.#formatModelRoute(activeRoute);
            // {§startup-admission} — a URL (IPv6 in brackets, or http+unix:// for UDS), then two JSON strings: exact under spaces.
            if (acpAddr.socketPath !== undefined) {
                const encodedSocket = encodeURIComponent(acpAddr.socketPath);
                acpUrl = `http+unix://${encodedSocket}/acp`;
                healthUrl = `http+unix://${encodedSocket}/health`;
            } else if (acpAddr.port === 0) {
                acpUrl = "http+unix://fd%3A3/acp";
                healthUrl = "";
            } else {
                const hostBracketed = isIPv6(acpAddr.host) ? `[${acpAddr.host}]` : acpAddr.host;
                acpUrl = `http://${hostBracketed}:${acpAddr.port}/acp`;
                healthUrl = `http://${hostBracketed}:${acpAddr.port}/health`;
            }
            const bootActivityGeneration = daemon.activityGeneration;
            admitted = true;
            await queueLockAnnotation(routeText);
            process.stdout.write(`plurnk-service acp=${acpUrl} db=${JSON.stringify(dbPath)} route=${JSON.stringify(routeText)}\n`);

            let shuttingDown = false;
            let idleTimer: ReturnType<typeof setTimeout> | null = null;
            const clearIdleTimer = (): void => {
                if (idleTimer !== null) {
                    clearTimeout(idleTimer);
                    idleTimer = null;
                }
            };
            const shutdown = (): void => {
                shuttingDown = true;
                clearIdleTimer();
                teardown.request(
                    (cause) => {
                        process.exitCode = 1;
                        process.stderr.write(
                            ServiceTeardown.diagnostic("plurnk-service shutdown", cause),
                            () => process.exit(1),
                        );
                    },
                    // {§module-shutdown-order} — a clean teardown ends the process itself: a handle an
                    // abandoned wait left alive must never keep a stopped daemon running (#823).
                    () => process.exit(process.exitCode ?? 0),
                );
            };
            const effectiveIdleThreshold = (currentDaemon: Daemon): number => {
                let idleExitSeconds = 0;
                try {
                    idleExitSeconds = DaemonClass.idleExitSeconds();
                } catch {
                    idleExitSeconds = 0;
                }
                if (idleExitSeconds <= 0) return 0;
                if (currentDaemon.activityGeneration !== bootActivityGeneration) {
                    return idleExitSeconds;
                }
                let passiveSeconds = 0;
                try {
                    passiveSeconds = DaemonClass.passiveIdleExitSeconds();
                } catch {
                    passiveSeconds = 0;
                }
                return passiveSeconds > 0 ? Math.min(idleExitSeconds, passiveSeconds) : idleExitSeconds;
            };
            const armIdleMonitor = (): void => {
                clearIdleTimer();
                if (shuttingDown || daemon === null) return;
                const effectiveIdleSeconds = effectiveIdleThreshold(daemon);
                if (effectiveIdleSeconds <= 0) return;
                const step = Math.min(1000, Math.max(100, Math.floor((effectiveIdleSeconds * 1000) / 4)));
                idleTimer = setTimeout(() => {
                    idleTimer = null;
                    void (async () => {
                        if (shuttingDown || daemon === null) return;
                        const generationBefore = daemon.activityGeneration;
                        const thresholdSeconds = effectiveIdleThreshold(daemon);
                        if (thresholdSeconds <= 0) return;
                        const snapshot = await daemon.quiescence();
                        const finalThresholdSeconds = effectiveIdleThreshold(daemon);
                        if (
                            !shuttingDown
                            && daemon !== null
                            && finalThresholdSeconds > 0
                            && daemon.activityGeneration === generationBefore
                            && snapshot.idle
                            && snapshot.idleSince !== null
                            && Date.now() - Date.parse(snapshot.idleSince) >= finalThresholdSeconds * 1000
                        ) {
                            shuttingDown = true;
                            daemon.announceHibernating({
                                idleSince: snapshot.idleSince,
                                nextWakeAt: snapshot.nextWakeAt,
                            });
                            // {§service-quiescence}: initiate listener close synchronously so incoming
                            // socket-activated SYNs queue in the kernel backlog instead of receiving
                            // 503 service-stopping, while teardown drains open passive observer streams.
                            void listener.close().catch(() => {});
                            process.stderr.write(
                                `plurnk-service: idle for ${finalThresholdSeconds}s (since ${snapshot.idleSince}); hibernating\n`,
                            );
                            shutdown();
                            return;
                        }
                        armIdleMonitor();
                    })().catch((cause: unknown) => {
                        console.error("plurnk-service idle monitor failed:", cause);
                        armIdleMonitor();
                    });
                }, step);
                idleTimer.unref();
            };

            process.on("SIGHUP", () => {
                void (async () => {
                    try {
                        await daemon?.reloadEnvironmentNow({ force: true });
                        await lockWriteChain;
                        armIdleMonitor();
                    } catch (cause) {
                        console.error("plurnk-service SIGHUP reload failed:", cause);
                    }
                })();
            });

            armIdleMonitor();
            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);
        } catch (cause) {
            await teardown.fail(cause);
        }
    }

    // {§startup-admission} SIGTERM to the process that holds the configured database, then wait for it to
    // exit: its own shutdown is bounded by PLURNK_SERVICE_STOP_TIMEOUT_MS ({§module-shutdown-order}).
    static async #stop(): Promise<void> {
        const dbPath = Service.#hostPaths.configuredDatabasePath();
        const pid = await DaemonLock.owner(dbPath);
        if (pid === null) {
            process.stderr.write(`plurnk-service: not running (${dbPath})\n`);
            return;
        }
        try { process.kill(pid, "SIGTERM"); }
        catch (cause) { if (errnoCode(cause) !== "ESRCH") throw cause; }
        while (DaemonLock.alive(pid)) await sleep(STOP_POLL_MS);
        process.stderr.write(`plurnk-service: stopped pid ${pid} (${dbPath})\n`);
    }

    // {§startup-admission} {§operator-config-precedence} Validate configuration, signal SIGHUP to the
    // running daemon, and synchronize through its /health reload barrier.
    static async #reload(): Promise<void> {
        if (Service.#hostPaths.invalidXdg.length > 0) {
            throw new Error(
                `relative XDG variable(s) are invalid and ignored: ${Service.#hostPaths.invalidXdg.join(", ")}`,
            );
        }
        const unavailable = Service.#configuration.notices().filter(({ level }) => level === "warn" || level === "error");
        if (unavailable.length > 0) throw new Error(unavailable.map(({ message }) => message).join("\n"));
        const { active } = Service.#modelConfiguration();
        await Service.#validateConfiguration();

        const candidateDbPaths = [...new Set([Service.#databasePath(), Service.#hostPaths.databaseFile])];
        let dbPath = candidateDbPaths[0];
        let daemonStatus: DaemonStatus | null = null;
        for (const candidate of candidateDbPaths) {
            const found = await DaemonLock.status(candidate);
            if (found !== null) {
                dbPath = candidate;
                daemonStatus = found;
                break;
            }
        }
        if (daemonStatus === null) {
            throw new Error(`daemon is not running (${dbPath})`);
        }
        try {
            process.kill(daemonStatus.pid, "SIGHUP");
        } catch (cause) {
            if (errnoCode(cause) === "ESRCH") throw new Error(`daemon is not running (${dbPath})`, { cause });
            throw cause;
        }
        if (daemonStatus.healthUrl !== undefined && daemonStatus.healthUrl.length > 0) {
            if (daemonStatus.healthUrl.startsWith("http+unix://")) {
                await new Promise<void>((resolvePromise) => {
                    try {
                        const parsed = new URL(daemonStatus.healthUrl!);
                        const unixPath = decodeURIComponent(parsed.hostname);
                        const req = httpRequest({ socketPath: unixPath, path: parsed.pathname || "/health", method: "GET" }, (res) => {
                            res.resume();
                            res.once("end", () => resolvePromise());
                        });
                        req.once("error", () => resolvePromise());
                        req.end();
                    } catch {
                        resolvePromise();
                    }
                });
            } else {
                await fetch(daemonStatus.healthUrl).catch(() => {});
            }
        } else {
            await sleep(STOP_POLL_MS);
        }
        const updated = (await DaemonLock.status(dbPath)) ?? daemonStatus;
        const staleFiles = Service.staleOperatorFiles(updated, Service.#operatorFiles());
        const restartRequired = Service.formatRestartRequired(updated, staleFiles);
        for (const notice of Service.#configuration.notices()) process.stderr.write(`${notice.message}\n`);
        if (restartRequired !== null) process.stderr.write(`${restartRequired}\n`);
        process.stdout.write(`reloaded: pid ${updated.pid} (model=${updated.route ?? Service.#formatModelRoute(active)})\n`);
    }

    static isSecretKey(key: string, env: NodeJS.ProcessEnv = process.env): boolean {
        return OperatorConfig.isSecretKey(key, env);
    }

    static redactValue(key: string, rawValue: string, env: NodeJS.ProcessEnv = process.env): string {
        return OperatorConfig.redactValue(key, rawValue, env);
    }

    static detectCredentialDrift(
        initialEnv: NodeJS.ProcessEnv,
        files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
        env: NodeJS.ProcessEnv = process.env,
    ): ConfigurationError[] {
        const errors: ConfigurationError[] = [];
        const seen = new Set<string>();
        for (const { path, content } of files) {
            const parsed = parseEnv(content);
            for (const [key, fileValue] of Object.entries(parsed)) {
                if (fileValue === undefined || fileValue.length === 0) continue;
                if (!Service.isSecretKey(key, env)) continue;
                const shellValue = initialEnv[key];
                if (shellValue === undefined || shellValue.length === 0 || shellValue === fileValue) continue;
                const id = `${key}\0${path}`;
                if (seen.has(id)) continue;
                seen.add(id);
                errors.push(new ConfigurationError(
                    key,
                    `Credential drift for \`${key}\`: process environment and ${path} have different values (process environment wins in this cascade; keep each credential in one authoritative store).`,
                ));
            }
        }
        return errors;
    }

    static #fileMtimeMs(path: string): number | null {
        try {
            return existsSync(path) ? statSync(path).mtimeMs : null;
        } catch {
            return null;
        }
    }

    // {§installation} {§operator-config-precedence}: operator files hot-reload in a running daemon,
    // advancing `reloadedAt`; files newer than `reloadedAt ?? startedAt` have not yet been reloaded,
    // and bind-time key changes or boot-override drift require a daemon restart.
    static staleOperatorFiles(
        daemonStatus: DaemonStatus | null,
        files: readonly string[],
        mtimeMs: (path: string) => number | null = Service.#fileMtimeMs,
    ): string[] {
        const baseline = daemonStatus?.reloadedAt ?? daemonStatus?.startedAt;
        if (baseline === undefined) return [];
        const out: string[] = [];
        for (const file of new Set(files)) {
            const mtime = mtimeMs(file);
            if (mtime !== null && mtime > baseline) out.push(file);
        }
        return out;
    }

    static formatRestartRequired(
        daemonStatus: DaemonStatus | null,
        staleFiles: readonly string[],
        overridesDiffer = false,
    ): string | null {
        if (daemonStatus === null) return null;
        if (daemonStatus.restartRequired !== undefined && daemonStatus.restartRequired.length > 0) {
            return `restart required: ${daemonStatus.restartRequired.join(" ")}`;
        }
        if (staleFiles.length > 0) {
            return `restart required: ${staleFiles.join(", ")} modified after daemon (pid ${daemonStatus.pid}) started; restart the daemon for changes to take effect`;
        }
        if (overridesDiffer) {
            return `restart required: current configuration differs from running daemon (pid ${daemonStatus.pid}); restart the daemon for changes to take effect`;
        }
        return null;
    }

    static #probeSystemdUnit(scope: "user" | "system"): SystemdUnitProbeResult | null {
        try {
            const args = [
                ...(scope === "user" ? ["--user"] : []),
                "show",
                "--property=ActiveState,SubState,MainPID",
                "--",
                "plurnk.service",
            ];
            const out = execFileSync("systemctl", args, {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            });
            const props = new Map<string, string>();
            for (const line of out.split("\n")) {
                const eq = line.indexOf("=");
                if (eq > 0) props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
            }
            const activeState = props.get("ActiveState");
            const subState = props.get("SubState");
            const rawPid = Number(props.get("MainPID") ?? "0");
            const mainPid = Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
            return {
                ...(activeState ? { activeState } : {}),
                ...(subState ? { subState } : {}),
                ...(mainPid !== undefined ? { mainPid } : {}),
            };
        } catch {
            return null;
        }
    }

    // {§installation}: report installed user and system systemd units and whether either unit's MainPID owns the daemon.
    static inspectSystemdUnits({
        userUnitPath = Service.#hostPaths.userSystemdUnitFile,
        systemUnitPath = Service.#hostPaths.systemSystemdUnitFile,
        daemonPid = null,
        exists = existsSync,
        probe = Service.#probeSystemdUnit,
    }: {
        readonly userUnitPath?: string;
        readonly systemUnitPath?: string;
        readonly daemonPid?: number | null;
        readonly exists?: (path: string) => boolean;
        readonly probe?: (scope: "user" | "system") => SystemdUnitProbeResult | null;
    } = {}): SystemdUnitInspection[] {
        const units: SystemdUnitInspection[] = [];
        for (const [scope, path] of [
            ["user", userUnitPath],
            ["system", systemUnitPath],
        ] as const) {
            if (!exists(path)) {
                units.push({ scope, path, installed: false, ownsDaemon: false });
                continue;
            }
            const probed = probe(scope);
            const mainPid = probed?.mainPid !== undefined && probed.mainPid > 0 ? probed.mainPid : undefined;
            const ownsDaemon = daemonPid != null && daemonPid > 0 && mainPid === daemonPid;
            units.push({
                scope,
                path,
                installed: true,
                ...(probed?.activeState ? { activeState: probed.activeState } : {}),
                ...(probed?.subState ? { subState: probed.subState } : {}),
                ...(mainPid !== undefined ? { mainPid } : {}),
                ownsDaemon,
            });
        }
        return units;
    }

    static formatSystemdLines(
        units: readonly SystemdUnitInspection[],
        daemonPid: number | null = null,
    ): string[] {
        const installed = units.filter((u) => u.installed);
        if (installed.length === 0) return ["systemd: no unit installed"];
        return installed.map((unit) => {
            const state = unit.activeState
                ? unit.subState ? `${unit.activeState} (${unit.subState})` : unit.activeState
                : "installed";
            const details = [state];
            if (unit.mainPid !== undefined) details.push(`main pid ${unit.mainPid}`);
            if (unit.ownsDaemon) {
                details.push("owns daemon");
            } else if ((daemonPid != null && daemonPid > 0) || installed.length > 1) {
                details.push("does not own daemon");
            }
            return `systemd ${unit.scope} unit: ${unit.path} (${details.join(", ")})`;
        });
    }

    static #probeLaunchdAgent(): LaunchdAgentProbeResult | null {
        const uid = process.getuid?.();
        if (uid === undefined) return null;
        try {
            const out = execFileSync("launchctl", ["print", `gui/${String(uid)}/plurnk`], {
                encoding: "utf8",
                stdio: ["ignore", "pipe", "ignore"],
            });
            const stateMatch = /^\s*state\s*=\s*([^\r\n]+)/mu.exec(out);
            const pidMatch = /^\s*pid\s*=\s*(\d+)/mu.exec(out);
            const state = stateMatch?.[1]?.trim();
            const rawPid = pidMatch?.[1] !== undefined ? Number(pidMatch[1]) : 0;
            const pid = Number.isSafeInteger(rawPid) && rawPid > 0 ? rawPid : undefined;
            return {
                ...(state ? { state } : {}),
                ...(pid !== undefined ? { pid } : {}),
            };
        } catch {
            return null;
        }
    }

    // {§installation}: report installed macOS launchd user LaunchAgent and whether its PID owns the daemon.
    static inspectLaunchdAgent({
        agentPath = Service.#hostPaths.userLaunchdAgentFile,
        daemonPid = null,
        exists = existsSync,
        probe = Service.#probeLaunchdAgent,
    }: {
        readonly agentPath?: string;
        readonly daemonPid?: number | null;
        readonly exists?: (path: string) => boolean;
        readonly probe?: () => LaunchdAgentProbeResult | null;
    } = {}): LaunchdAgentInspection {
        if (!exists(agentPath)) {
            return { path: agentPath, installed: false, ownsDaemon: false };
        }
        const probed = probe();
        const pid = probed?.pid !== undefined && probed.pid > 0 ? probed.pid : undefined;
        const ownsDaemon = daemonPid != null && daemonPid > 0 && pid === daemonPid;
        return {
            path: agentPath,
            installed: true,
            ...(probed?.state ? { state: probed.state } : {}),
            ...(pid !== undefined ? { pid } : {}),
            ownsDaemon,
        };
    }

    static formatLaunchdLine(
        agent: LaunchdAgentInspection,
        daemonPid: number | null = null,
    ): string {
        if (!agent.installed) return "launchd: no user agent installed";
        const details = [agent.state ?? "installed"];
        if (agent.pid !== undefined) details.push(`pid ${String(agent.pid)}`);
        if (agent.ownsDaemon) {
            details.push("owns daemon");
        } else if (daemonPid != null && daemonPid > 0) {
            details.push("does not own daemon");
        }
        return `launchd user agent: ${agent.path} (${details.join(", ")})`;
    }

    static #operatorFiles(): string[] {
        const configFile = Service.#configFileArg();
        return [
            ...(configFile === null ? [] : [resolve(configFile)]),
            Service.#hostPaths.configFile,
            Service.#hostPaths.localConfigFile,
        ];
    }

    static #resolvedEntries(): Array<{
        readonly key: string;
        readonly value: string;
        readonly source: string;
        readonly overridden: boolean;
    }> {
        const entries: Array<{
            readonly key: string;
            readonly value: string;
            readonly source: string;
            readonly overridden: boolean;
        }> = [];
        const sources = Service.#cascade?.sources;
        for (const key of Object.keys(process.env).toSorted()) {
            const rawValue = process.env[key];
            if (rawValue === undefined) continue;
            const source = sources?.get(key) ?? "process environment";
            const def = Service.#defaultsMap.get(key);
            const fromLayer = source !== "process environment" && !source.startsWith("defaults (");
            const isProviderKey = !key.startsWith("PLURNK_") && ExecEnv.ownSecretTest(process.env)(key);
            if (def === undefined && !Service.#declares(key) && !fromLayer && !key.startsWith("OTEL_") && !isProviderKey) {
                continue;
            }
            const overridden = def === undefined || rawValue !== def.value || !source.startsWith("defaults (");
            const value = Service.redactValue(key, rawValue);
            entries.push({ key, value, source, overridden });
        }
        return entries;
    }

    static async #liveDaemonStatus(dbPath: string): Promise<DaemonStatus | null> {
        const initial = await DaemonLock.status(dbPath);
        if (
            initial !== null
            && initial.healthUrl !== undefined
            && Service.staleOperatorFiles(initial, Service.#operatorFiles()).length > 0
        ) {
            await fetch(initial.healthUrl).catch(() => {});
            return (await DaemonLock.status(dbPath)) ?? initial;
        }
        return initial;
    }

    static async #configStatus(showAll = false, json = false): Promise<void> {
        const diagnostics = Service.#configuration;
        const aliases = await diagnostics.capture("model-aliases", () => parseAliasesFromEnv());
        const active = await diagnostics.capture("model", () => resolveActiveRoute());
        const child = await diagnostics.capture("model-child", () => resolveChildRoute());
        if (active !== null) await diagnostics.capture("model", () => Service.assertRouteReady(active, process.env, "PLURNK_MODEL"));
        if (child !== null) await diagnostics.capture("model-child", () => Service.assertRouteReady(child, process.env, "PLURNK_MODEL_CHILD"));
        const dbPath = Service.#databasePath();
        const daemonStatus = await Service.#liveDaemonStatus(dbPath);
        const systemdUnits = Service.inspectSystemdUnits({ daemonPid: daemonStatus?.pid ?? null });
        const launchdAgent = Service.inspectLaunchdAgent({ daemonPid: daemonStatus?.pid ?? null });
        const entries = Service.#resolvedEntries();
        const overridden = entries.filter((e) => e.overridden);
        const currentOverridesMap = Object.fromEntries(overridden.map((e) => [e.key, { value: e.value, source: e.source }]));
        const daemonOverridesDiffer = daemonStatus?.overrides !== undefined
            && JSON.stringify(daemonStatus.overrides) !== JSON.stringify(currentOverridesMap);
        const staleFiles = Service.staleOperatorFiles(daemonStatus, Service.#operatorFiles());
        const restartRequired = Service.formatRestartRequired(daemonStatus, staleFiles, daemonOverridesDiffer);
        const modelText = active === null && process.env.PLURNK_MODEL ? "invalid configuration" : Service.#formatModelRoute(active);
        if (json) {
            process.stdout.write(`${JSON.stringify({
                configFile: Service.#hostPaths.configFile,
                localConfigFile: Service.#hostPaths.localConfigFile,
                database: dbPath,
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
                entries: showAll ? entries : overridden,
            }, null, 2)}\n`);
        } else if (showAll) {
            const lines = entries.map((e) => `${e.key}=${e.value}  # ${e.source}`);
            process.stdout.write(`${lines.join("\n")}\n`);
        } else {
            const explicitFiles = Service.#envFileArgs().map(({ path }) => resolve(Service.#hostPaths.expandUserPath(path)));
            const configFile = Service.#configFileArg();
            const daemonLine = daemonStatus === null
                ? `daemon: not running (${dbPath})`
                : `daemon: running (pid ${daemonStatus.pid}${daemonStatus.acpUrl ? `, acp=${daemonStatus.acpUrl}` : ""}${daemonStatus.healthUrl ? `, health=${daemonStatus.healthUrl}` : ""}${daemonStatus.auth === undefined ? "" : `, auth=${daemonStatus.auth ? "on" : "off"}`}${daemonStatus.route ? `, model=${daemonStatus.route}` : ""})`;
            const daemonOverrideEntries = daemonStatus?.overrides === undefined ? [] : Object.entries(daemonStatus.overrides);
            const lines = [
                `config: ${Service.#hostPaths.configFile} (${existsSync(Service.#hostPaths.configFile) ? "present" : "absent"})`,
                daemonLine,
                ...(restartRequired === null ? [] : [restartRequired]),
                ...(process.platform === "darwin"
                    ? [Service.formatLaunchdLine(launchdAgent, daemonStatus?.pid ?? null)]
                    : Service.formatSystemdLines(systemdUnits, daemonStatus?.pid ?? null)),
                "sources (low -> high):",
                "  package .env.defaults floor",
                `  ${Service.#hostPaths.configFile}${existsSync(Service.#hostPaths.configFile) ? "" : " (absent)"}`,
                ...(existsSync(Service.#hostPaths.localConfigFile) ? [`  ${Service.#hostPaths.localConfigFile}`] : []),
                ...(configFile === null ? [] : [`  ${resolve(configFile)}${existsSync(configFile) ? "" : " (absent)"}`]),
                ...explicitFiles.map((path) => `  ${path}${existsSync(path) ? "" : " (absent)"}`),
                "  process environment",
                "  CLI flags",
                "  service tier (plurnk.db + encrypted secrets)",
                `model: ${modelText}`,
                `declared aliases: ${aliases === null ? "unavailable" : aliases.length === 0 ? "none" : aliases.map(({ alias }) => alias).join(", ")}`,
                `database: ${dbPath}`,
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
        for (const notice of diagnostics.notices()) process.stderr.write(`${notice.message}\n`);
    }

    static async #configCheck(): Promise<void> {
        if (Service.#hostPaths.invalidXdg.length > 0) {
            throw new Error(
                `relative XDG variable(s) are invalid and ignored: ${Service.#hostPaths.invalidXdg.join(", ")}`,
            );
        }
        const unavailable = Service.#configuration.notices().filter(({ level }) => level === "warn" || level === "error");
        if (unavailable.length > 0) throw new Error(unavailable.map(({ message }) => message).join("\n"));
        const { aliases, active } = Service.#modelConfiguration();
        await Service.#validateConfiguration();
        const daemonStatus = await Service.#liveDaemonStatus(Service.#databasePath());
        const staleFiles = Service.staleOperatorFiles(daemonStatus, Service.#operatorFiles());
        const restartRequired = Service.formatRestartRequired(daemonStatus, staleFiles);
        for (const notice of Service.#configuration.notices()) process.stderr.write(`${notice.message}\n`);
        if (restartRequired !== null) process.stderr.write(`${restartRequired}\n`);
        process.stdout.write([
            "configuration valid",
            `config: ${Service.#hostPaths.configFile}`,
            `model: ${Service.#formatModelRoute(active)}`,
            `declared aliases: ${aliases.length === 0 ? "none" : aliases.map(({ alias }) => alias).join(", ")}`,
            `database: ${Service.#databasePath()}`,
            "provider requests: none",
            "",
        ].join("\n"));
    }

    static async #configEdit(): Promise<void> {
        const editor = process.env.VISUAL || process.env.EDITOR;
        if (editor === undefined || editor.length === 0) {
            throw new Error(
                `VISUAL and EDITOR are unset; edit ${Service.#hostPaths.configFile}, `
                + "then run plurnk-service config check",
            );
        }
        await new Promise<void>((resolvePromise, rejectPromise) => {
            // VISUAL/EDITOR conventionally permits a shell command with flags.
            // Keep the user-owned command semantics, but pass the config path as
            // a quoted positional so whitespace and shell characters stay data.
            const child = spawn(
                "/bin/sh",
                ["-c", `${editor} "$1"`, "plurnk-service config edit", Service.#hostPaths.configFile],
                { stdio: "inherit" },
            );
            child.once("error", rejectPromise);
            child.once("exit", (code, signal) => {
                if (code === 0) resolvePromise();
                else rejectPromise(new Error(`${editor} exited ${code ?? `on ${signal ?? "unknown signal"}`}`));
            });
        });
    }

    static startupSecurityWarnings(options: {
        readonly authenticated: boolean;
        readonly host: string;
        readonly port: number;
        readonly issuer: string | undefined;
    }): readonly string[] {
        const normalizedHost = options.host.toLowerCase();
        const loopback = normalizedHost === "127.0.0.1"
            || normalizedHost === "::1"
            || normalizedHost === "[::1]"
            || normalizedHost === "localhost";
        if (loopback) return [];
        const hostBracketed = isIPv6(options.host) ? `[${options.host}]` : options.host;
        if (!options.authenticated) {
            return [
                `plurnk-service: warning: listening unauthenticated on non-loopback ${hostBracketed}:${options.port}; configure PLURNK_AUTH_ISSUER or front remote access with an authenticating TLS proxy`,
            ];
        }
        const httpsIssuer = (options.issuer ?? "").trim().toLowerCase().startsWith("https://");
        if (!httpsIssuer) {
            return [
                `plurnk-service: warning: listening on non-loopback ${hostBracketed}:${options.port} without HTTPS PLURNK_AUTH_ISSUER; front remote access with TLS`,
            ];
        }
        return [];
    }

    static async main(): Promise<void> {
        {
            const { default: HttpListener } = await import("./server/HttpListener.ts");
            try {
                Service.#socketActivation = {
                    fd: HttpListener.consumeSocketActivation(process.env, process.pid),
                    error: null,
                };
            } catch (error) {
                Service.#socketActivation = { fd: null, error };
            }
        }
        const bootEnv = OperatorEnvCascade.snapshotEnv(process.env);
        const envFiles = Service.#envFileArgs().map(({ path, required }) => ({
            path: Service.#hostPaths.expandUserPath(path),
            required,
        }));
        const configFile = Service.#configFileArg();

        // A flag is a knob's spelling for one invocation: the service's own panel, and the keys it
        // shares with every client ({§operator-config-precedence}), which contracts declares.
        const flagDescriptors = await ServiceHelp.flags();
        const flagOptions: Record<string, { type: "string" }> = {};
        for (const f of flagDescriptors) {
            flagOptions[f.flagName.replace(/^--/, "")] = { type: "string" };
        }

        const usage = ServiceHelp.format(flagDescriptors);

        const { positionals, values } = parseArgs({
            allowPositionals: true,
            strict: false,
            options: {
                help: { type: "boolean", short: "h" },
                version: { type: "boolean", short: "v" },
                config: { type: "string" },
                json: { type: "boolean" },
                workspace: { type: "string" },
                requiem: { type: "boolean" },
                ...flagOptions,
            },
        });

        const cliFlags = new Map<string, CliFlagOverride>();
        for (const f of flagDescriptors) {
            const key = f.flagName.replace(/^--/, "");
            const v = values[key];
            if (typeof v === "string") {
                cliFlags.set(f.envName, { value: v, flagName: f.flagName });
            }
        }

        try {
            OperatorEnvCascade.applyBootFiles({
                bootEnv,
                envFiles,
                configFile,
                localConfigFile: Service.#hostPaths.localConfigFile,
                operatorConfigFile: Service.#hostPaths.configFile,
                cliFlags,
                env: process.env,
            });
        } catch (cause) {
            if (cause instanceof Error && "exitCode" in cause && typeof cause.exitCode === "number") {
                Service.#die(cause.exitCode, cause.message);
            }
            throw cause;
        }
        Service.#hostPaths = new HostPaths();

        if (values.help) { process.stdout.write(usage); process.exit(0); }
        const buildInfo = await getBuildInfo();
        if (values.version) {
            process.stdout.write(`${formatBuildInfo(buildInfo)}\n`);
            process.exit(0);
        }

        const defaultsFiles = await EnvDefaults.collect(
            Service.#projectRoot, Service.#installedNodeModules(),
        );
        const mergedDefaults = EnvDefaults.merge(defaultsFiles);
        Service.#defaultsMap = mergedDefaults;
        // {§model-catalog-cache} — load cached models.dev snapshot if present.
        try { loadCatalogCache(Service.#hostPaths.modelsCacheFile); } catch { /* ignore unreadable cache on boot */ }
        // {§operator-config-precedence} — the operator's files, never the process environment.
        const declares = EnvCatalog.declares(defaultsFiles);
        Service.#declares = declares;
        const command = typeof positionals[0] === "string" ? positionals[0] : "start";
        const action = typeof positionals[1] === "string" ? positionals[1] : null;
        // {§startup-admission}: `start` must win the HTTP listener before touching SQLite;
        // Daemon.start() hydrates persisted service overrides after binding the port and opening the DB.
        const initialServiceEntries = command === "start"
            ? new Map<string, ServiceConfigOverride>()
            : Service.#loadPersistedServiceEntriesSync(Service.#databasePath());
        const cascade = new OperatorEnvCascade({
            bootEnv,
            cliFlags,
            envFiles,
            configFile,
            localConfigFile: Service.#hostPaths.localConfigFile,
            operatorConfigFile: Service.#hostPaths.configFile,
            defaultsMap: mergedDefaults,
            declares,
            serviceEntries: initialServiceEntries,
            env: process.env,
        });
        Service.#cascade = cascade;
        const initialReload = cascade.refreshIfChanged({ force: true });
        for (const { key, file } of initialReload.undeclared) Service.#configuration.undeclared(key, file);
        for (const err of initialReload.parseErrors) Service.#configuration.record("operator-env", err);
        for (const drift of Service.detectCredentialDrift(bootEnv, initialReload.operatorFiles, process.env)) {
            Service.#configuration.record("credentials", drift);
        }
        for (const shadow of initialReload.serviceShadows) {
            Service.#configuration.serviceShadow(shadow.key, shadow.hostSource, shadow.message);
        }

        let name = command;
        let handler: (() => Promise<void>) | null = null;
        if (command === "start" || command === "migrate") {
            if (positionals.length > 1) Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}`);
            await Service.#ensureOperatorConfig();
            handler = command === "start" ? Service.#start : Service.#migrate;
        } else if (command === "stop") {
            if (positionals.length > 1) Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}`);
            handler = Service.#stop;
        } else if (command === "reload") {
            if (positionals.length > 1) Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}`);
            handler = Service.#reload;
        } else if (command === "update") {
            if (positionals.length > 1) Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}`);
            handler = async () => {
                const result = await ServiceUpdater.run({ hostPaths: Service.#hostPaths, buildInfo });
                process.stdout.write(`${ServiceUpdater.formatReport(result)}\n`);
            };
        } else if (command === "config") {
            name = action === null ? "config" : `config ${action}`;
            if (action === "set") {
                if (positionals.length < 3 || positionals.length > 4) {
                    Service.#die(64, "usage: plurnk-service config set <KEY> [<VALUE>]");
                }
                const key = positionals[2];
                const rawValue = positionals.length === 4 ? positionals[3] : undefined;
                handler = () => Service.#configSet(key, rawValue);
            } else if (action === "unset") {
                if (positionals.length !== 3) {
                    Service.#die(64, "usage: plurnk-service config unset <KEY>");
                }
                const key = positionals[2];
                handler = () => Service.#configUnset(key);
            } else {
                if (positionals.length > 2) Service.#die(64, `unexpected arguments: ${positionals.slice(2).join(" ")}`);
                if (action === "defaults") {
                    handler = async () => {
                        process.stdout.write(EnvDefaults.renderCatalog(defaultsFiles));
                        for (const notice of Service.#configuration.notices()) process.stderr.write(`${notice.message}\n`);
                    };
                } else if (action === "edit") {
                    await Service.#ensureOperatorConfig();
                    handler = Service.#configEdit;
                } else if (action === "check") {
                    handler = Service.#configCheck;
                } else if (action === "show") {
                    handler = () => Service.#configStatus(true, values.json === true);
                } else if (action === null) {
                    handler = () => Service.#configStatus(false, values.json === true);
                }
            }
        } else if (command === "share") {
            if (positionals.length > 3) Service.#die(64, `unexpected arguments: ${positionals.slice(3).join(" ")}`);
            const workspace = values.workspace;
            if (workspace !== undefined && (typeof workspace !== "string" || !/^[1-9]\d*$/u.test(workspace))) Service.#die(64, "--workspace takes a workspace id");
            handler = async () => {
                const dbPath = typeof positionals[1] === "string" ? positionals[1] : Service.#hostPaths.configuredDatabasePath();
                const folder = typeof positionals[2] === "string" ? positionals[2] : Service.#hostPaths.shareFolder();
                const provider = values.requiem === true
                    ? await (await import("./core/ProviderInstantiate.ts")).default.loadActiveProvider()
                    : undefined;
                if (provider === null) throw new Error("no active provider - set PLURNK_MODEL; a requiem needs a witness to testify");
                const [{ Share }, { default: EvidenceReader }] = await Promise.all([
                    import("@plurnk/plurnk-digest"),
                    import("@plurnk/plurnk-service/evidence"),
                ]);
                const shared = await Share.write({ openEvidence: EvidenceReader.open,
                    dbPath, folder, requiem: provider,
                    ...(typeof workspace === "string" ? { workspaceId: Number(workspace) } : {}),
                });
                process.stdout.write(`${shared.folder}\n`);
                process.stderr.write("share: this holds what the models saw and wrote, unredacted; review it before sending.\n");
            };
        } else if (command === "requiem") {
            if (positionals.length !== 3) Service.#die(64, `requiem takes <file.db> <folder>\n\n${usage}`);
            handler = async () => {
                const [{ Digest }, { default: EvidenceReader }, { default: ProviderInstantiate }] = await Promise.all([
                    import("@plurnk/plurnk-digest"),
                    import("@plurnk/plurnk-service/evidence"),
                    import("./core/ProviderInstantiate.ts"),
                ]);
                const { path, reportPath, sessions } = await Digest.requiem({ openEvidence: EvidenceReader.open, dbPath: positionals[1], digestDir: positionals[2], provider: await ProviderInstantiate.loadActiveProvider() });
                process.stdout.write(`requiem: interviewed ${sessions} session(s) -> ${path}, ${reportPath}\n`);
            };
        }
        if (handler === null) Service.#die(64, `unknown command: ${positionals.join(" ")}\n\n${usage}`);

        process.stderr.write(`plurnk-service: ${formatBuildInfo(buildInfo)}\n`);
        try { await handler(); }
        catch (cause) {
            process.stderr.write(ServiceTeardown.diagnostic(name, cause));
            process.exit(errnoCode(cause) === "EADDRINUSE" ? 75 : 1);
        }
    }
}

if (import.meta.main) {
    await Service.main();
}
