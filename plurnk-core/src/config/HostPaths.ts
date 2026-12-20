import { homedir } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";

type HostPathsOptions = {
    readonly env?: NodeJS.ProcessEnv;
    readonly home?: string;
};

type XdgVariable = "XDG_CONFIG_HOME" | "XDG_DATA_HOME" | "XDG_STATE_HOME" | "XDG_CACHE_HOME" | "XDG_RUNTIME_DIR";

const APP_DIRECTORY = "plurnk";

// {§host-path-layout} — one host-boundary resolver. Package-relative assets
// remain owned by ../Paths.ts; this class owns only user and runtime locations.
export default class HostPaths {
    readonly home: string;
    // {§host-path-layout} — a private daemon's root for everything it writes; null is the XDG layout.
    readonly stateRoot: string | null;
    readonly configHome: string;
    readonly dataHome: string;
    readonly stateHome: string;
    readonly cacheHome: string;
    readonly runtimeHome: string | null;
    readonly invalidXdg: readonly XdgVariable[];

    readonly configDir: string;
    readonly configDropInDir: string;
    readonly configDirs: readonly string[];
    readonly vendorConfigDirs: readonly string[];
    readonly vendorAgentsDirs: readonly string[];
    readonly vendorConfigDropInDirs: readonly string[];
    readonly dataDir: string;
    readonly stateDir: string;
    readonly cacheDir: string;
    readonly hostCacheDir: string;
    readonly runtimeDir: string | null;
    readonly configFile: string;
    readonly localConfigFile: string;
    readonly policyFile: string;
    readonly localPolicyFile: string;
    readonly xdgPolicyFile: string;
    readonly xdgLocalPolicyFile: string;
    readonly globalPolicyFile: string;
    readonly globalLocalPolicyFile: string;
    readonly policyFiles: readonly string[];
    readonly databaseFile: string;
    readonly modelsCacheFile: string;
    readonly hostCacheFile: string;
    readonly xdgAgentsDir: string;
    readonly globalAgentsDir: string;
    readonly plurnkSkillsDir: string;
    readonly xdgSkillsDir: string;
    readonly globalSkillsDir: string;
    readonly userSystemdUnitFile: string;
    readonly systemSystemdUnitFile: string;
    readonly userLaunchdAgentFile: string;

    readonly #explicitHome: boolean;

    constructor({ env = process.env, home }: HostPathsOptions = {}) {
        const envHome = env.HOME !== undefined && isAbsolute(env.HOME) ? env.HOME : undefined;
        this.#explicitHome = home !== undefined || envHome !== undefined;
        this.home = resolve(home ?? envHome ?? homedir());
        const invalid: XdgVariable[] = [];
        const base = (name: XdgVariable, fallback: string): string => {
            const value = env[name];
            if (value === undefined || value.length === 0) return resolve(this.home, fallback);
            if (isAbsolute(value)) return resolve(value);
            invalid.push(name);
            return resolve(this.home, fallback);
        };

        const root = env.PLURNK_SERVICE_STATE_ROOT;
        if (root === undefined || root.length === 0) {
            this.stateRoot = null;
        } else {
            const expanded = this.expandUserPath(root);
            if (!isAbsolute(expanded)) {
                throw new Error(`PLURNK_SERVICE_STATE_ROOT must be an absolute path (a leading ~/ expands); got ${JSON.stringify(root)}`);
            }
            this.stateRoot = resolve(expanded);
        }

        // Configuration is operator input and is never moved under a state root.
        this.configHome = base("XDG_CONFIG_HOME", ".config");
        let xdgCacheHome: string;
        if (this.stateRoot === null) {
            this.dataHome = base("XDG_DATA_HOME", join(".local", "share"));
            this.stateHome = base("XDG_STATE_HOME", join(".local", "state"));
            xdgCacheHome = base("XDG_CACHE_HOME", ".cache");
            this.cacheHome = xdgCacheHome;
            const runtime = env.XDG_RUNTIME_DIR;
            if (runtime === undefined || runtime.length === 0) {
                this.runtimeHome = null;
            } else if (isAbsolute(runtime)) {
                this.runtimeHome = resolve(runtime);
            } else {
                invalid.push("XDG_RUNTIME_DIR");
                this.runtimeHome = null;
            }
        } else {
            this.dataHome = join(this.stateRoot, "data");
            this.stateHome = join(this.stateRoot, "state");
            this.cacheHome = join(this.stateRoot, "cache");
            this.runtimeHome = join(this.stateRoot, "runtime");
            xdgCacheHome = base("XDG_CACHE_HOME", ".cache");
        }
        this.invalidXdg = Object.freeze(invalid);

        this.configDir = join(this.configHome, APP_DIRECTORY);
        this.configDropInDir = join(this.configDir, "conf.d");
        const rawConfigDirs = (env.XDG_CONFIG_DIRS ?? "")
            .split(":")
            .map((part) => part.trim())
            .filter((part) => part.length > 0 && isAbsolute(part))
            .map((part) => resolve(part));
        this.configDirs = Object.freeze(rawConfigDirs.length > 0 ? [...new Set(rawConfigDirs)] : ["/etc/xdg"]);
        this.vendorConfigDirs = Object.freeze(this.configDirs.map((dir) => join(dir, APP_DIRECTORY)));
        this.vendorAgentsDirs = Object.freeze(this.configDirs.map((dir) => join(dir, "agents")));
        this.vendorConfigDropInDirs = Object.freeze(this.vendorConfigDirs.map((dir) => join(dir, "conf.d")));
        this.dataDir = join(this.dataHome, APP_DIRECTORY);
        this.stateDir = join(this.stateHome, APP_DIRECTORY);
        this.cacheDir = join(this.cacheHome, APP_DIRECTORY);
        // {§host-resource-cache} — host-shared read-only cache stays under XDG_CACHE_HOME even when
        // PLURNK_SERVICE_STATE_ROOT isolates a private tenant daemon, so services on one host share one file.
        this.hostCacheDir = join(xdgCacheHome, APP_DIRECTORY);
        this.runtimeDir = this.runtimeHome === null ? null : join(this.runtimeHome, APP_DIRECTORY);
        this.configFile = join(this.configDir, ".env");
        this.localConfigFile = join(this.configDir, ".env.local");
        this.policyFile = join(this.configDir, "AGENTS.md");
        this.localPolicyFile = join(this.configDir, "AGENTS.local.md");
        this.databaseFile = join(this.dataDir, "plurnk.db");
        // {§model-catalog-cache} {§startup-admission} — cached models.dev SQLite catalog under the cache home.
        this.modelsCacheFile = join(this.cacheDir, "models.db");
        const configuredHostCache = env.PLURNK_SERVICE_HOST_CACHE_DB;
        if (configuredHostCache !== undefined && configuredHostCache.length > 0) {
            const expanded = this.expandUserPath(configuredHostCache);
            if (!isAbsolute(expanded)) {
                throw new Error(`PLURNK_SERVICE_HOST_CACHE_DB must be an absolute path (a leading ~/ expands); got ${JSON.stringify(configuredHostCache)}`);
            }
            this.hostCacheFile = resolve(expanded);
        } else {
            this.hostCacheFile = join(this.hostCacheDir, "host.db");
        }
        // {§skills-module} — plurnk-only skills are configuration; the shared
        // roots are shared across agents under XDG config and the user home,
        // independent of any state root: a private daemon still reads the user's skills.
        this.plurnkSkillsDir = join(this.configDir, "skills");
        this.xdgAgentsDir = join(this.configHome, "agents");
        this.xdgSkillsDir = join(this.xdgAgentsDir, "skills");
        this.xdgPolicyFile = join(this.xdgAgentsDir, "AGENTS.md");
        this.xdgLocalPolicyFile = join(this.xdgAgentsDir, "AGENTS.local.md");
        this.globalAgentsDir = join(this.home, ".agents");
        this.globalSkillsDir = join(this.globalAgentsDir, "skills");
        this.globalPolicyFile = join(this.globalAgentsDir, "AGENTS.md");
        this.globalLocalPolicyFile = join(this.globalAgentsDir, "AGENTS.local.md");
        this.policyFiles = Object.freeze([
            ...new Set([
                this.xdgPolicyFile,
                this.xdgLocalPolicyFile,
                this.globalPolicyFile,
                this.globalLocalPolicyFile,
                this.policyFile,
                this.localPolicyFile,
            ]),
        ]);
        this.userSystemdUnitFile = join(this.configHome, "systemd", "user", "plurnk.service");
        this.systemSystemdUnitFile = "/etc/systemd/system/plurnk.service";
        this.userLaunchdAgentFile = join(this.home, "Library", "LaunchAgents", "plurnk.plist");
    }

    // {§share}: command defaults use the same host path authority as the daemon.
    shareFolder(env: NodeJS.ProcessEnv = process.env, now = new Date()): string {
        const configured = env.PLURNK_SERVICE_SHARE_FOLDER;
        const root = configured === undefined || configured === ""
            ? join(this.stateDir, "shares")
            : resolve(this.expandUserPath(configured));
        return join(root, `share-${now.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z")}`);
    }

    configuredDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
        const configured = env.PLURNK_SERVICE_DB_PATH;
        return configured !== undefined && configured.length > 0
            ? resolve(this.expandUserPath(configured))
            : this.databaseFile;
    }

    projectSkillsDir(projectRoot: string): string {
        return join(this.projectAgentsDir(projectRoot), "skills");
    }

    projectAgentsDir(projectRoot: string): string {
        return join(resolve(projectRoot), ".agents");
    }

    // The inverse of expandUserPath for a path at or beneath the home: `~` for the home itself,
    // `~/<rest>` beneath it, any other path unchanged. {§execution-output-identity} names a workspace after its
    // project root this way.
    abbreviateUserPath(path: string): string {
        const absolute = resolve(path);
        if (absolute === this.home) return "~";
        const prefix = this.home.endsWith(sep) ? this.home : `${this.home}${sep}`;
        return absolute.startsWith(prefix) ? `~${sep}${absolute.slice(prefix.length)}` : absolute;
    }

    expandUserPath(value: string): string {
        if (value === "~") return this.home;
        return value.startsWith("~/") ? resolve(this.home, value.slice(2)) : value;
    }

    // {§host-path-layout} {§execution-output-identity} — project the daemon's resolved home and XDG roots
    // onto an ambient environment before ceiling or module-launch filtering, so subprocesses
    // inherit this daemon's host layout rather than an ambient HOME or XDG root it replaced.
    projectEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
        const out: NodeJS.ProcessEnv = { ...env };
        if (this.#explicitHome || out.HOME !== undefined) out.HOME = this.home;
        if (out.XDG_CONFIG_HOME !== undefined || this.configHome !== resolve(this.home, ".config")) {
            out.XDG_CONFIG_HOME = this.configHome;
        }
        if (out.XDG_DATA_HOME !== undefined || this.dataHome !== resolve(this.home, ".local", "share")) {
            out.XDG_DATA_HOME = this.dataHome;
        }
        if (out.XDG_STATE_HOME !== undefined || this.stateHome !== resolve(this.home, ".local", "state")) {
            out.XDG_STATE_HOME = this.stateHome;
        }
        if (out.XDG_CACHE_HOME !== undefined || this.cacheHome !== resolve(this.home, ".cache")) {
            out.XDG_CACHE_HOME = this.cacheHome;
        }
        if (this.runtimeHome !== null) out.XDG_RUNTIME_DIR = this.runtimeHome;
        else delete out.XDG_RUNTIME_DIR;
        return out;
    }
}
