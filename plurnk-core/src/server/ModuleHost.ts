// The host's side of the module seam. Modules code against `@plurnk/plurnk-modules` and the slices
// the frameworks own ({§module-seam-slices}); the daemon implements every slice and passes itself.
// The capability-provider functions are the Functionality coordinator's host interface: core's own,
// not part of the published contract.
import type { ProvidedSkillsSeam } from "@plurnk/plurnk-agent-skills";
import type {
    FunctionalityIdentity,
    FunctionalityOrigin,
    WorkspaceCapabilityGate,
    WorkspaceCapabilityIdentity,
} from "@plurnk/plurnk-contracts";
import type { RuntimeRegistration, RuntimeRegistrationSeam } from "@plurnk/plurnk-execs";
import type { FunctionalityAdapter, FunctionalitySeam, ModuleSetupSeam, PersonaRegistrySeam, ProviderMetadataSeam } from "@plurnk/plurnk-modules";
import type { RuntimeSchemeFacet, SchemeRegistrationSeam, ResourceTreeRegistrationSeam } from "@plurnk/plurnk-schemes";

interface HostAddressingHooks {
    resolveSelection?(
        verb: "enable" | "disable" | "remove",
        rawAlias: string,
        identity: FunctionalityIdentity,
        effective: ReadonlyMap<string, { readonly origin: FunctionalityOrigin; readonly definition: object; readonly enabled: boolean }>,
    ): Promise<readonly string[]>;
    coalescedOnAdd?(
        admittedAliases: readonly string[],
        definitions: Readonly<Record<string, { readonly origin: FunctionalityOrigin; readonly definition?: object; readonly enabled: boolean }>>,
        identity: FunctionalityIdentity,
    ): Promise<readonly string[]>;
}

// A family as the host's coordinator receives it: the runtimes a resident family prepares are
// executor registrations, and the face its manager may expose is a scheme facet.
export type HostFunctionalityAdapter = FunctionalityAdapter<RuntimeRegistration, RuntimeSchemeFacet> & HostAddressingHooks;

interface WorkspaceCapabilityContext extends WorkspaceCapabilityIdentity {
    readonly retain: () => () => void;
}

// {§module-lifecycle}
export interface WorkspaceCapabilityProvider {
    activate(context: WorkspaceCapabilityContext): void | Promise<void>;
    deactivate(identity: WorkspaceCapabilityIdentity): void | Promise<void>;
}

interface WorkspaceSchemeRegistration {
    readonly name: string;
    readonly facet: RuntimeSchemeFacet;
    readonly traits?: readonly string[];
}

// {§module-lifecycle}
export interface WorkspaceCapabilityReplacement extends WorkspaceCapabilityIdentity {
    readonly namespaceOwner: string;
    readonly state: unknown;
    readonly runtimes: readonly RuntimeRegistration[];
    readonly schemes?: readonly WorkspaceSchemeRegistration[];
}

export interface WorkspaceCapabilityPublication {
    readonly gate?: WorkspaceCapabilityGate;
    // Publish the coordinator's view in the same synchronous commit as the registries.
    // The returned undo runs before failed-publication document reconciliation.
    readonly publish?: () => () => void;
}

// {§module-lifecycle} — the coordinator's host interface.
interface CapabilityProviderSeam {
    registerWorkspaceCapabilityProvider(namespaceOwner: string, provider: WorkspaceCapabilityProvider): void;
    readWorkspaceModuleState(workspaceId: number, namespaceOwner: string): Promise<unknown>;
    replaceWorkspaceCapabilities(replacement: WorkspaceCapabilityReplacement): Promise<void>;
}

// Everything the daemon hands a module at setup: every published slice, and core's own interface.
export type HostSetupSeam = ModuleSetupSeam
    & Required<Pick<
        ModuleSetupSeam,
        | "readWorkspaceModuleEntry"
        | "listWorkspaceModuleEntries"
        | "writeWorkspaceModuleEntry"
        | "deleteWorkspaceModuleEntry"
        | "clearWorkspaceModuleEntries"
    >>
    & FunctionalitySeam<RuntimeRegistration, RuntimeSchemeFacet>
    & RuntimeRegistrationSeam
    & SchemeRegistrationSeam
    & ResourceTreeRegistrationSeam
    & ProvidedSkillsSeam
    & PersonaRegistrySeam
    & ProviderMetadataSeam
    & CapabilityProviderSeam;
