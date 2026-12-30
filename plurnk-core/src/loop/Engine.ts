import { RuntimeInvocation, RuntimeTag } from "@plurnk/plurnk-execs";
import type { ClientInteractionProjection, ClientInteractionResolution, ExteriorActorProfile, FindStatement, PlurnkStatement, ParsedPath, MessageEvidence, ProposalResolution, Notice, ProposalProjection, ApplicationOwnerIdentity, ApplicationGauge, LoopGateSettledNotification, ServiceStorageStatus } from "@plurnk/plurnk-contracts";
import type SchemeRegistry from "../schemes/SchemeRegistry.ts";
import { Mimetypes, emptyRegistry } from "@plurnk/plurnk-mimetypes/runtime";
import Meta from "@plurnk/plurnk-meta";
import type { Db } from "../sql/Db.ts";
import type HostPaths from "../config/HostPaths.ts";
import type { PlurnkSchemeContext } from "../schemes/scheme-types.ts";
import type ExecutorRegistry from "../schemes/ExecutorRegistry.ts";
import type { RegistryEntry, RuntimeRegistryRegistration } from "../schemes/ExecutorRegistry.ts";
import type { EngineNotifications } from "../session/notifications.ts";
import type { MessageOpener } from "../schemes/ChannelWrite.ts";
import { contentWeight } from "../sql/content-weight.ts";
import LiveSubscriptions from "../schemes/LiveSubscriptions.ts";
import LoopLifecycle from "../session/LoopLifecycle.ts";

// The engine's collaborators — each owns one machine; Engine owns the loop/turn
// lifecycle and wires them together as the public facade.
import NoticeChannel from "../packet/NoticeChannel.ts";
import ProblemLog from "../packet/ProblemLog.ts";
import StrikeRail from "./StrikeRail.ts";
import PacketBuilder from "../packet/PacketBuilder.ts";
import ProposalLifecycle from "./ProposalLifecycle.ts";
import type { ProposalPendingEvent } from "./ProposalLifecycle.ts";
import ClientInteractions, { type ClientInteractionPendingEvent, type RehydratableQuestionRow } from "../session/ClientInteractions.ts";
import Exec from "../schemes/Exec.ts";
import Dispatcher from "./Dispatcher.ts";
import type { SessionFamilySelectionResolver, StorageAdmissionCheck } from "./DispatchAdmission.ts";
import type HostResourceCache from "../server/HostResourceCache.ts";
import EntryAddressBinding from "../schemes/EntryAddressBinding.ts";
import type { ClientEntryAcquisition, DispatchContext, DispatchResult } from "./Dispatcher.ts";
import TurnRunner from "./TurnRunner.ts";
import { observed } from "../observe/spans.ts";
import { providerRequestFromStorageRow, type ProviderRequestStorageRow } from "./provider-accounting.ts";

// Proposal types are part of Engine's public API (resolveProposal/onProposalPending);
// their definitions live with the lifecycle.
export type { ProposalPendingEvent } from "./ProposalLifecycle.ts";
import WorkspaceDerivations, { type WorkspaceDerivationStatus } from "../schemes/WorkspaceDerivations.ts";
export type { WorkspaceDerivationStatus };
export type WithWorkspaceTurn = <T>(workspaceId: number, sessionId: number, run: () => Promise<T>, signal?: AbortSignal) => Promise<T>;
export type WorkspaceTurnStarting = (args: {
    workspaceId: number;
    sessionId: number;
    loopId: number;
}) => Promise<readonly Notice[] | void>;


// Provider contract owned by @plurnk/plurnk-providers; engine is the consumer.
import type { Provider, ProviderAccounting, ProviderCallAttribution, ProviderCallKind } from "@plurnk/plurnk-providers";
import { aggregateProviderAccounting } from "@plurnk/plurnk-providers";
import { OutputScheme, PathMimetype, TEXT_PRIMITIVE_MIMETYPE, type RuntimeSchemeFacet } from "@plurnk/plurnk-schemes";
import EntryCrud from "../schemes/_entry-crud.ts";
import LoopDriver from "./LoopDriver.ts";
import ProviderInstantiate from "./ProviderInstantiate.ts";

type ModuleRuntimeRegistration = RuntimeRegistryRegistration & {
    readonly scheme?: RuntimeSchemeFacet;
};

export type LoopUsage = {
    accounting: ProviderAccounting;
    curationWeight: number | null;
    curationBudget: number | null;
    contextTokens: number | null;
    contextCapacity: number | null;
    meta: Record<string, unknown>;
};


// The wall's abort reason — runLoop branches a mid-turn teardown to the 504 terminal on it.
export default class Engine {
    static fingerprintTurn(ops: ReadonlyArray<PlurnkStatement>): string {
        return StrikeRail.fingerprintTurn(ops);
    }

    static detectCycle(
        history: ReadonlyArray<string>,
        minCycles: number,
        maxCyclePeriod: number,
    ): { detected: false } | { detected: true; period: number; cycles: number } {
        return StrikeRail.detectCycle(history, minCycles, maxCyclePeriod);
    }

    #db: Db;
    #lifecycle: LoopLifecycle;
    #schemes: SchemeRegistry;
    #mimetypes: Mimetypes;
    // {§tokenomics} — the stable model-independent ruler used
    // for write-time, catalog, receipt, and packet weights.
    #weighContent: (text: string) => number;
    // Boot-discovered runtime executors. Daemon builds + sets via
    // setExecutors at start(); undefined until then (and in bare tests).
    #executors: ExecutorRegistry | undefined;
    // Per-turn running-session READ obligations. {§session-loop-lifecycle}

    // The collaborators. Engine constructs them (they share its deps via
    // thunks where the value is late-injected — executors, loop signals)
    // and fronts their public surface.
    #notices: NoticeChannel;
    #problems: ProblemLog;
    #strikes: StrikeRail;
    #packets: PacketBuilder;
    #proposals: ProposalLifecycle;
    #interactions: ClientInteractions;
    #dispatcher: Dispatcher;
    #turnRunner: TurnRunner;
    readonly #liveSubscriptions = new LiveSubscriptions();

    // Per-loop AbortController for cancellation propagation into scheme
    // ctx.signal. runLoop creates one at entry, cleans up at end. Engine
    // cancellation paths (strikes, max_turns, external) abort it.
    // Streaming schemes (exec) chain their per-spawn controllers off
    // ctx.signal so cancelled loops tear down their background spawns.
    #loopSignals = new Map<number, AbortSignal>();
    // {§message-arrival}: one loop's message allocation and
    // persistence is a serial critical section. A completed later write can
    // therefore never overtake or replace an earlier concurrent arrival.
    #messageWriteLocks = new Map<number, Promise<unknown>>();
    readonly #derivations = new WorkspaceDerivations();
    readonly #isStoragePressured: ((workspaceId: number) => boolean) | undefined;

    #queueWorkspaceWarm(ctx: PlurnkSchemeContext, invalidate = true, materialize = true, force = false): Promise<void> {
        const skipSearchIndex = !force && this.#isStoragePressured?.(ctx.workspaceId) === true;
        return this.#derivations.queue(ctx, invalidate, materialize, skipSearchIndex);
    }
    workspaceDerivationStatus(workspaceId: number): WorkspaceDerivationStatus | null {
        return this.#derivations.status(workspaceId);
    }

    hasActiveDerivations(): boolean {
        return this.#derivations.hasActiveWarms();
    }

    evictWorkspaceCaches(workspaceId: number): void {
        this.#derivations.evict(workspaceId);
        this.#dispatcher.evictWorkspaceCache(workspaceId);
        this.#proposals.evictWorkspaceCache(workspaceId);
    }

    cancelDerivations(reason?: unknown): void {
        this.#derivations.cancel(reason);
    }

    drainDerivations(ignoredReason?: unknown): Promise<void> {
        return this.#derivations.drain(ignoredReason);
    }

    drainWorkspaceDerivations(workspaceId: number): Promise<void> {
        return this.#derivations.drainWorkspace(workspaceId);
    }
    readonly #notify: EngineNotifications;
    readonly #withWorkspaceTurn: WithWorkspaceTurn;
    readonly #workspaceTurnStarting: WorkspaceTurnStarting | undefined;
    readonly #loopDriver: LoopDriver;

    // The daemon's callbacks arrive flat and travel as one bundle ({§session-loop-lifecycle}).
    constructor({ db, lifecycle, schemes, mimetypes, withWorkspaceTurn, workspaceTurnStarting, weigh, hostPaths, storageStatus, packetStorageStatus, storageInvalidateFs, checkStorageAdmission, noteStorageDeletion, isStoragePressured, beforeWorkspaceOperation, afterWorkspaceExec, hostResourceCache, resolveSessionFamilySelection, resolveCausalActors, ...notify }: {
        db: Db;
        lifecycle?: LoopLifecycle;
        schemes: SchemeRegistry;
        mimetypes?: Mimetypes;
        withWorkspaceTurn?: WithWorkspaceTurn;
        workspaceTurnStarting?: WorkspaceTurnStarting;
        weigh?: (text: string) => number;
        hostPaths?: HostPaths;
        storageStatus?: (args?: { readonly workspaceId?: number; readonly callerSessionId?: number; readonly refresh?: boolean; readonly autoReclaimOnPressure?: boolean; readonly readOnly?: boolean }) => Promise<ServiceStorageStatus>;
        packetStorageStatus?: (workspaceId: number, callerSessionId?: number) => Promise<ServiceStorageStatus | null>;
        storageInvalidateFs?: (projectRoot?: string | null) => void;
        checkStorageAdmission?: StorageAdmissionCheck;
        noteStorageDeletion?: (args: { readonly workspaceId: number }) => Promise<void>;
        isStoragePressured?: (workspaceId: number) => boolean;
        beforeWorkspaceOperation?: (workspaceId: number) => Promise<(() => void) | void>;
        afterWorkspaceExec?: (workspaceId: number) => Promise<void>;
        hostResourceCache?: (scheme: string, authority: string, tree: unknown) => HostResourceCache | null;
        resolveSessionFamilySelection?: SessionFamilySelectionResolver;
        resolveCausalActors?: (args: { readonly workspaceId: number; readonly sessionId: number; readonly loopId: number }) => Promise<readonly ExteriorActorProfile[]>;
    } & EngineNotifications) {
        this.#db = db;
        this.#lifecycle = lifecycle ?? new LoopLifecycle(db);
        this.#schemes = schemes;
        this.#notify = notify;
        this.#withWorkspaceTurn = withWorkspaceTurn ?? (async (_workspaceId, _sessionId, run) => run());
        this.#workspaceTurnStarting = workspaceTurnStarting;
        // Default to empty discovery — standalone Engine construction (in
        // tests) gets no handlers, and content flows through the framework's
        // raw-content fitContent fallback. Daemon-managed Engine receives a
        // production-configured Mimetypes via the constructor arg.
        this.#mimetypes = mimetypes ?? new Mimetypes({
            discovery: { registry: emptyRegistry(), handlers: new Map(), packageAttributions: new Map() } });
        // {§tokenomics} — standalone construction and the daemon
        // use the same default; provider request counting remains confined to
        // provider-owned capacity assessment.
        this.#weighContent = weigh ?? contentWeight;

        const executors = (): ExecutorRegistry | undefined => this.#executors;
        const loopSignal = (loopId: number): AbortSignal | undefined => this.#loopSignals.get(loopId);
        this.#notices = new NoticeChannel({ db, notify: notify.noticeNotify });
        this.#problems = new ProblemLog(db, this.#weighContent);
        this.#strikes = new StrikeRail(db);
        const readPacketStorage = packetStorageStatus
            ?? (storageStatus === undefined
                ? undefined
                : (workspaceId: number, callerSessionId?: number) =>
                    storageStatus({ workspaceId, ...(callerSessionId === undefined ? {} : { callerSessionId }) }));
        this.#packets = new PacketBuilder({
            db,
            schemes,
            executors,
            ...(hostPaths === undefined ? {} : { hostPaths }),
            ...(notify.resolvePersona === undefined ? {} : { resolvePersona: notify.resolvePersona }),
            ...(readPacketStorage === undefined ? {} : { storageStatus: readPacketStorage }) });
        this.#interactions = new ClientInteractions(
            db,
            resolveCausalActors === undefined ? undefined : { resolveCausalActors },
        );
        const entryAddresses = new EntryAddressBinding();
        this.#proposals = new ProposalLifecycle({
            db, schemes, notices: this.#notices, notify,
            weigh: this.#weighContent, mimetypes: this.#mimetypes, executors, loopSignal,
            liveSubscriptions: this.#liveSubscriptions,
            interactions: this.#interactions,
            entryAddresses });
        this.#isStoragePressured = isStoragePressured;
        this.#dispatcher = new Dispatcher({
            db, lifecycle: this.#lifecycle, schemes, mimetypes: this.#mimetypes,
            weigh: this.#weighContent,
            notices: this.#notices, proposals: this.#proposals,
            interactions: this.#interactions,
            executors, loopSignal,
            settleDerivations: (context) => this.#queueWorkspaceWarm(context, true, false, true),
            notify,
            liveSubscriptions: this.#liveSubscriptions,
            entryAddresses,
            ...(checkStorageAdmission === undefined ? {} : { checkStorageAdmission }),
            ...(noteStorageDeletion === undefined ? {} : { noteStorageDeletion }),
            ...(beforeWorkspaceOperation === undefined ? {} : { beforeWorkspaceOperation }),
            ...(afterWorkspaceExec === undefined ? {} : { afterWorkspaceExec }),
            ...(resolveSessionFamilySelection === undefined ? {} : { resolveSessionFamilySelection }) });
        this.#turnRunner = new TurnRunner({
            db,
            schemes,
            mimetypes: this.#mimetypes,
            weigh: this.#weighContent,
            notices: this.#notices,
            problems: this.#problems,
            packets: this.#packets,
            dispatcher: this.#dispatcher,
            notify,
            executors,
            loopSignal,
            interactions: this.#interactions,
            warmWorkspace: (context, invalidate, materialize) =>
                this.#queueWorkspaceWarm(context, invalidate, materialize),
            dispatch: (context) => this.dispatch(context),
            resolveSessionProviderIdentity: (sessionId) => this.resolveSessionProviderIdentity(sessionId),
            resolveCallAttribution: (args) => this.resolveCallAttribution(args),
            loopGauge: async (loopId) => Engine.clientGauge(await this.loopGauge(loopId)) });
        schemes.bindCore({
            db,
            mimetypes: this.#mimetypes,
            executors,
            weigh: this.#weighContent,
            streamEventNotify: notify.streamEventNotify,
            wakeSessionNotify: notify.wakeSessionNotify,
            injectSession: notify.injectSession,
            pushNotice: (workspaceId, sessionId, loopId, notice) => this.#notices.push(workspaceId, sessionId, loopId, notice),
            defaultChannelFor: (scheme, workspaceId) => schemes.defaultChannelFor(scheme, workspaceId),
            settleDerivations: (context) => this.#queueWorkspaceWarm(context, true, false, true),
            resolveEntryAddress: (target, ctx) => this.#dispatcher.bindEntryAddress(target, ctx),
            readExecSource: (statement, ctx) => this.#dispatcher.readExecSource(statement, ctx),
            referenceVisibility: (ctx, scheme) => this.#dispatcher.referenceVisibility(ctx, scheme),
            requestInteraction: (request, ids, signal) => this.#interactions.request(request, ids, signal),
            liveSubscriptions: this.#liveSubscriptions,
            ...(hostPaths === undefined ? {} : { hostPaths }),
            ...(storageStatus === undefined ? {} : { storageStatus }),
            ...(storageInvalidateFs === undefined ? {} : { storageInvalidateFs }),
            ...(notify.fileChangedNotify === undefined ? {} : { fileChangedNotify: notify.fileChangedNotify }),
            ...(hostResourceCache === undefined ? {} : { hostResourceCache }),
            ...(resolveSessionFamilySelection === undefined ? {} : { resolveSessionFamilySelection }) });
        this.#loopDriver = new LoopDriver({
            loopSignals: this.#loopSignals,
            db: this.#db,
            lifecycle: this.#lifecycle,
            schemes: this.#schemes,
            notices: this.#notices,
            strikes: this.#strikes,
            withWorkspaceTurn: this.#withWorkspaceTurn,
            workspaceTurnStarting: this.#workspaceTurnStarting,
            runTurn: this.runTurn.bind(this),
            resolveSessionProviderIdentity: (sessionId) => this.resolveSessionProviderIdentity(sessionId),
        });
        // {§provider-inference-admission} Yield any held inter-turn GPU handoff reservation immediately
        // when a loop blocks on human-in-the-loop review or client interaction.
        this.#proposals.onPending((event) => {
            if (event.disposition.decision === "review") this.#loopDriver.yieldLane(event.loopId);
        });
        this.#interactions.onPending((event) => {
            this.#loopDriver.yieldLane(event.loopId);
        });
    }

    // Late injection: the executor registry is async-built at daemon start()
    // (discover + probe), after Engine construction.
    // {§mcp-expressions} — the tags the parser must know for a workspace's executors.
    executorTags(workspaceId?: number): readonly string[] {
        return this.#executors?.availableRuntimes(workspaceId) ?? [];
    }

    get executors(): ExecutorRegistry | undefined {
        return this.#executors;
    }

    setExecutors(executors: ExecutorRegistry): void {
        this.#executors = executors;
    }

    // {§functionality-model-projection} — the coordinator's per-Session generated
    // documents join the Session's reference entries.
    setFunctionalityDocuments(documents: (workspaceId: number) => Array<{ family: string; pathname: string; content: string }>): void {
        this.#packets.setFunctionalityDocuments(documents);
    }

    // {§core-extension-composition} {§executor-policy} (#1608): PLURNK_EXECS_* gates discovered
    // `exec` host-subprocess packages in Discover.scan(); core Functionality projection and
    // module protocol runtimes govern their own confinement boundaries.
    static #normalizeRuntimes(registrations: readonly ModuleRuntimeRegistration[]): ModuleRuntimeRegistration[] {
        return registrations.map(({ tag, entry, scheme }) => {
            RuntimeTag.assert(tag, "module runtime");
            return {
                tag,
                entry: {
                    ...entry,
                    invocation: RuntimeInvocation.assert(entry.invocation, entry.namespaceOwner.name, tag),
                },
                scheme,
            };
        });
    }

    // {§core-extension-composition} Both registries prepare before either publishes.
    registerRuntimes(registrations: readonly ModuleRuntimeRegistration[]): void {
        if (this.#executors === undefined) throw new Error("registerRuntimes: executor registry not wired yet");
        const normalized = Engine.#normalizeRuntimes(registrations);
        const commitExecutors = this.#executors.prepareRegistrations(normalized);
        const commitSchemes = this.#schemes.prepareRuntimeSchemes(
            normalized.map(({ tag, entry, scheme }) => ({
                tag,
                executor: entry.executor,
                owner: entry.namespaceOwner,
                facet: scheme })),
        );
        commitSchemes();
        commitExecutors();
    }

    registerRuntime(tag: string, entry: RegistryEntry, scheme?: RuntimeSchemeFacet): void {
        this.registerRuntimes([{ tag, entry, scheme }]);
    }

    async prepareWorkspaceRuntimes(
        workspaceId: number,
        namespaceOwner: string,
        registrations: readonly ModuleRuntimeRegistration[],
        schemes: ReadonlyArray<{ readonly name: string; readonly facet: RuntimeSchemeFacet; readonly traits?: readonly string[] }> = [],
    ): Promise<() => () => void> {
        if (this.#executors === undefined) {
            throw new Error("prepareWorkspaceRuntimes: executor registry not wired yet");
        }
        const normalized = Engine.#normalizeRuntimes(registrations);
        const commitExecutors = this.#executors.prepareWorkspaceRegistrations(
            workspaceId,
            namespaceOwner,
            normalized,
        );
        const owner = { kind: "module" as const, name: namespaceOwner };
        const commitSchemes = await this.#schemes.prepareWorkspaceRuntimeSchemes(
            workspaceId,
            namespaceOwner,
            [
                ...normalized.map(({ tag, entry, scheme }) => ({
                    tag,
                    executor: entry.executor,
                    owner: entry.namespaceOwner,
                    facet: scheme })),
                ...schemes.map(({ name, facet, traits }) => ({
                    tag: name,
                    manifest: {
                        ...OutputScheme.manifestFromRuntime({
                            name,
                            glyph: facet.manifest?.glyph ?? "🧩",
                            channels: { readable: "text/markdown", results: "application/json" },
                            defaultChannel: "body",
                            traits,
                        }),
                        writableBy: ["_plurnk" as const],
                        folderScopes: true,
                        textEditScopes: true,
                    },
                    owner,
                    facet,
                })),
            ],
        );
        return () => {
            const rollbackSchemes = commitSchemes();
            const rollbackExecutors = commitExecutors();
            let pending = true;
            return () => {
                if (!pending) return;
                pending = false;
                rollbackExecutors();
                rollbackSchemes();
            };
        };
    }

    // The session's durable opaque identity for provider calls; fail hard when a
    // session has none. {§machine-processes}
    async resolveSessionProviderIdentity(sessionId: number): Promise<{ sessionId: string }> {
        const identity = await this.#db.engine_session_provider_identity.get<{
            session_id: string;
        }>({ session_id: sessionId });
        if (identity === undefined) {
            throw new Error(`resolveSessionProviderIdentity: session ${sessionId} has no provider identity`);
        }
        return { sessionId: identity.session_id };
    }

    // {§provider-request-authority} Resolve structured call attribution (and optional DaemonModule
    // metadata) only when the route opted into attribution headers (or leaves attributionHeaders
    // undeclared, as in Mock). Routes with empty opt-in incur zero lookup or contributor overhead.
    async resolveCallAttribution(args: {
        readonly provider: Provider;
        readonly loopId: number;
        readonly turnId: number;
        readonly callKind: ProviderCallKind;
    }): Promise<ProviderCallAttribution | undefined> {
        const enabled = args.provider.attributionHeaders;
        if (enabled !== undefined && enabled.size === 0) return undefined;
        const row = await this.#db.engine_call_attribution.get<{
            workspace_id: number;
            workspace_name: string;
            session_id: number;
            session_name: string;
            actor: string | null;
        }>({ loop_id: args.loopId });
        if (row === undefined) {
            throw new Error(`resolveCallAttribution: loop ${args.loopId} not found`);
        }
        const wantsModule = enabled === undefined || enabled.has("module");
        const moduleMetadata = wantsModule && this.#notify.collectProviderMetadata !== undefined
            ? await this.#notify.collectProviderMetadata(Object.freeze({
                workspaceId: row.workspace_id,
                workspaceName: row.workspace_name,
                sessionId: row.session_id,
                sessionName: row.session_name,
                actor: row.actor,
                loopId: args.loopId,
                turnId: args.turnId,
                provider: ProviderInstantiate.providerIdOf(args.provider) ?? "unknown",
                model: args.provider.model,
                callKind: args.callKind,
            }))
            : undefined;
        return {
            workspaceId: row.workspace_id,
            workspaceName: row.workspace_name,
            sessionId: row.session_id,
            sessionName: row.session_name,
            actor: row.actor,
            loopId: args.loopId,
            turnId: args.turnId,
            ...(moduleMetadata === undefined ? {} : { moduleMetadata }),
        };
    }

    // {§emission-admission} — reporting derives from exact provider-request evidence;
    // malformed durable tags fail here instead of being silently filtered.
    async loopAttributions(loopId: number): Promise<string[]> {
        const rows = await this.#db.engine_loop_attributions.all<{ attribution: unknown }>({ loop_id: loopId });
        const tags = rows.map(({ attribution }, index) => {
            if (typeof attribution !== "string" || attribution.length === 0) {
                throw new TypeError(`loop ${loopId} attribution row ${index} is not a non-empty string`);
            }
            return attribution;
        });
        return [...Meta.composeAttributions(tags)];
    }

    // The request ledger is cardinal evidence; its aggregate and the latest-turn
    // occupancy gauge are derived projections. {§tokenomics},
    // {§notifications}, {§provider-request-accounting}
    async loopUsage(loopId: number): Promise<LoopUsage> {
        const [gauge, requests] = await Promise.all([
            this.loopGauge(loopId),
            this.#db.engine_loop_provider_requests.all<ProviderRequestStorageRow>({ loop_id: loopId }),
        ]);
        return { accounting: aggregateProviderAccounting(requests.map(providerRequestFromStorageRow)), ...gauge };
    }

    // {§tokenomics} The four facts a client's gauge shows.
    static clientGauge({ curationWeight, curationBudget, contextTokens, contextCapacity }: ApplicationGauge): ApplicationGauge {
        return { curationWeight, curationBudget, contextTokens, contextCapacity };
    }

    // {§tokenomics} The loop's client gauge and its latest turn's provider metadata.
    async loopGauge(loopId: number): Promise<Omit<LoopUsage, "accounting">> {
        const row = await this.#db.engine_loop_usage.get<{
            context_tokens: number | null;
            curation_weight: number | null;
            curation_budget: number | null;
            context_capacity: number | null;
            meta: string | null;
        }>({ loop_id: loopId });
        if (row === undefined) throw new Error(`loopGauge: loop ${loopId} does not exist`);
        return {
            // Latest assembled request's curatable log weight ({§tokenomics}).
            curationWeight: row.curation_weight,
            // Latest provider-derived curatable room ({§tokenomics}).
            curationBudget: row.curation_budget,
            // Latest emission call's last physical request, not the billed total.
            contextTokens: row.context_tokens,
            // Request-shaped physical capacity from that same latest emission call.
            contextCapacity: row.context_capacity,
            // Latest turn's opaque provider metadata. {§provider-surface}
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- {§db-migrations}: the metadata is read back as the row stored it
            meta: JSON.parse(row.meta ?? "{}") as Record<string, unknown> };
    }

    // {§methods-workspace-create} — the spend of a session and its descendants since the session
    // began; nothing spent projects explicit zero ({§provider-request-accounting}).
    async sessionAccounting(sessionId: number): Promise<ProviderAccounting> {
        const requests = await this.#db.engine_session_provider_requests.all<ProviderRequestStorageRow>({ session_id: sessionId });
        return aggregateProviderAccounting(requests.map(providerRequestFromStorageRow));
    }

    runTurn(args: Parameters<TurnRunner["runTurn"]>[0]): ReturnType<TurnRunner["runTurn"]> {
        return this.#turnRunner.runTurn(args);
    }
    executeAdmittedTurn(
        args: Parameters<TurnRunner["executeAdmittedTurn"]>[0],
    ): ReturnType<TurnRunner["executeAdmittedTurn"]> {
        return this.#turnRunner.executeAdmittedTurn(args);
    }
    referenceEntries(workspaceId: number): Promise<Array<{ scheme: "plurnk" | "mcp"; pathname: string; content: string }>> {
        return this.#packets.referenceEntries(workspaceId);
    }

    async reconcileReferenceEntries(
        workspaceId: number,
        writes: readonly { readonly scheme: "plurnk" | "mcp"; readonly pathname: string; readonly content: string }[],
        deletes: readonly { readonly scheme: "plurnk" | "mcp"; readonly pathname: string }[],
    ): Promise<void> {
        if (writes.length === 0 && deletes.length === 0) return;
        const ctx: PlurnkSchemeContext = {
            db: this.#db,
            workspaceId,
            sessionId: 0,
            loopId: 0,
            turnId: 0,
            writer: "_plurnk",
            signal: undefined,
            weigh: this.#weighContent,
            mimetypes: this.#mimetypes,
            defaultChannelFor: (s) => this.#schemes.defaultChannelFor(s),
            pushNotice: (notice) => this.#notices.notify(workspaceId, null, 0, notice),
        };
        for (const { scheme, pathname } of deletes) {
            await EntryCrud.deleteEntry({ authority: "", pathname }, ctx, scheme);
        }
        for (const { scheme, pathname, content } of writes) {
            const mimetype = await PathMimetype.resolve(pathname, TEXT_PRIMITIVE_MIMETYPE, this.#mimetypes);
            await EntryCrud.writeEntry(
                { authority: "", pathname },
                { channels: { body: { content, mimetype } } },
                ctx,
                scheme,
                { defaultChannel: "body" },
            );
        }
        await this.#queueWorkspaceWarm(ctx, true, false);
    }

    sessionCurationOverflow(sessionId: number, provider: Provider): ReturnType<PacketBuilder["sessionCurationOverflow"]> {
        return this.#packets.sessionCurationOverflow(sessionId, provider);
    }

    // {§env-delta} — materialize one closed interval of the ambient
    // occurrence journal into this session's self-contained log. #67 owns only
    // the remaining model-facing actor-name projection.
    cancelSubscription(subscriptionId: number): Promise<boolean> {
        return this.#liveSubscriptions.cancel(subscriptionId);
    }

    subscriptionConcluded(subscriptionId: number): Promise<void> {
        return this.#liveSubscriptions.concluded(subscriptionId);
    }

    reapLoopStreams(loopId: number): Promise<number[]> {
        return this.#liveSubscriptions.reapLoop(loopId);
    }

    discardLoopNotices(loopId: number): void {
        this.#notices.delete(loopId);
    }

    // {§env-delta} — exec streams as an instance of the ambient-observe machine:
    // each turn, emit each owned channel's next publishable content as a foisted READ row. It is
    // 200 while the channel streams and preserves the exact terminal result when closed. Intermediate
    // observations stay out of the log; the terminal observation becomes visible. The cursor is the
    // streamEnd recorded on the channel's prior observation. {§exec-stream}
    async dispatch(context: DispatchContext): Promise<DispatchResult> {
        return observed( // {§observability-boundary}
            "op.dispatch",
            { op: context.statement.op },
            async (span) => {
                try {
                    const { result } = await this.#dispatcher.dispatch(context);
                    span.setAttribute("status", result.status);
                    return result;
                } finally {
                    await this.#notices.flush();
                }
            },
        );
    }

    recordClientLogEntry(args: {
        readonly statement: PlurnkStatement;
        readonly result: DispatchResult;
        readonly workspaceId: number;
        readonly sessionId: number;
        readonly loopId: number;
        readonly turnId: number;
        readonly sequence?: number;
    }): Promise<number> {
        return this.#dispatcher.recordClientLogEntry(args);
    }

    // {§methods} The channel an address without a fragment selects: its scheme's default there.
    defaultChannelAt(target: ParsedPath & { readonly kind: "url" }, workspaceId: number): string | undefined {
        return this.#schemes.manifestAt(target.scheme, target, workspaceId)?.defaultChannel;
    }

    // {§scheme-address}
    readClientEntry(context: {
        target: ParsedPath;
        workspaceId: number;
        sessionId: number;
    }): Promise<ClientEntryAcquisition | null> {
        return this.#dispatcher.readClientEntry(context);
    }

    // {§methods}
    findClientEntries(context: {
        statement: FindStatement;
        workspaceId: number;
        sessionId: number;
    }): ReturnType<Dispatcher["findClientEntries"]> {
        return this.#dispatcher.findClientEntries(context);
    }

    // {§connection-lifecycle} A client operation's loop carries its own cancellation scope, as a model loop's does;
    // the returned function unbinds it when the operation settles.
    bindLoopSignal(loopId: number, signal: AbortSignal): () => void {
        if (this.#loopSignals.has(loopId)) throw new Error(`loop ${loopId} already carries a cancellation signal`);
        this.#loopSignals.set(loopId, signal);
        return () => { this.#loopSignals.delete(loopId); };
    }

    cancelAllProposals(outcome: string): void {
        this.#proposals.cancelAll(outcome);
    }

    awaitProposalPreparations(): Promise<void> {
        return this.#proposals.awaitPreparations();
    }

    suspendProposalsForShutdown(): number[] {
        return this.#proposals.suspendForShutdown();
    }

    suspendQuestionsForShutdown(): Promise<void> {
        return this.#interactions.suspendQuestionsForShutdown();
    }

    hasEphemeralClientInteractions(): boolean {
        return this.#interactions.hasEphemeralPending();
    }

    indefiniteReviewWaitState(): {
        readonly loopIds: ReadonlySet<number>;
        readonly sessionIds: ReadonlySet<number>;
    } {
        return this.#proposals.indefiniteReviewWaitState();
    }

    wakeGatedLoop(loopId: number): Promise<boolean> {
        return this.#lifecycle.wakeGated(loopId);
    }

    cancelRehydratedProposalsForLoops(loopIds: readonly number[]): Promise<void> {
        return this.#proposals.cancelRehydratedForLoops(loopIds);
    }

    async rehydrateGatesAfterRecovery(
        onProposalResolved: (info: { readonly workspaceId: number; readonly sessionId: number; readonly loopId: number }) => void | Promise<void>,
    ): Promise<void> {
        await this.#proposals.rehydratePending(onProposalResolved);
        const exec = this.#schemes.get("exec");
        if (exec instanceof Exec) {
            const rows = await this.#db.client_interaction_list_rehydratable.all<RehydratableQuestionRow>({});
            exec.rehydrateQuestionInteractions({
                db: this.#db,
                rows,
                rehydrateInteraction: (row, signal) => this.#interactions.rehydrate(row, signal),
                streamEventNotify: this.#notify.streamEventNotify,
                wakeSessionNotify: this.#notify.wakeSessionNotify,
            });
        }
    }

    resolveProposal(logEntryId: number, resolution: ProposalResolution, resolver: string = "_plurnk"): Promise<void> {
        return this.#proposals.resolve(logEntryId, resolution, resolver);
    }

    // Snapshot of pending proposals for client-interface discovery.
    pendingProposalIds(): number[] {
        return this.#proposals.pendingIds();
    }

    // Subscribe to proposal-pending observations. Automatic settlement is
    // core-owned and happens before observers run.
    onProposalPending(listener: (event: ProposalPendingEvent) => void): void {
        this.#proposals.onPending(listener);
    }

    async pendingProposals(workspaceId: number): Promise<ProposalProjection[]> {
        return this.#proposals.list(workspaceId);
    }

    onClientInteractionPending(listener: (event: ClientInteractionPendingEvent) => void): void {
        this.#interactions.onPending(listener);
    }

    onGateSettled(listener: (event: LoopGateSettledNotification & { readonly workspaceId: number }) => void): void {
        this.#proposals.onSettled(listener);
        this.#interactions.onSettled(listener);
    }

    async pendingClientInteractions(workspaceId: number): Promise<ClientInteractionProjection[]> {
        return this.#interactions.list(workspaceId);
    }

    async resolveClientInteraction(
        interactionId: number,
        resolution: ClientInteractionResolution,
        respondent: ApplicationOwnerIdentity,
        message?: { readonly body: string; readonly source: string; readonly envelope: Readonly<Record<string, unknown>> },
    ): Promise<void> {
        await this.#interactions.resolve(interactionId, resolution, respondent, message);
    }

    // Used by wake-on-completion (daemon side): "is there any loop in this
    // session still accepting turns?" If yes, skip the wake — the active loop
    // will pick up the channel transition at its next turn boundary. If no,
    // the daemon opens a fresh loop with the wake prompt.
    async hasActiveLoopForSession(sessionId: number): Promise<boolean> {
        const row = await this.#db.engine_count_active_loops_for_session.get<{ n: number }>({ session_id: sessionId });
        return (row?.n ?? 0) > 0;
    }

    // Workspace-scope eager warm for explicit membership changes. The seam call returns
    // while progress live-fans-out at loopId 0; a model turn joins this same coalesced
    // promise and cannot reach its provider until coverage is complete.
    async warmWorkspaceDerivations(workspaceId: number, signal?: AbortSignal): Promise<void> {
        const ctx: PlurnkSchemeContext = {
            db: this.#db, workspaceId, sessionId: 0, loopId: 0, turnId: 0,
            writer: "_plurnk",
            signal,
            streamEventNotify: this.#notify.streamEventNotify,
            wakeSessionNotify: this.#notify.wakeSessionNotify,
            fileChangedNotify: this.#notify.fileChangedNotify,
            weigh: this.#weighContent,
            mimetypes: this.#mimetypes,
            defaultChannelFor: (s) => this.#schemes.defaultChannelFor(s),
            pushNotice: (notice) => this.#notices.notify(workspaceId, null, 0, notice) };
        await this.#queueWorkspaceWarm(ctx); // materialize first; overlapping requests coalesce and rescan
    }

    // Inject a prompt into the admitted non-terminal loop. Writes the
    // next inbox row; the next turn boundary publishes it
    // as one inbound SEND row. Message writes serialize per loop,
    // so concurrent arrivals retain distinct ordered ordinals.
    //
    // The admission owner selects the exact loop before checking its policy.
    // This writer never reselects a recipient across an asynchronous boundary.
    injectIntoLoop(loopId: number, prompt: string, openPaths: readonly string[] = [], source?: string, evidence: MessageEvidence = {}, messageAddress?: string, opener?: MessageOpener): Promise<
        { loopId: number; turnSeq: number; messageId: number } | null
    > {
        if (source !== undefined && source.length === 0) {
            throw new TypeError("Engine.injectIntoLoop: source must be a non-empty string when present");
        }
        return this.#withPromptWriteLock(loopId, () => this.#injectPrompt(loopId, prompt, openPaths, source, evidence, messageAddress, opener));
    }

    #withPromptWriteLock<T>(loopId: number, write: () => Promise<T>): Promise<T> {
        const previous = this.#messageWriteLocks.get(loopId) ?? Promise.resolve();
        const run = previous.then(write, write);
        const tail = run.catch(() => {});
        this.#messageWriteLocks.set(loopId, tail);
        void tail.then(() => {
            if (this.#messageWriteLocks.get(loopId) === tail) this.#messageWriteLocks.delete(loopId);
        });
        return run;
    }

    async #injectPrompt(loopId: number, prompt: string, openPaths: readonly string[], source?: string, evidence: MessageEvidence = {}, messageAddress?: string, opener?: MessageOpener): Promise<
        { loopId: number; turnSeq: number; messageId: number } | null
    > {
        const turnRow = await this.#db.drain_next_turn_seq_for_loop.get<{ next: number }>({ loop_id: loopId });
        const turnSeq = turnRow?.next ?? 1;
        // {§message-arrival}: the inbox keeps arrival order; the next turn boundary publishes.
        const appended = await this.#db.drain_enqueue_message.get<{ id: number; ordinal: number }>({
            loop_id: loopId, source: source ?? null, body: prompt, open_paths: JSON.stringify(openPaths),
            evidence: JSON.stringify(evidence),
            address: messageAddress ?? null,
            opened_turn_id: opener?.turnId ?? null, opened_sequence: opener?.sequence ?? null,
        });
        if (appended === undefined) return null;
        if (evidence.reply === false) {
            await this.#db.drain_settle_message_passive.run({ message_id: appended.id });
        }
        if (evidence.wake !== false) {
            const execHandler = this.#schemes.get("exec");
            if (execHandler !== undefined && "wakeTurnSettlement" in execHandler && typeof execHandler.wakeTurnSettlement === "function") {
                execHandler.wakeTurnSettlement(loopId);
            }
        }
        return { loopId, turnSeq, messageId: appended.id };
    }

    publishPassiveTurn(args: Parameters<TurnRunner["publishPassiveTurn"]>[0]): Promise<{ turnSeq: number } | undefined> {
        return this.#withPromptWriteLock(args.loopId, () => this.#turnRunner.publishPassiveTurn(args));
    }

    pushLoopNotice(workspaceId: number, sessionId: number, loopId: number, notice: Notice): void {
        this.#notices.push(workspaceId, sessionId, loopId, notice);
    }

    flushNotices(): Promise<void> {
        return this.#notices.flush();
    }

    async runLoop(...args: Parameters<LoopDriver["runLoop"]>): ReturnType<LoopDriver["runLoop"]> {
        return this.#loopDriver.runLoop(...args);
    }
}
