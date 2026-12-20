// {§installation} {§operator-config-precedence}
// OS supervision inspection (systemd / launchd), credential drift detection, stale-file detection, and startup bind warnings.
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isIPv6 } from "node:net";
import { parseEnv } from "node:util";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import OperatorConfig from "../config/OperatorConfig.ts";
import type { DaemonStatus } from "./DaemonLock.ts";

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

export const detectCredentialDrift = (
    initialEnv: NodeJS.ProcessEnv,
    files: ReadonlyArray<{ readonly path: string; readonly content: string }>,
    env: NodeJS.ProcessEnv = process.env,
): ConfigurationError[] => {
    const errors: ConfigurationError[] = [];
    const seen = new Set<string>();
    for (const { path, content } of files) {
        const parsed = parseEnv(content);
        for (const [key, fileValue] of Object.entries(parsed)) {
            if (fileValue === undefined || fileValue.length === 0) continue;
            if (!OperatorConfig.isSecretKey(key, env)) continue;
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
};

export const fileMtimeMs = (path: string): number | null => {
    try {
        return existsSync(path) ? statSync(path).mtimeMs : null;
    } catch {
        return null;
    }
};

export const staleOperatorFiles = (
    daemonStatus: DaemonStatus | null,
    files: readonly string[],
    mtimeMs: (path: string) => number | null = fileMtimeMs,
): string[] => {
    const baseline = daemonStatus?.reloadedAt ?? daemonStatus?.startedAt;
    if (baseline === undefined) return [];
    const out: string[] = [];
    for (const file of new Set(files)) {
        const mtime = mtimeMs(file);
        if (mtime !== null && mtime > baseline) out.push(file);
    }
    return out;
};

export const formatRestartRequired = (
    daemonStatus: DaemonStatus | null,
    staleFiles: readonly string[],
    overridesDiffer = false,
): string | null => {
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
};

export const probeSystemdUnit = (scope: "user" | "system"): SystemdUnitProbeResult | null => {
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
};

export const inspectSystemdUnits = ({
    userUnitPath,
    systemUnitPath,
    daemonPid = null,
    exists = existsSync,
    probe = probeSystemdUnit,
}: {
    readonly userUnitPath: string;
    readonly systemUnitPath: string;
    readonly daemonPid?: number | null;
    readonly exists?: (path: string) => boolean;
    readonly probe?: (scope: "user" | "system") => SystemdUnitProbeResult | null;
}): SystemdUnitInspection[] => {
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
};

export const formatSystemdLines = (
    units: readonly SystemdUnitInspection[],
    daemonPid: number | null = null,
): string[] => {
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
};

export const probeLaunchdAgent = (): LaunchdAgentProbeResult | null => {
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
};

export const inspectLaunchdAgent = ({
    agentPath,
    daemonPid = null,
    exists = existsSync,
    probe = probeLaunchdAgent,
}: {
    readonly agentPath: string;
    readonly daemonPid?: number | null;
    readonly exists?: (path: string) => boolean;
    readonly probe?: () => LaunchdAgentProbeResult | null;
}): LaunchdAgentInspection => {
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
};

export const formatLaunchdLine = (
    agent: LaunchdAgentInspection,
    daemonPid: number | null = null,
): string => {
    if (!agent.installed) return "launchd: no user agent installed";
    const details = [agent.state ?? "installed"];
    if (agent.pid !== undefined) details.push(`pid ${String(agent.pid)}`);
    if (agent.ownsDaemon) {
        details.push("owns daemon");
    } else if (daemonPid != null && daemonPid > 0) {
        details.push("does not own daemon");
    }
    return `launchd user agent: ${agent.path} (${details.join(", ")})`;
};

export const startupSecurityWarnings = (options: {
    readonly authenticated: boolean;
    readonly host: string;
    readonly port: number;
    readonly issuer: string | undefined;
}): readonly string[] => {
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
};
