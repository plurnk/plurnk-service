// {§functionality-inspection} — configuration roots this daemon reads, nearest first.
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import type { WorkspacePaths } from "@plurnk/plurnk-modules";
import type HostPaths from "./HostPaths.ts";

export const AGENT_ROOT_SCOPES = ["project", "plurnk", "global", "system"] as const;
export type AgentRootScope = typeof AGENT_ROOT_SCOPES[number];

const isScope = (value: string): value is AgentRootScope => (AGENT_ROOT_SCOPES as readonly string[]).includes(value);

export const parseAgentRootScopesCsv = (raw: string): ReadonlySet<AgentRootScope> => {
    if (raw.trim().toLowerCase() === "none") return new Set();
    const listed = raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    const unknown = listed.filter((scope) => !isScope(scope));
    if (unknown.length > 0) {
        throw new ConfigurationError(
            "PLURNK_SERVICE_ROOTS",
            `PLURNK_SERVICE_ROOTS names ${unknown.map((scope) => `'${scope}'`).join(", ")}; each root is one of ${AGENT_ROOT_SCOPES.join(", ")}.`,
        );
    }
    return new Set(listed.filter(isScope));
};

export const composeAgentRootsCeiling = (outerRaw: string | undefined, innerRaw: string): string => {
    if (outerRaw === undefined) return innerRaw;
    let outer: ReadonlySet<AgentRootScope>;
    try {
        outer = parseAgentRootScopesCsv(outerRaw);
    } catch {
        return innerRaw;
    }
    let inner: ReadonlySet<AgentRootScope>;
    try {
        inner = parseAgentRootScopesCsv(innerRaw);
    } catch {
        return outerRaw;
    }
    return AGENT_ROOT_SCOPES.filter((scope) => outer.has(scope) && inner.has(scope)).join(",");
};

export const agentRootScopes = (environment: NodeJS.ProcessEnv = process.env): ReadonlySet<AgentRootScope> => {
    const listed = Knob.list("PLURNK_SERVICE_ROOTS", environment);
    if (listed.length === 1 && listed[0]?.toLowerCase() === "none") return new Set();
    const unknown = listed.filter((scope) => !isScope(scope));
    if (unknown.length > 0) {
        throw new ConfigurationError("PLURNK_SERVICE_ROOTS", `PLURNK_SERVICE_ROOTS names ${unknown.map((scope) => `'${scope}'`).join(", ")}; each root is one of ${AGENT_ROOT_SCOPES.join(", ")}.`);
    }
    return new Set(listed.filter(isScope));
};

export const workspacePaths = (
    paths: HostPaths,
    projectRoot: string | null,
    environment: NodeJS.ProcessEnv = process.env,
): WorkspacePaths => {
    const selected = agentRootScopes(environment);
    const seenDirectories = new Set<string>();
    const takeUnique = (entries: ReadonlyArray<{ readonly scope: string; readonly directory: string }>) =>
        entries.filter(({ directory }) => {
            if (seenDirectories.has(directory)) return false;
            seenDirectories.add(directory);
            return true;
        });
    return {
        home: paths.home,
        projectRoot,
        configurationRoots: AGENT_ROOT_SCOPES.flatMap((scope) => {
            if (!selected.has(scope)) return [];
            if (scope === "project") {
                return projectRoot === null ? [] : takeUnique([{ scope: "project", directory: paths.projectAgentsDir(projectRoot) }]);
            }
            if (scope === "plurnk") {
                return takeUnique([{ scope: "plurnk", directory: paths.configDir }]);
            }
            if (scope === "global") {
                return takeUnique(paths.xdgAgentsDir === paths.globalAgentsDir
                    ? [{ scope: "global", directory: paths.globalAgentsDir }]
                    : [
                        { scope: "xdg-global", directory: paths.xdgAgentsDir },
                        { scope: "global", directory: paths.globalAgentsDir },
                    ]);
            }
            return takeUnique(paths.configDirs.flatMap((_, index) => [
                { scope: "system-plurnk", directory: paths.vendorConfigDirs[index] },
                { scope: "system", directory: paths.vendorAgentsDirs[index] },
            ]));
        }),
    };
};
