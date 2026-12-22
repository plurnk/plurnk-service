import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import createAcpModule from "@plurnk/plurnk-acp/module";
import createAuthModules from "@plurnk/plurnk-auth/module";
import { errnoCode, isRecord } from "@plurnk/plurnk-contracts";
import { configuredDefinitions, validateConfiguration as validateMcp } from "@plurnk/plurnk-mcp";
import createMcpModules from "@plurnk/plurnk-mcp/module";
import Meta, { ConfigurationError } from "@plurnk/plurnk-meta";
import type { DaemonModule } from "@plurnk/plurnk-modules";
import { validateConfiguration as validateSchedule } from "@plurnk/plurnk-schedule";
import createScheduleModule from "@plurnk/plurnk-schedule/module";
import createPersonasModule from "@plurnk/plurnk-personas/module";
import createSkillsModule from "@plurnk/plurnk-skills/module";
import { isCompatibleOptionalPackage } from "../config/env-defaults.ts";
import type { HostSetupSeam } from "./ModuleHost.ts";

interface ComposedDaemonModule {
    readonly owner: string;
    readonly module: DaemonModule<HostSetupSeam>;
}

export interface ComposedDaemonModules {
    readonly modules: readonly ComposedDaemonModule[];
    readonly configurationErrors: ReadonlyArray<{ readonly owner: string; readonly cause: ConfigurationError }>;
}

const isDaemonModule = (value: unknown): value is DaemonModule<HostSetupSeam> => isRecord(value);

const normalizeFactoryResult = (specifier: string, value: unknown): readonly DaemonModule<HostSetupSeam>[] => {
    if (Array.isArray(value)) {
        if (!value.every(isDaemonModule)) {
            throw new Error(`module '${specifier}' factory returned a non-object module entry`);
        }
        return value;
    }
    if (!isDaemonModule(value)) {
        throw new Error(`optional module '${specifier}' factory returned no object`);
    }
    return [value];
};

const loadOptionalModule = async (owner: string, specifier: string): Promise<readonly DaemonModule<HostSetupSeam>[]> => {
    let manifestUrl: string;
    try {
        manifestUrl = import.meta.resolve(`${owner}/package.json`);
    } catch (cause) {
        if (errnoCode(cause) === "ERR_MODULE_NOT_FOUND") return [];
        throw cause;
    }
    if (!await isCompatibleOptionalPackage(dirname(fileURLToPath(manifestUrl)), owner)) return [];
    let resolved: string;
    try {
        resolved = import.meta.resolve(specifier);
    } catch (cause) {
        if (errnoCode(cause) === "ERR_MODULE_NOT_FOUND") return [];
        throw cause;
    }
    const mod: unknown = await import(resolved);
    if (!isRecord(mod) || typeof mod.default !== "function") {
        throw new Error(`optional module '${specifier}' has no default factory export`);
    }
    const instance: unknown = await Reflect.apply(mod.default, undefined, []);
    return normalizeFactoryResult(specifier, instance);
};

const loadDiscoveredModule = async (
    dir: string,
    packageName: string,
    plurnk: Readonly<Record<string, unknown>>,
): Promise<readonly DaemonModule<HostSetupSeam>[]> => {
    if (!await isCompatibleOptionalPackage(dir, packageName)) return [];
    const rawExport = plurnk.export ?? "./module";
    if (typeof rawExport !== "string" || (rawExport !== "." && !rawExport.startsWith("./"))) {
        throw new Error(`module '${packageName}': plurnk.export must be '.' or a './...' subpath export`);
    }
    const specifier = rawExport === "." ? packageName : `${packageName}${rawExport.slice(1)}`;
    let mod: unknown;
    try {
        mod = await Meta.importPackageFromDir(dir, packageName, rawExport);
    } catch (cause) {
        throw new Error(`module '${packageName}' export '${rawExport}' could not be resolved`, { cause });
    }
    if (!isRecord(mod) || typeof mod.default !== "function") {
        throw new Error(`module '${specifier}' has no default factory export`);
    }
    const instance: unknown = await Reflect.apply(mod.default, undefined, []);
    return normalizeFactoryResult(specifier, instance);
};

const FIRST_PARTY_MODULES: ReadonlyArray<{
    readonly owner: string;
    readonly create: () => readonly DaemonModule<HostSetupSeam>[] | Promise<readonly DaemonModule<HostSetupSeam>[]>;
}> = [
    { owner: "@plurnk/plurnk-acp", create: () => [createAcpModule()] },
    { owner: "@plurnk/plurnk-auth", create: createAuthModules },
    { owner: "@plurnk/plurnk-mcp", create: createMcpModules },
    { owner: "@plurnk/plurnk-otel", create: () => loadOptionalModule("@plurnk/plurnk-otel", "@plurnk/plurnk-otel/module") },
    { owner: "@plurnk/plurnk-personas", create: () => [createPersonasModule()] },
    { owner: "@plurnk/plurnk-schedule", create: () => [createScheduleModule()] },
    { owner: "@plurnk/plurnk-skills", create: () => [createSkillsModule()] },
    { owner: "@plurnk/plurnk-web", create: () => loadOptionalModule("@plurnk/plurnk-web", "@plurnk/plurnk-web/module") },
];

const BUILTIN_MODULE_OWNERS: ReadonlySet<string> = new Set(FIRST_PARTY_MODULES.map(({ owner }) => owner));

// {§observability-boundary} {§module-lifecycle} {§extension-discovery} — built-in first-party daemon
// modules compose alongside installed `@plurnk/*` packages declaring `plurnk.kind === "module"`
// (with optional or peer-incompatible modules skipped cleanly); explicit registrations under the
// same owner take precedence.
export default class ServiceModules {
    static async compose({
        registered = new Set<string>(),
        cwd,
        packageDirs,
    }: {
        readonly registered?: ReadonlySet<string>;
        readonly cwd?: string;
        readonly packageDirs?: readonly string[];
    } = {}): Promise<ComposedDaemonModules> {
        const modules: ComposedDaemonModule[] = [];
        const configurationErrors: Array<{ owner: string; cause: ConfigurationError }> = [];
        for (const { owner, create } of FIRST_PARTY_MODULES) {
            if (registered.has(owner)) continue;
            try {
                for (const module of await create()) modules.push({ owner, module });
            } catch (cause) {
                if (!(cause instanceof ConfigurationError)) throw cause;
                configurationErrors.push({ owner: `module:${owner}`, cause });
            }
        }
        const { admitted } = await Meta.scanKind("module", {
            ...(cwd === undefined ? {} : { cwd }),
            ...(packageDirs === undefined ? {} : { packageDirs }),
        });
        for (const pkg of admitted.toSorted((a, b) => a.packageName.localeCompare(b.packageName))) {
            if (registered.has(pkg.packageName) || BUILTIN_MODULE_OWNERS.has(pkg.packageName)) continue;
            try {
                for (const module of await loadDiscoveredModule(pkg.dir, pkg.packageName, pkg.plurnk)) {
                    modules.push({ owner: pkg.packageName, module });
                }
            } catch (cause) {
                if (!(cause instanceof ConfigurationError)) throw cause;
                configurationErrors.push({ owner: `module:${pkg.packageName}`, cause });
            }
        }
        return { modules, configurationErrors };
    }

    static async validateConfiguration(directories: readonly string[], discoveryCwd?: string): Promise<void> {
        const extensionReport = await Meta.inspectConfiguredExtensions(discoveryCwd ?? process.cwd());
        const extensionErrors = extensionReport
            .filter((entry): entry is Extract<typeof entry, { readonly status: "missing" | "invalid" }> =>
                entry.status === "missing" || entry.status === "invalid")
            .map((entry) => new ConfigurationError("PLURNK_SERVICE_EXTENSIONS", entry.detail));
        validateMcp();
        await configuredDefinitions(directories);
        validateSchedule();
        const { modules, configurationErrors } = await ServiceModules.compose(
            discoveryCwd === undefined ? {} : { cwd: discoveryCwd },
        );
        const causes = [
            ...extensionErrors,
            ...configurationErrors.map(({ cause }) => cause),
            ...modules.flatMap(({ module }) => (module.contained ?? []).map(({ key, message }) => new ConfigurationError(key, message))),
        ];
        if (causes.length > 0) throw new Error(causes.map(({ message }) => message).join("\n"), { cause: causes[0] });
    }
}
