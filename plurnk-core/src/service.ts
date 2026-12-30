#!/usr/bin/env node

// oxlint-disable-next-line import/no-unassigned-import -- {§startup-admission}: it must evaluate before every later import
import "./config/runtime-guard.ts";
import { parseArgs } from "node:util";
import { existsSync, mkdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { isIPv6 } from "node:net";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { errnoCode, isRecord } from "@plurnk/plurnk-contracts";
import type { loadCatalogCache as LoadCatalogCacheFn } from "@plurnk/plurnk-models";
import type * as ProvidersModule from "@plurnk/plurnk-providers";
import type { Db } from "./sql/Db.ts";
import { sqlFunctionPaths } from "./sql/sql-functions.ts";
import { sqliteSynchronous, sqliteWorker } from "./sql/sqlite-synchronous.ts";
import type Daemon from "./server/Daemon.ts";
import DaemonLock, { type DaemonStatus } from "./server/DaemonLock.ts";
import ServiceHelp from "./server/ServiceHelp.ts";
import EnvDefaults from "./config/env-defaults.ts";
import EnvCatalog from "./config/env-catalog.ts";
import HostPaths from "./config/HostPaths.ts";
import OperatorConfig from "./config/OperatorConfig.ts";
import type OperatorEnvCascade from "./config/OperatorEnvCascade.ts";
import type { CascadeReloadResult, CliFlagOverride, ServiceConfigOverride } from "./config/OperatorEnvCascade.ts";
import Meta, { ConfigurationError } from "@plurnk/plurnk-meta";
import type { ProviderSpec } from "@plurnk/plurnk-providers";
import ConfigurationDiagnostics from "./server/ConfigurationDiagnostics.ts";
import { workspacePaths } from "./config/AgentRoots.ts";
import { formatBuildInfo, getBuildInfo } from "./build-info.ts";
import ServiceTeardown from "./server/ServiceTeardown.ts";
import type * as CliCommandsModule from "./server/ServiceCliCommands.ts";
import type { ResolvedCliConfigEntry } from "./server/ServiceCliCommands.ts";
import {
    detectCredentialDrift,
    fileMtimeMs,
    formatLaunchdLine,
    formatRestartRequired,
    formatSystemdLines,
    inspectLaunchdAgent,
    inspectSystemdUnits,
    probeLaunchdAgent,
    probeSystemdUnit,
    staleOperatorFiles,
    startupSecurityWarnings,
    type LaunchdAgentInspection,
    type LaunchdAgentProbeResult,
    type SystemdUnitInspection,
    type SystemdUnitProbeResult,
} from "./server/ServiceSupervision.ts";

export type {
    LaunchdAgentInspection,
    LaunchdAgentProbeResult,
    SystemdUnitInspection,
    SystemdUnitProbeResult,
};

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
    "project-root-confinement",
    "file-creation",
    "effect-policy",
    "proposal-policy",
    "host-effect-burst",
    "wait",
    "workspace-files",
    "execution",
    "local-probe",
    "client-config",
    "updater",
    "notifications",
    "idle-hibernation",
    "retention",
    "storage",
    "usage",
    "workspace-config",
    "provider-attribution",
    "provider-credentials",
]);

const isProvidersModule = (mod: unknown): mod is typeof ProvidersModule =>
    isRecord(mod) && typeof mod.routeReadiness === "function";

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
    static #localRequire = createRequire(import.meta.url);
    static #providersModule: typeof ProvidersModule | null = null;
    static #cliCommandsModule: typeof CliCommandsModule | null = null;

    static #providers(): typeof ProvidersModule {
        if (Service.#providersModule === null) {
            const loaded: unknown = Service.#localRequire("@plurnk/plurnk-providers");
            if (!isProvidersModule(loaded)) {
                throw new Error("Failed to load @plurnk/plurnk-providers.");
            }
            Service.#providersModule = loaded;
        }
        return Service.#providersModule;
    }

    static async #loadCliDependencies(): Promise<{
        readonly OperatorEnvCascade: typeof OperatorEnvCascade;
        readonly providers: typeof ProvidersModule;
        readonly cliCommands: typeof CliCommandsModule;
        readonly loadCatalogCache: typeof LoadCatalogCacheFn;
    }> {
        const [{ default: OperatorEnvCascadeClass }, providers, cliCommands, models] = await Promise.all([
            import("./config/OperatorEnvCascade.ts"),
            import("@plurnk/plurnk-providers"),
            import("./server/ServiceCliCommands.ts"),
            import("@plurnk/plurnk-models"),
        ]);
        Service.#providersModule = providers;
        Service.#cliCommandsModule = cliCommands;
        return {
            OperatorEnvCascade: OperatorEnvCascadeClass,
            providers,
            cliCommands,
            loadCatalogCache: models.loadCatalogCache,
        };
    }

    static #cliCommands(): typeof CliCommandsModule {
        if (Service.#cliCommandsModule === null) {
            throw new Error("Service CLI commands module was not loaded.");
        }
        return Service.#cliCommandsModule;
    }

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
        const out: Array<{ path: string; required: boolean }> = [];
        const argv = process.argv.slice(2);
        for (let i = 0; i < argv.length; i += 1) {
            const a = argv[i] ?? "";
            if (a === "--") break;
            const next = argv[i + 1];
            if (a.startsWith("--env-file-if-exists=")) {
                out.push({ path: a.slice(a.indexOf("=") + 1), required: false });
            } else if (a === "--env-file-if-exists" && next !== undefined) {
                out.push({ path: next, required: false });
                i += 1;
            } else if (a.startsWith("--env-file=")) {
                out.push({ path: a.slice(a.indexOf("=") + 1), required: true });
            } else if (a === "--env-file" && next !== undefined) {
                out.push({ path: next, required: true });
                i += 1;
            }
        }
        return out;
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
        const { candidatesOfSpec, formatModelReadinessCauses, routeReadiness } = Service.#providers();
        for (const candidate of candidatesOfSpec(route)) {
            let readiness;
            try {
                readiness = routeReadiness(candidate, env);
            } catch (cause) {
                if (cause instanceof ConfigurationError) throw cause;
                const errKey = cause instanceof Error && "key" in cause && typeof cause.key === "string"
                    ? cause.key
                    : key;
                throw new ConfigurationError(errKey, cause instanceof Error ? cause.message : String(cause));
            }
            if (readiness === null || readiness.ready) continue;
            const requirements = formatModelReadinessCauses(readiness);
            const label = candidate.alias === undefined
                ? `${candidate.provider}/${candidate.model}`
                : `${candidate.alias} (${candidate.provider}/${candidate.model})`;
            throw new ConfigurationError(
                key,
                `${key} selects ${label}, which requires ${requirements} in the daemon environment.`,
            );
        }
    }

    static #modelConfiguration(): {
        readonly aliases: ReturnType<(typeof ProvidersModule)["parseAliasesFromEnv"]>;
        readonly active: ReturnType<(typeof ProvidersModule)["resolveActiveRoute"]>;
    } {
        const { parseAliasesFromEnv, resolveActiveRoute, resolveChildRoute } = Service.#providers();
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
        await ServiceModules.validateConfiguration(
            workspacePaths(Service.#hostPaths, process.cwd()).configurationRoots.map(({ directory }) => directory),
            dirname(Service.#installedNodeModules()),
        );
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
        const { default: SqlRite } = await import("@possumtech/sqlrite");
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
            const baseline = /precedes the 13\.0\.0 support floor|is newer than this build/.test(diagnosis)
                ? ` — ${diagnosis}`
                : /^no such (?:column|table)\b|\bhas no column named\b/.test(diagnosis)
                    ? " — the database shape disagrees with its schema version: point PLURNK_SERVICE_DB_PATH at a new file or move the database and its -wal and -shm sidecars aside once every daemon holding it has stopped"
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
        const { parseAliasesFromEnv, resolveActiveRoute, resolveChildRoute } = Service.#providers();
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

    static #loadPersistedServiceEntriesSync(dbPath: string): Map<string, ServiceConfigOverride> {
        return Service.#cliCommands().loadPersistedServiceEntriesSync(Service.#codeDir, Service.#hostPaths, dbPath);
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

    static #configSet(key: string, rawValue: string | undefined, secret?: boolean): Promise<void> {
        return Service.#cliCommands().runConfigSet({
            key,
            rawValue,
            ...(secret === undefined ? {} : { secret }),
            cascade: Service.#cascade,
            hostPaths: Service.#hostPaths,
            dbPath: Service.#databasePath(),
            openDb: (dbPath, exclusive) => Service.#openDb(dbPath, exclusive),
            signalReload: (dbPath) => Service.#signalRunningDaemonReload(dbPath),
        });
    }

    static #configUnset(key: string): Promise<void> {
        return Service.#cliCommands().runConfigUnset({
            key,
            cascade: Service.#cascade,
            hostPaths: Service.#hostPaths,
            dbPath: Service.#databasePath(),
            openDb: (dbPath, exclusive) => Service.#openDb(dbPath, exclusive),
            signalReload: (dbPath) => Service.#signalRunningDaemonReload(dbPath),
        });
    }

    // {§startup-admission} — client admission does not construct providers.
    static async #start(): Promise<void> {
        const [{ default: DaemonClass }, { default: HttpListener }] = await Promise.all([
            import("./server/Daemon.ts"),
            import("./server/HttpListener.ts"),
        ]);
        const { parseAliasesFromEnv, resolveActiveRoute, resolveChildRoute } = Service.#providers();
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
            const bootActivityGeneration = daemon.activityGeneration;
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
                    `plurnk-service: no model configured — run plurnk-service config set <KEY> or edit ${Service.#hostPaths.configFile} (plurnk-service config defaults)\n`,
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

            // {§startup-admission}: arm SIGINT, SIGTERM, and SIGHUP before annotating the lock or
            // printing the stdout readiness line so an immediate stop/reload signal never hits SIG_DFL.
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
            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);
            armIdleMonitor();

            admitted = true;
            await queueLockAnnotation(routeText);
            if (!shuttingDown) {
                process.stdout.write(`plurnk-service acp=${acpUrl} db=${JSON.stringify(dbPath)} route=${JSON.stringify(routeText)}\n`);
            }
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
        return detectCredentialDrift(initialEnv, files, env);
    }

    static staleOperatorFiles(
        daemonStatus: DaemonStatus | null,
        files: readonly string[],
        mtimeMs: (path: string) => number | null = fileMtimeMs,
    ): string[] {
        return staleOperatorFiles(daemonStatus, files, mtimeMs);
    }

    static formatRestartRequired(
        daemonStatus: DaemonStatus | null,
        staleFiles: readonly string[],
        overridesDiffer = false,
    ): string | null {
        return formatRestartRequired(daemonStatus, staleFiles, overridesDiffer);
    }

    static inspectSystemdUnits({
        userUnitPath = Service.#hostPaths.userSystemdUnitFile,
        systemUnitPath = Service.#hostPaths.systemSystemdUnitFile,
        daemonPid = null,
        exists = existsSync,
        probe = probeSystemdUnit,
    }: {
        readonly userUnitPath?: string;
        readonly systemUnitPath?: string;
        readonly daemonPid?: number | null;
        readonly exists?: (path: string) => boolean;
        readonly probe?: (scope: "user" | "system") => SystemdUnitProbeResult | null;
    } = {}): SystemdUnitInspection[] {
        return inspectSystemdUnits({ userUnitPath, systemUnitPath, daemonPid, exists, probe });
    }

    static formatSystemdLines(
        units: readonly SystemdUnitInspection[],
        daemonPid: number | null = null,
    ): string[] {
        return formatSystemdLines(units, daemonPid);
    }

    static inspectLaunchdAgent({
        agentPath = Service.#hostPaths.userLaunchdAgentFile,
        daemonPid = null,
        exists = existsSync,
        probe = probeLaunchdAgent,
    }: {
        readonly agentPath?: string;
        readonly daemonPid?: number | null;
        readonly exists?: (path: string) => boolean;
        readonly probe?: () => LaunchdAgentProbeResult | null;
    } = {}): LaunchdAgentInspection {
        return inspectLaunchdAgent({ agentPath, daemonPid, exists, probe });
    }

    static formatLaunchdLine(
        agent: LaunchdAgentInspection,
        daemonPid: number | null = null,
    ): string {
        return formatLaunchdLine(agent, daemonPid);
    }

    static #operatorFiles(): string[] {
        if (Service.#cascade !== null) return Service.#cascade.operatorFiles();
        const configFile = Service.#configFileArg();
        return [
            ...(configFile === null ? [] : [resolve(configFile)]),
            ...OperatorConfig.listDropInFiles(Service.#hostPaths.configDropInDir),
            Service.#hostPaths.configFile,
            Service.#hostPaths.localConfigFile,
        ];
    }

    static #dropInFiles(): string[] {
        return Service.#cascade !== null
            ? Service.#cascade.dropInFiles()
            : OperatorConfig.listDropInFiles(Service.#hostPaths.configDropInDir);
    }

    static #resolvedEntries(): ResolvedCliConfigEntry[] {
        return Service.#cliCommands().resolveEffectiveEntries({
            cascade: Service.#cascade,
            defaultsMap: Service.#defaultsMap,
            declares: Service.#declares,
        });
    }

    static #configStatus(showAll = false, json = false): Promise<void> {
        return Service.#cliCommands().runConfigStatus({
            showAll,
            json,
            diagnostics: Service.#configuration,
            hostPaths: Service.#hostPaths,
            dbPath: Service.#databasePath(),
            dropInFiles: Service.#dropInFiles(),
            operatorFiles: Service.#operatorFiles(),
            explicitFiles: Service.#envFileArgs().map(({ path }) => resolve(Service.#hostPaths.expandUserPath(path))),
            configFile: Service.#configFileArg(),
            discoveryCwd: dirname(Service.#installedNodeModules()),
            entries: Service.#resolvedEntries(),
            assertRouteReady: (route, env, key) => Service.assertRouteReady(route, env, key),
            formatModelRoute: (route) => Service.#formatModelRoute(route),
        });
    }

    static #configCheck(): Promise<void> {
        return Service.#cliCommands().runConfigCheck({
            diagnostics: Service.#configuration,
            hostPaths: Service.#hostPaths,
            dbPath: Service.#databasePath(),
            operatorFiles: Service.#operatorFiles(),
            modelConfiguration: () => Service.#modelConfiguration(),
            validateConfiguration: () => Service.#validateConfiguration(),
            formatModelRoute: (route) => Service.#formatModelRoute(route),
        });
    }

    static #configEdit(): Promise<void> {
        return Service.#cliCommands().runConfigEdit(Service.#hostPaths.configFile);
    }

    static startupSecurityWarnings(options: {
        readonly authenticated: boolean;
        readonly host: string;
        readonly port: number;
        readonly issuer: string | undefined;
    }): readonly string[] {
        return startupSecurityWarnings(options);
    }

    static async main(): Promise<void> {
        // A flag is a knob's spelling for one invocation: the service's own panel, and the keys it
        // shares with every client ({§operator-config-precedence}), which contracts declares.
        const flagDescriptors = await ServiceHelp.flags();
        const flagOptions: Record<string, { type: "string" }> = {};
        for (const f of flagDescriptors) {
            flagOptions[f.flagName.replace(/^--/, "")] = { type: "string" };
        }

        const usage = ServiceHelp.format(flagDescriptors);

        let positionals: string[];
        let values: Record<string, string | boolean | Array<string | boolean> | undefined>;
        try {
            ({ positionals, values } = parseArgs({
                allowPositionals: true,
                strict: true,
                options: {
                    help: { type: "boolean", short: "h" },
                    version: { type: "boolean", short: "v" },
                    config: { type: "string" },
                    "env-file": { type: "string", multiple: true },
                    "env-file-if-exists": { type: "string", multiple: true },
                    days: { type: "string" },
                    tz: { type: "string" },
                    force: { type: "boolean" },
                    secret: { type: "boolean" },
                    json: { type: "boolean" },
                    workspace: { type: "string" },
                    session: { type: "string" },
                    format: { type: "string" },
                    requiem: { type: "boolean" },
                    ...flagOptions,
                },
            }));
        } catch (cause) {
            Service.#die(64, `${cause instanceof Error ? cause.message : String(cause)}\n\n${usage}`);
        }

        // {§startup-admission} {§operator-config-precedence}: fast-path `--help` (`-h`, `help`) and
        // `--version` (`-v`) before importing `node:sqlite` or heavy database/daemon modules.
        if (values.help === true || positionals[0] === "help") {
            if (positionals[0] === "help" && positionals.length > 1) {
                Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}\n\n${usage}`);
            }
            process.stdout.write(usage);
            process.exit(0);
        }
        if (values.version === true) {
            if (positionals.length > 0) {
                Service.#die(64, `unexpected arguments: ${positionals.join(" ")}\n\n${usage}`);
            }
            const buildInfo = await getBuildInfo();
            process.stdout.write(`${formatBuildInfo(buildInfo)}\n`);
            process.exit(0);
        }

        const [{ default: HttpListener }, { OperatorEnvCascade: OperatorEnvCascadeClass, cliCommands, loadCatalogCache }, buildInfo] = await Promise.all([
            import("./server/HttpListener.ts"),
            Service.#loadCliDependencies(),
            getBuildInfo(),
        ]);
        try {
            Service.#socketActivation = {
                fd: HttpListener.consumeSocketActivation(process.env, process.pid),
                error: null,
            };
        } catch (error) {
            Service.#socketActivation = { fd: null, error };
        }
        const bootEnv = OperatorEnvCascadeClass.snapshotEnv(process.env);
        const envFiles = Service.#envFileArgs().map(({ path, required }) => ({
            path: Service.#hostPaths.expandUserPath(path),
            required,
        }));
        const configFile = Service.#configFileArg();

        const cliFlags = new Map<string, CliFlagOverride>();
        for (const f of flagDescriptors) {
            const key = f.flagName.replace(/^--/, "");
            const v = values[key];
            if (typeof v === "string") {
                cliFlags.set(f.envName, { value: v, flagName: f.flagName });
            }
        }

        try {
            OperatorEnvCascadeClass.applyBootFiles({
                bootEnv,
                envFiles,
                configFile,
                localConfigFile: Service.#hostPaths.localConfigFile,
                operatorConfigFile: Service.#hostPaths.configFile,
                configDropInDir: Service.#hostPaths.configDropInDir,
                vendorConfigDropInDirs: Service.#hostPaths.vendorConfigDropInDirs,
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
        const initialServiceEntries = command === "start" || command === "host-cache"
            ? new Map<string, ServiceConfigOverride>()
            : Service.#loadPersistedServiceEntriesSync(Service.#databasePath());
        const cascade = new OperatorEnvCascadeClass({
            bootEnv,
            cliFlags,
            envFiles,
            configFile,
            localConfigFile: Service.#hostPaths.localConfigFile,
            operatorConfigFile: Service.#hostPaths.configFile,
            configDropInDir: Service.#hostPaths.configDropInDir,
            vendorConfigDropInDirs: Service.#hostPaths.vendorConfigDropInDirs,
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
                const { default: ServiceUpdater } = await import("./server/ServiceUpdater.ts");
                const result = await ServiceUpdater.run({ hostPaths: Service.#hostPaths, buildInfo });
                process.stdout.write(`${ServiceUpdater.formatReport(result)}\n`);
            };
        } else if (command === "host-cache") {
            if (positionals.length > 1) Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}`);
            handler = () => cliCommands.runHostCacheCli({
                dbPath: Service.#hostPaths.hostCacheFile,
                nodeModulesPath: Service.#installedNodeModules(),
                json: values.json === true,
            });
        } else if (command === "config") {
            name = action === null ? "config" : `config ${action}`;
            if (action === "set") {
                if (positionals.length < 3 || positionals.length > 4) {
                    Service.#die(64, "usage: plurnk-service config set [--secret] <KEY> [<VALUE>]");
                }
                const key = positionals[2];
                const rawValue = positionals.length === 4 ? positionals[3] : undefined;
                handler = () => Service.#configSet(key, rawValue, values.secret === true ? true : undefined);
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
        } else if (command === "usage") {
            if (positionals.length > 1) Service.#die(64, `unexpected arguments: ${positionals.slice(1).join(" ")}`);
            const rawDays = values.days;
            let parsedDays: number | undefined;
            if (rawDays !== undefined) {
                if (typeof rawDays !== "string" || !/^\d+$/u.test(rawDays.trim())) {
                    Service.#die(64, "--days takes an integer between 1 and 366");
                }
                parsedDays = Number.parseInt(rawDays.trim(), 10);
                if (!Number.isSafeInteger(parsedDays) || parsedDays < 1 || parsedDays > 366) {
                    Service.#die(64, "--days takes an integer between 1 and 366");
                }
            }
            const rawTz = values.tz;
            if (rawTz !== undefined && (typeof rawTz !== "string" || rawTz.trim().length === 0)) {
                Service.#die(64, "--tz takes an IANA time zone or UTC");
            }
            const rawWorkspace = values.workspace;
            if (rawWorkspace !== undefined && (typeof rawWorkspace !== "string" || rawWorkspace.trim().length === 0)) {
                Service.#die(64, "--workspace takes a workspace name or id");
            }
            handler = () => cliCommands.runUsageCli({
                dbPath: Service.#databasePath(),
                codeDir: Service.#codeDir,
                projectRoot: Service.#projectRoot,
                workspace: typeof rawWorkspace === "string" ? rawWorkspace.trim() : undefined,
                days: parsedDays,
                timeZone: typeof rawTz === "string" ? rawTz.trim() : undefined,
                json: values.json === true,
            });
        } else if (command === "backup") {
            if (positionals.length < 2 || positionals.length > 3) {
                Service.#die(64, `backup takes [<source.db>] <dest.db>\n\n${usage}`);
            }
            const sourceDbPath = positionals.length === 3
                ? positionals[1]
                : Service.#hostPaths.configuredDatabasePath();
            const destDbPath = positionals.length === 3 ? positionals[2] : positionals[1];
            const timeout = Service.#sqliteKnob("PLURNK_SERVICE_SQLITE_TIMEOUT_MS");
            if (timeout !== undefined && timeout < 0) {
                Service.#die(78, `PLURNK_SERVICE_SQLITE_TIMEOUT_MS must be a non-negative integer, got ${timeout}`);
            }
            handler = async () => {
                cliCommands.runBackupCli({
                    sourceDbPath,
                    destDbPath,
                    force: values.force === true,
                    json: values.json === true,
                    hostPaths: Service.#hostPaths,
                    ...(timeout === undefined ? {} : { sqliteTimeoutMs: timeout }),
                });
            };
        } else if (command === "share") {
            if (positionals.length > 3) Service.#die(64, `unexpected arguments: ${positionals.slice(3).join(" ")}`);
            const workspace = values.workspace;
            if (workspace !== undefined && (typeof workspace !== "string" || workspace.trim().length === 0)) {
                Service.#die(64, "--workspace takes a workspace name or id");
            }
            const session = values.session;
            if (session !== undefined && (typeof session !== "string" || session.trim().length === 0)) {
                Service.#die(64, "--session takes a session name");
            }
            const rawFormat = values.format;
            let shareFormat: "digest" | "atif" | undefined;
            if (rawFormat !== undefined) {
                const trimmed = typeof rawFormat === "string" ? rawFormat.trim() : "";
                if (trimmed === "digest" || trimmed === "digest-tar") {
                    shareFormat = "digest";
                } else if (trimmed === "atif") {
                    shareFormat = "atif";
                } else {
                    Service.#die(64, "--format must be 'digest' or 'atif'");
                }
            }
            const destArg = typeof positionals[2] === "string" ? positionals[2] : Service.#hostPaths.shareFolder();
            const effectiveFormat = shareFormat ?? (/\.json$/iu.test(destArg.trim()) ? "atif" : "digest");
            if (effectiveFormat === "atif" && values.requiem === true) {
                Service.#die(64, "--requiem cannot be combined with --format=atif");
            }
            if (effectiveFormat !== "atif" && session !== undefined) {
                Service.#die(64, "--session requires --format=atif");
            }
            handler = () => cliCommands.runShareCli({
                dbPath: typeof positionals[1] === "string" ? positionals[1] : Service.#hostPaths.configuredDatabasePath(),
                folder: destArg,
                format: effectiveFormat,
                workspace: typeof workspace === "string" ? workspace.trim() : undefined,
                session: typeof session === "string" ? session.trim() : undefined,
                agentVersion: buildInfo.version,
                requiem: values.requiem === true,
            });
        } else if (command === "requiem") {
            if (positionals.length !== 3) Service.#die(64, `requiem takes <file.db> <folder>\n\n${usage}`);
            handler = () => cliCommands.runRequiemCli(positionals[1], positionals[2]);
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
