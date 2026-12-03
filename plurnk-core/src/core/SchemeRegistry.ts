import Log from "../schemes/Log.ts";
import Exec, { type WebFetch } from "../schemes/Exec.ts";
import TurnSource from "../schemes/TurnSource.ts";
import File from "../schemes/File.ts";
import Session from "../schemes/Session.ts";
import StorageScheme from "../schemes/Storage.ts";
import Workspace from "../schemes/Workspace.ts";
import Plurnk from "../schemes/Plurnk.ts";
import {
    Manifest,
    MessageScheme,
    PacketSections,
    SchemeDiscovery,
    type PacketSectionDraft,
    type PacketSectionTransformer,
    type RuntimeSchemeFacet,
    type SchemeHandler,
    type SchemeHandlerConstructor,
    type WebMaterializer,
} from "@plurnk/plurnk-schemes";
import { isRecord, type ParsedPath } from "@plurnk/plurnk-contracts";
import type { SchemeManifest } from "./scheme-types.ts";
import ExecOutputScheme from "../schemes/ExecOutputScheme.ts";
import PassiveStreamScheme from "../schemes/PassiveStreamScheme.ts";
import PassiveStreams from "./PassiveStreams.ts";
import type ExecutorRegistry from "./ExecutorRegistry.ts";
import type { RuntimeNamespaceOwner } from "./ExecutorRegistry.ts";
import type { Executor } from "@plurnk/plurnk-execs";
import { docsExcludeSet } from "./teaching.ts";
import type { CoreSchemeAdapter, CoreSchemeServices } from "./CoreSchemeServices.ts";
import Meta, {
    TEACHING_CORPUS,
    type ExtensionAttribution,
    type ExtensionAttributionContext,
} from "@plurnk/plurnk-meta";
import { readTeachingSource, type ReadTeaching } from "./teaching-corpus.ts";

// A handler that binds core services: the adapter contract's one hook, read where the registry binds.
// An object a scheme package constructs is a handler: every member is optional, and Manifest.of checks the one it must carry.
const constructedScheme = (value: unknown): value is RegisteredScheme => isRecord(value);
const bindsCore = (handler: object): handler is CoreSchemeAdapter => "bindCore" in handler && typeof handler.bindCore === "function";
const checksEnabled = (ctor: Function): ctor is SchemeHandlerConstructor & { readonly enabled: (env?: NodeJS.ProcessEnv) => boolean } =>
    "enabled" in ctor && typeof ctor.enabled === "function";

interface NamespaceClaim {
    readonly key: string;
    readonly label: string;
    readonly reserved: boolean;
    readonly fallback?: boolean;
}

interface RuntimeSchemeRegistration {
    readonly tag: string;
    readonly executor?: Executor;
    readonly manifest?: SchemeManifest;
    readonly owner: RuntimeNamespaceOwner;
    readonly facet?: RuntimeSchemeFacet;
}

// What the registry holds: a scheme handler, which may carry the packet-section hook the registry reads
// ({§network-address}).
export type RegisteredScheme = SchemeHandler & Partial<PacketSectionTransformer>;

interface WorkspaceSchemeSnapshot {
    readonly handlers: ReadonlyMap<string, RegisteredScheme>;
    readonly claims: ReadonlyMap<string, NamespaceClaim>;
}

export default class SchemeRegistry {
    // Handler store. Dispatcher supplies one context implementation to bundled
    // and discovered schemes alike.
    #handlers = new Map<string, RegisteredScheme>();
    #workspaceByOwner = new Map<number, Map<string, WorkspaceSchemeSnapshot>>();
    #readiness = new Map<object, Promise<void>>();
    #closures = new Map<object, Promise<void>>();
    #coreServices: CoreSchemeServices | undefined;
    #packageAttributions = new Map<string, ExtensionAttribution>();
    #packageAttributionSources = new Map<string, Set<object>>();
    // {§exec} — runtime-tag schemes (sh/js/…) that ALIAS the exec handler for output-entry
    // addressing (sh:///<id>). Routable via get(), but NOT separately taught or doc-materialized
    // (exec is taught once); else the catalog + docs bloat by one redundant line/entry per tag.
    #runtimeSchemes = new Set<string>();
    // One ownership ledger for built-ins, installed schemes, runtime output
    // faces, and programmatic schemes. {§core-extension-composition}
    #claims = new Map<string, NamespaceClaim>();
    #readTeaching: ReadTeaching;
    #referenceDocs: Promise<readonly { name: string; scheme: string | null; content: string }[]> | undefined;


    // `fetchWeb` ({§execution-output-identity}) is forwarded to the exec handler's content:null sink; default
    // = the https handler's web materializer, injectable so tests substitute automatic network acquisition.
    constructor(opts?: { fetchWeb?: WebFetch; readTeaching?: ReadTeaching }) {
        this.#readTeaching = opts?.readTeaching ?? readTeachingSource;
        this.#registerBuiltIn("log", new Log());
        // {§scheme} — `exec` owns both execution dispatch and stored `exec:///<runtime>/<id>` stream entries.
        this.#registerBuiltIn("exec", new Exec(opts?.fetchWeb, () => this.webMaterializer(), () => this.optionalWebMaterializer()));
        this.#registerBuiltIn("reasoning", new TurnSource("reasoning"));
        this.#registerBuiltIn("ops", new TurnSource("ops"));
        this.#registerBuiltIn("note", new TurnSource("note"));
        this.#registerBuiltIn("file", new File());
        this.#registerBuiltIn("session", new Session());
        this.#registerBuiltIn("workspace", new Workspace());
        this.#registerBuiltIn("storage", new StorageScheme());
        this.#registerClaimed("plurnk", new Plurnk("plurnk"), {
            key: "core-fallback:plurnk",
            label: "core fallback scheme 'plurnk'",
            reserved: false,
            fallback: true,
        });
        this.#registerClaimed("mcp", new Plurnk("mcp"), {
            key: "core-fallback:mcp",
            label: "core fallback scheme 'mcp'",
            reserved: false,
            fallback: true,
        });
        this.#registerBuiltIn("message", new MessageScheme("message"));
    }

    outputResource(manifest: SchemeManifest): ExecOutputScheme {
        const exec = this.#handlers.get("exec");
        if (!(exec instanceof Exec)) throw new Error("Stored output requires the exec scheme.");
        const handler = new ExecOutputScheme(manifest, exec);
        if (this.#coreServices === undefined) throw new Error("Stored output requires bound core services.");
        handler.bindCore(this.#coreServices);
        return handler;
    }

    passiveStreamResource(manifest: SchemeManifest): PassiveStreamScheme {
        const handler = new PassiveStreamScheme(manifest);
        if (this.#coreServices === undefined) throw new Error("Passive stream resource requires bound core services.");
        handler.bindCore(this.#coreServices);
        return handler;
    }

    allowsPassiveStreamScheme(name: string, _workspaceId?: number): boolean {
        if (PassiveStreams.isReservedNonPassiveScheme(name)) return false;
        const claim = this.#claims.get(name);
        if (claim !== undefined && !claim.key.startsWith("module-runtime:")) return false;
        return true;
    }

    register(name: string, handler: RegisteredScheme): void {
        const claim = SchemeRegistry.#programmaticClaim(name);
        this.#registerClaimed(name, handler, claim);
    }

    registerCore(name: string, handler: RegisteredScheme): void {
        this.#registerBuiltIn(name, handler);
    }

    static readonly #CORE_CLAIM: NamespaceClaim = {
        key: "core:@plurnk/plurnk-service",
        label: "core package '@plurnk/plurnk-service'",
        reserved: true,
    };

    #registerBuiltIn(name: string, handler: RegisteredScheme): void {
        this.#registerClaimed(name, handler, SchemeRegistry.#CORE_CLAIM);
    }

    #registerClaimed(name: string, handler: RegisteredScheme, claim: NamespaceClaim, sameOwnerRescan = false): boolean {
        if (this.#assertClaim(name, claim, sameOwnerRescan) === "same") return false;
        Manifest.of(handler, name);
        if (this.#coreServices !== undefined && bindsCore(handler)) handler.bindCore(this.#coreServices);
        this.#handlers.set(name, handler);
        this.#claims.set(name, claim);
        return true;
    }

    #assertClaim(name: string, incoming: NamespaceClaim, sameOwnerRescan: boolean): "new" | "same" {
        const existing = this.#claims.get(name);
        if (existing === undefined) return "new";
        if (sameOwnerRescan && existing.key === incoming.key) return "same";
        if (existing.fallback === true) return "new";
        if (existing.reserved) {
            throw new Error(`scheme name '${name}' is reserved by ${existing.label}; ${incoming.label} cannot claim it`);
        }
        throw new Error(`scheme name '${name}' is claimed by both ${existing.label} and ${incoming.label}`);
    }

    static #programmaticClaim(name: string): NamespaceClaim {
        return {
            key: `programmatic-scheme:${name}`,
            label: `programmatic scheme '${name}'`,
            reserved: false,
        };
    }

    static #externalSchemeClaim(packageName: string): NamespaceClaim {
        return {
            key: `scheme-package:${packageName}`,
            label: `scheme package '${packageName}'`,
            reserved: false,
        };
    }

    static #runtimeClaim(owner: RuntimeNamespaceOwner): NamespaceClaim {
        return owner.kind === "package"
            ? {
                key: `executor-package:${owner.name}`,
                label: `executor package '${owner.name}'`,
                reserved: false,
            }
            : {
                key: `module-runtime:${owner.name}`,
                label: `daemon module runtime '${owner.name}'`,
                reserved: false,
            };
    }

    bindCore(services: CoreSchemeServices): void {
        this.#coreServices = services;
        for (const handler of this.#allHandlers()) {
            if (bindsCore(handler)) handler.bindCore(services);
        }
    }

    // {§exec} — exec output entries address by their runtime tag as authority
    // (sh:///l/t/s). Register each discovered executor as its OWN per-tag scheme face
    // (ExecOutputScheme): READ/FIND tag-scoped via the executor's manifest, process-KILL
    // delegated to the shared Exec handler. Minted from the boot ExecutorRegistry; in-tree
    // names are reserved (a tag shadowing a built-in fails hard, never overrides it).
    registerRuntimeSchemes(executors: ExecutorRegistry): void {
        for (const tag of executors.availableRuntimes()) {
            const entry = executors.entry(tag);
            if (entry === undefined || entry.executor === null) {
                throw new Error(`Available runtime '${tag}' has no executor instance.`);
            }
            this.registerRuntimeScheme(tag, entry.executor, entry.namespaceOwner, undefined, true);
        }
    }

    // Register one executor tag's scheme face (the boot loop above or daemon-module setup).
    // Cross-family arbitration lives here so boot and module paths share one
    // namespace. {§core-extension-composition}
    registerRuntimeScheme(
        tag: string,
        executor: Executor,
        owner: RuntimeNamespaceOwner,
        facet?: RuntimeSchemeFacet,
        sameOwnerRescan = false,
    ): void {
        this.prepareRuntimeSchemes([{
            tag,
            executor,
            owner,
            facet,
        }], sameOwnerRescan)();
    }

    // Validate and construct a complete set before exposing any scheme name.
    // Pure executors participate in cross-family namespace arbitration (`#claims`) without
    // registering stored data schemes; faceted runtimes expose their `ExecOutputScheme` face.
    prepareRuntimeSchemes(
        registrations: readonly RuntimeSchemeRegistration[],
        sameOwnerRescan = false,
    ): () => void {
        const exec = this.#handlers.get("exec");
        if (!(exec instanceof Exec)) throw new Error("registerRuntimeScheme: the exec handler is not registered");
        const tags = new Set<string>();
        const prepared: Array<{
            tag: string;
            handler: ExecOutputScheme | null;
            claim: NamespaceClaim;
        }> = [];
        for (const { tag, executor, manifest, owner, facet } of registrations) {
            if (tags.has(tag)) {
                throw new Error(`scheme name '${tag}' occurs more than once in one registration batch`);
            }
            tags.add(tag);
            const claim = SchemeRegistry.#runtimeClaim(owner);
            if (this.#assertClaim(tag, claim, sameOwnerRescan) === "same") continue;
            const resolvedManifest = executor?.manifest ?? manifest;
            if (resolvedManifest === undefined) {
                throw new Error(`scheme '${tag}' requires an executor or manifest`);
            }
            if (facet === undefined) {
                Manifest.of({ manifest: resolvedManifest }, tag);
                prepared.push({ tag, handler: null, claim });
                continue;
            }
            const handler = new ExecOutputScheme(resolvedManifest, exec, facet);
            Manifest.of(handler, tag);
            if (this.#coreServices !== undefined) handler.bindCore(this.#coreServices);
            prepared.push({ tag, handler, claim });
        }
        return () => {
            for (const { tag, handler, claim } of prepared) {
                this.#claims.set(tag, claim);
                if (handler !== null) {
                    this.#handlers.set(tag, handler);
                    this.#runtimeSchemes.add(tag);
                }
            }
        };
    }

    async prepareWorkspaceRuntimeSchemes(
        workspaceId: number,
        namespaceOwner: string,
        registrations: readonly RuntimeSchemeRegistration[],
    ): Promise<() => () => void> {
        if (!Number.isSafeInteger(workspaceId) || workspaceId < 1) {
            throw new Error("workspace scheme snapshot requires a positive workspace id");
        }
        if (namespaceOwner.length === 0) {
            throw new Error("workspace scheme snapshot requires a non-empty namespace owner");
        }
        const exec = this.#handlers.get("exec");
        if (!(exec instanceof Exec)) throw new Error("workspace runtime scheme: the exec handler is not registered");
        const tags = new Set<string>();
        const handlers = new Map<string, RegisteredScheme>();
        const claims = new Map<string, NamespaceClaim>();
        const workspaceOwners = this.#workspaceByOwner.get(workspaceId);
        for (const { tag, executor, manifest, owner, facet } of registrations) {
            if (tags.has(tag)) {
                throw new Error(`scheme name '${tag}' occurs more than once in one workspace snapshot`);
            }
            tags.add(tag);
            if (owner.kind !== "module" || owner.name !== namespaceOwner) {
                throw new Error(`workspace scheme '${tag}' must be owned by daemon module runtime '${namespaceOwner}'`);
            }
            const incoming = SchemeRegistry.#runtimeClaim(owner);
            const base = this.#claims.get(tag);
            if (base !== undefined && base.fallback !== true) this.#throwClaimCollision(tag, base, incoming);
            for (const [peerOwner, snapshot] of workspaceOwners ?? []) {
                if (peerOwner === namespaceOwner) continue;
                const peer = snapshot.claims.get(tag);
                if (peer !== undefined) this.#throwClaimCollision(tag, peer, incoming);
            }
            const resolvedManifest = executor?.manifest ?? manifest;
            if (resolvedManifest === undefined) {
                throw new Error(`workspace scheme '${tag}' requires an executor or manifest`);
            }
            if (facet === undefined) {
                Manifest.of({ manifest: resolvedManifest }, tag);
                claims.set(tag, incoming);
                continue;
            }
            const handler = new ExecOutputScheme(resolvedManifest, exec, facet);
            Manifest.of(handler, tag);
            if (this.#coreServices !== undefined) handler.bindCore(this.#coreServices);
            await this.#readyHandler(handler);
            handlers.set(tag, handler);
            claims.set(tag, incoming);
        }
        const next: WorkspaceSchemeSnapshot = { handlers, claims };
        const previous = workspaceOwners?.get(namespaceOwner);
        return () => {
            const owners = this.#workspaceByOwner.get(workspaceId)
                ?? new Map<string, WorkspaceSchemeSnapshot>();
            if (handlers.size === 0 && claims.size === 0) owners.delete(namespaceOwner);
            else owners.set(namespaceOwner, next);
            if (owners.size === 0) this.#workspaceByOwner.delete(workspaceId);
            else this.#workspaceByOwner.set(workspaceId, owners);
            let pending = true;
            return () => {
                if (!pending) return;
                pending = false;
                const current = this.#workspaceByOwner.get(workspaceId)
                    ?? new Map<string, WorkspaceSchemeSnapshot>();
                if (previous === undefined) current.delete(namespaceOwner);
                else current.set(namespaceOwner, previous);
                if (current.size === 0) this.#workspaceByOwner.delete(workspaceId);
                else this.#workspaceByOwner.set(workspaceId, current);
            };
        };
    }

    #throwClaimCollision(name: string, existing: NamespaceClaim, incoming: NamespaceClaim): never {
        if (existing.reserved) {
            throw new Error(`scheme name '${name}' is reserved by ${existing.label}; ${incoming.label} cannot claim it`);
        }
        throw new Error(`scheme name '${name}' is claimed by both ${existing.label} and ${incoming.label}`);
    }

    // {§scheme-operation-dispatch} — the https handler publishes web materialization; core
    // reaches it here and names no extension package. Absent is a defect of the installation, not a fallback.
    webMaterializer(): WebMaterializer {
        const handler = this.#handlers.get("https");
        if (handler?.webMaterializer === undefined) throw new Error("web materialization requires an installed https scheme handler that publishes it");
        return handler.webMaterializer;
    }

    optionalWebMaterializer(): WebMaterializer | undefined {
        return this.#handlers.get("https")?.webMaterializer;
    }

    get(name: string, workspaceId?: number): RegisteredScheme | undefined {
        if (workspaceId !== undefined) {
            for (const snapshot of this.#workspaceByOwner.get(workspaceId)?.values() ?? []) {
                const handler = snapshot.handlers.get(name);
                if (handler !== undefined) return handler;
            }
        }
        return this.#handlers.get(name);
    }

    has(name: string, workspaceId?: number): boolean { return this.get(name, workspaceId) !== undefined; }

    manifestFor(name: string, workspaceId?: number): SchemeManifest | undefined {
        const handler = this.get(name, workspaceId);
        return handler === undefined ? undefined : Manifest.of(handler, name);
    }

    // {§execution-output-identity} The manifest that governs one coordinate: the live half of a
    // runtime scheme may state a representation of its own.
    manifestAt(name: string, target: ParsedPath | null, workspaceId?: number): SchemeManifest | undefined {
        const handler = this.get(name, workspaceId);
        return handler instanceof ExecOutputScheme ? handler.manifestAt(target) : this.manifestFor(name, workspaceId);
    }

    list(workspaceId?: number): string[] {
        return [...this.#effectiveHandlers(workspaceId).keys()].toSorted();
    }

    // {§scheme-operation-dispatch} — discovery proves importability; one successful
    // ready() per object identity proves advertised resources are usable.
    async ready(): Promise<void> {
        for (const handler of this.#allHandlers()) await this.#readyHandler(handler);
    }

    #readyHandler(handler: RegisteredScheme): Promise<void> {
        let readiness = this.#readiness.get(handler);
        if (readiness === undefined) {
            readiness = Promise.resolve().then(async () => {
                const ready = (handler as Partial<SchemeHandler>).ready;
                if (ready !== undefined) await ready.call(handler);
            });
            this.#readiness.set(handler, readiness);
        }
        return readiness;
    }

    // {§scheme-operation-dispatch} — aliases may share a handler. Attempt and await every
    // unique close once, then surface all failures together.
    async close(): Promise<void> {
        const closures = [...this.#allHandlers()].map((handler) => {
            let closure = this.#closures.get(handler);
            if (closure === undefined) {
                closure = Promise.resolve().then(async () => {
                    const close = (handler as Partial<SchemeHandler>).close;
                    if (close !== undefined) await close.call(handler);
                });
                this.#closures.set(handler, closure);
            }
            return closure;
        });
        const results = await Promise.allSettled(closures);
        const errors = results
            .filter((result): result is PromiseRejectedResult => result.status === "rejected")
            .flatMap((result) => result.reason instanceof AggregateError
                ? [...result.reason.errors]
                : [result.reason]);
        if (errors.length > 0) throw new AggregateError(errors, "scheme handler shutdown failed");
    }

    // A scheme's default channel (manifest.defaultChannel) — the channel a fragment-less
    // address targets. Drives the manifest's address-keyed channels (note 4).
    defaultChannelFor(scheme: string, workspaceId?: number): string {
        return this.manifestFor(scheme, workspaceId)?.defaultChannel ?? "body";
    }

    // {§scheme-address} Whether core itself registered `name`: a core scheme, whose acquisition is core's own.
    coreOwns(name: string): boolean {
        const claim = this.#claims.get(name);
        return claim?.key === SchemeRegistry.#CORE_CLAIM.key || claim?.key === "module-runtime:core" || claim?.fallback === true;
    }

    async #requiredDocs(): Promise<readonly { name: string; scheme: string | null; content: string }[]> {
        this.#referenceDocs ??= Promise.all(
            Object.entries(TEACHING_CORPUS.docs).map(async ([name, { source, scheme }]) =>
                ({ name, scheme, content: await this.#readTeaching(source) })),
        );
        return this.#referenceDocs;
    }

    // {§teaching-corpus} — exact meta-owned sources are required; manifest-owned
    // documentation is the deliberately optional fallback for every other scheme.
    async docs(workspaceId?: number): Promise<Array<{ name: string; scheme: string | null; content: string }>> {
        const required = await this.#requiredDocs();
        const excluded = docsExcludeSet();
        const out = required.filter(({ name, scheme }) => !excluded.has(name)
            && (scheme === null || (!excluded.has(scheme) && this.manifestFor(scheme, workspaceId)?.modelVisible === true)));
        for (const name of this.#effectiveHandlers(workspaceId).keys()) {
            if (this.#isRuntimeScheme(name, workspaceId)) continue; // {§exec} — runtime aliases share exec's doc, not their own
            if (excluded.has(name)) continue; // {§tools-resource-materialization} — exclude drops the doc
            const manifest = this.manifestFor(name, workspaceId);
            if (manifest?.modelVisible !== true) continue;
            const inline = manifest.documentation;
            if (required.some((doc) => doc.name === name)) continue;
            if (typeof inline === "string" && inline.length > 0) out.push({ name, scheme: name, content: inline });
        }
        return out;
    }


    // {§network-address} {§packet-assembly}.
    async transformSections(sections: PacketSectionDraft[], workspaceId?: number): Promise<PacketSectionDraft[]> {
        let current = PacketSections.assertDrafts(sections, "core packet defaults");
        for (const [name, handler] of this.#effectiveHandlers(workspaceId)) {
            if (typeof handler.transformSections !== "function") continue;
            current = PacketSections.assertDrafts(
                await handler.transformSections(current),
                `scheme '${name}' transformSections result`,
            );
        }
        return current;
    }

    // Discover first-party `@plurnk/*` scheme extensions through the framework's SchemeDiscovery
    // ({§extension-discovery}): in-tree built-in names take precedence, and discovered descriptors
    // are imported and registered.
    async discoverExternal(cwd: string = process.cwd()): Promise<void> {
        const { schemes, packageAttributions } = await SchemeDiscovery.discover({ cwd });
        for (const { name, packageName, exportName } of schemes) {
            const claim = SchemeRegistry.#externalSchemeClaim(packageName);
            if (this.#assertClaim(name, claim, true) === "same") continue;
            // {§extension-discovery} — a multi-scheme package names each scheme's export (`plurnk.schemes[].export`);
            // absent = the classic single default export. A declared export that isn't a constructor
            // fails the boot hard — a manifest naming a missing class is a misdeclaration, not a skip.
            const mod: unknown = await import(packageName);
            const Handler = isRecord(mod) ? mod[exportName ?? "default"] : undefined;
            if (typeof Handler !== "function") throw new Error(`external scheme '${name}' (${packageName}): export '${exportName ?? "default"}' is not a constructor`);
            if (checksEnabled(Handler) && !Handler.enabled()) continue;
            const handler: unknown = Reflect.construct(Handler, []);
            if (!constructedScheme(handler)) throw new Error(`external scheme '${name}' (${packageName}): the constructor returned no object`);
            this.#registerClaimed(name, handler, claim, true);
            const sources = this.#packageAttributionSources.get(packageName) ?? new Set<object>();
            sources.add(handler);
            this.#packageAttributionSources.set(packageName, sources);
            const attribution = packageAttributions.get(packageName);
            if (attribution !== undefined) this.#packageAttributions.set(packageName, attribution);
        }
    }

    // {§extension-discovery} — static declarations are always-on; each admitted
    // external handler may add or omit opaque tags for this exact attempt.
    attributions(context: ExtensionAttributionContext): ExtensionAttribution {
        const lists: ExtensionAttribution[] = [...this.#packageAttributions.values()];
        for (const [packageName, sources] of this.#packageAttributionSources) {
            for (const source of sources) {
                lists.push(Meta.runtimeAttribution(source, context, packageName));
            }
        }
        return Meta.composeAttributions(...lists);
    }

    #effectiveHandlers(workspaceId?: number): Map<string, RegisteredScheme> {
        const handlers = new Map(this.#handlers);
        if (workspaceId !== undefined) {
            for (const snapshot of this.#workspaceByOwner.get(workspaceId)?.values() ?? []) {
                for (const [name, handler] of snapshot.handlers) handlers.set(name, handler);
            }
        }
        return handlers;
    }

    // {§stream-control} — the Dispatcher asks whether a KILL target is a runtime stream face.
    isRuntimeScheme(name: string, workspaceId?: number): boolean {
        return this.#isRuntimeScheme(name, workspaceId);
    }

    #isRuntimeScheme(name: string, workspaceId?: number): boolean {
        if (this.#runtimeSchemes.has(name)) return true;
        if (workspaceId === undefined) return false;
        for (const snapshot of this.#workspaceByOwner.get(workspaceId)?.values() ?? []) {
            if (snapshot.handlers.has(name)) return true;
        }
        return false;
    }

    #allHandlers(): Set<RegisteredScheme> {
        const handlers = new Set(this.#handlers.values());
        for (const owners of this.#workspaceByOwner.values()) {
            for (const snapshot of owners.values()) {
                for (const handler of snapshot.handlers.values()) handlers.add(handler);
            }
        }
        return handlers;
    }
}
