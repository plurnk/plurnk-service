import { ConfigurationError } from "@plurnk/plurnk-meta";
import { readFile } from "node:fs/promises";
import { agentRootScopes, type AgentRootScope } from "../config/AgentRoots.ts";
import HostPaths from "../config/HostPaths.ts";

// {§packet-inject} The policy owns its headings in the privileged system slot.
// A missing default contributes no section; an explicit unreadable override fails.
export const resolveInjectPath = (raw: string, hostPaths: HostPaths = new HostPaths()): string =>
    hostPaths.expandUserPath(raw);

const readPolicy = async (path: string, explicit: boolean): Promise<string | null> => {
    try { return (await readFile(path, "utf8")).trim() || null; }
    catch (err) { if (explicit) throw err; return null; }
};

export const isRootScopeAdmitted = (
    environment: NodeJS.ProcessEnv,
    scope: AgentRootScope,
): boolean => {
    if (environment.PLURNK_SERVICE_ROOTS === undefined) {
        return scope !== "system";
    }
    try {
        return agentRootScopes(environment).has(scope);
    } catch (cause) {
        if (cause instanceof ConfigurationError) return false;
        throw cause;
    }
};

// {§packet-inject}: the panel's PLURNK_SERVICE_POLICY (~-expanded), or when unset the policy members
// of {§host-path-layout} admitted by effective PLURNK_SERVICE_ROOTS; an explicitly empty value is off.
export const readGlobalAgents = async (
    hostPaths: HostPaths = new HostPaths(),
    environment: NodeJS.ProcessEnv = process.env,
): Promise<string | null> => {
    const raw = environment.PLURNK_SERVICE_POLICY ?? process.env.PLURNK_SERVICE_POLICY;
    if (raw !== undefined && raw.trim() === "") return null; // explicit empty → off (test isolation)
    const env = raw?.trim();
    if (env) return readPolicy(resolveInjectPath(env, hostPaths), true);
    const includeGlobal = isRootScopeAdmitted(environment, "global");
    const includePlurnk = isRootScopeAdmitted(environment, "plurnk");
    const candidates = [...new Set([
        ...(includeGlobal ? [hostPaths.xdgPolicyFile, hostPaths.globalPolicyFile] : []),
        ...(includePlurnk ? [hostPaths.policyFile] : []),
    ])];
    const sections: string[] = [];
    for (const candidate of candidates) {
        const text = await readPolicy(candidate, false);
        if (text !== null) sections.push(text);
    }
    return sections.length > 0 ? sections.join("\n\n") : null;
};

export const readGlobalLocalAgents = async (
    hostPaths: HostPaths = new HostPaths(),
    environment: NodeJS.ProcessEnv = process.env,
): Promise<string | null> => {
    const raw = environment.PLURNK_SERVICE_POLICY ?? process.env.PLURNK_SERVICE_POLICY;
    if (raw !== undefined) return null; // explicit policy override or test isolation
    const includeGlobal = isRootScopeAdmitted(environment, "global");
    const includePlurnk = isRootScopeAdmitted(environment, "plurnk");
    const candidates = [...new Set([
        ...(includeGlobal ? [hostPaths.xdgLocalPolicyFile, hostPaths.globalLocalPolicyFile] : []),
        ...(includePlurnk ? [hostPaths.localPolicyFile] : []),
    ])];
    const sections: string[] = [];
    for (const candidate of candidates) {
        const text = await readPolicy(candidate, false);
        if (text !== null) sections.push(text);
    }
    return sections.length > 0 ? sections.join("\n\n") : null;
};

export const readSystemPolicy = async (
    hostPaths: HostPaths = new HostPaths(),
    environment: NodeJS.ProcessEnv = process.env,
): Promise<string | null> => {
    const [globalAgents, globalLocalAgents] = await Promise.all([
        readGlobalAgents(hostPaths, environment),
        readGlobalLocalAgents(hostPaths, environment),
    ]);
    const parts = [globalAgents, globalLocalAgents].filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join("\n\n") : null;
};
