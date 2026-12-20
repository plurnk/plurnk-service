import { type EditStatement, type PlurnkStatement } from "@plurnk/plurnk-contracts";
import type SchemeRegistry from "./SchemeRegistry.ts";
import type LiveSubscriptions from "./LiveSubscriptions.ts";
import type ProposalLifecycle from "../loop/ProposalLifecycle.ts";
import type { ProposalSettlement } from "../loop/ProposalLifecycle.ts";
import type { EntryData, ReadEntryResult, WriteEntryResult, DeleteEntryResult } from "./_entry-crud.ts";
import type { WriterTier, PlurnkSchemeContext } from "./scheme-types.ts";
import type EntryAddressBinding from "./EntryAddressBinding.ts";
import type { BoundEntryAddress } from "./EntryAddressBinding.ts";
import type { DispatchResult, ProposalIds } from "./mutation-types.ts";
import MutationEffects from "./MutationEffects.ts";
import { assertEditBatchReceipt } from "../content/index.ts";
import EditMutations from "./EditMutations.ts";
import type ResourceSelector from "./ResourceSelector.ts";
import ResourceTransfers from "./ResourceTransfers.ts";

// Owns EDIT coordinate resolution and COPY/MOVE resource mutation composition.
// Dispatcher retains admission, generic scheme routing, proposal lifecycle, and durable operation recording.
export default class ResourceMutations {
    readonly #edits: EditMutations;
    readonly #selection: ResourceSelector;
    readonly #transfers: ResourceTransfers;

    constructor({
        schemes,
        liveSubscriptions,
        checkWritable,
        editTargetIdentity,
        selection,
        resolveDataEntryAddress,
        readEntry,
        writeEntry,
        deleteChannel,
        applyProposal,
    }: {
        schemes: SchemeRegistry;
        liveSubscriptions: LiveSubscriptions;
        checkWritable: (statement: PlurnkStatement, origin: WriterTier, workspaceId: number) => DispatchResult | null;
        editTargetIdentity: (
            statement: EditStatement,
            workspaceId: number,
            sessionId: number,
        ) => Promise<string | null>;
        selection: ResourceSelector;
        resolveDataEntryAddress: EntryAddressBinding["resolve"];
        readEntry: (scheme: string, address: BoundEntryAddress, ctx: PlurnkSchemeContext) => Promise<ReadEntryResult>;
        writeEntry: (scheme: string, address: BoundEntryAddress, entry: EntryData, ctx: PlurnkSchemeContext) => Promise<WriteEntryResult>;
        deleteChannel: (
            scheme: string,
            address: BoundEntryAddress,
            channel: string,
            ctx: PlurnkSchemeContext,
        ) => Promise<DeleteEntryResult>;
        applyProposal: ProposalLifecycle["sessionApply"];
    }) {
        this.#selection = selection;
        this.#edits = new EditMutations({ schemes, liveSubscriptions, selection, checkWritable, editTargetIdentity, resolveDataEntryAddress });
        this.#transfers = new ResourceTransfers({ schemes, liveSubscriptions, resolveDataEntryAddress, readEntry, writeEntry, deleteChannel, applyProposal, selection: this.#selection });
    }

    edit(...args: Parameters<EditMutations["edit"]>): ReturnType<EditMutations["edit"]> {
        return this.#edits.edit(...args);
    }

    editBatch(...args: Parameters<EditMutations["editBatch"]>): ReturnType<EditMutations["editBatch"]> {
        return this.#edits.editBatch(...args);
    }

    siblingResult(...args: Parameters<EditMutations["siblingResult"]>): ReturnType<EditMutations["siblingResult"]> {
        return this.#edits.siblingResult(...args);
    }

    didBatchSettle(...args: Parameters<EditMutations["didBatchSettle"]>): ReturnType<EditMutations["didBatchSettle"]> {
        return this.#edits.didBatchSettle(...args);
    }

    withMergeFacts(...args: Parameters<EditMutations["withMergeFacts"]>): ReturnType<EditMutations["withMergeFacts"]> {
        return this.#edits.withMergeFacts(...args);
    }

    settleEdit(...args: Parameters<EditMutations["settleEdit"]>): ReturnType<EditMutations["settleEdit"]> {
        return this.#edits.settleEdit(...args);
    }

    async handleCopy(...args: Parameters<ResourceTransfers["handleCopy"]>): ReturnType<ResourceTransfers["handleCopy"]> {
        return this.#transfers.handleCopy(...args);
    }

    async handleMove(...args: Parameters<ResourceTransfers["handleMove"]>): ReturnType<ResourceTransfers["handleMove"]> {
        return this.#transfers.handleMove(...args);
    }

    async settleProposal({
        statement,
        result,
        settlement,
        ctx,
        ids,
    }: {
        statement: PlurnkStatement;
        result: DispatchResult;
        settlement: ProposalSettlement;
        ctx: PlurnkSchemeContext;
        ids: ProposalIds;
    }): Promise<ProposalSettlement> {
        const withEffects = MutationEffects.settleProposalEffects(result, settlement);
        const settledMove = await this.#transfers.settleMoveProposal({
            statement,
            result,
            settlement: withEffects,
            ctx,
            ids,
        });
        // {§op-methods-op-dispatch} — the applied result is what the row records; the statement's
        // merge facts ride it here, whichever route settled the proposal.
        const editStatement = statement.op === "edit" ? statement : null;
        if (editStatement !== null && settledMove.applied?.editReceipt !== undefined && settledMove.applied.editReceipt !== null) {
            this.#edits.recordBatchReceipt(editStatement, assertEditBatchReceipt(settledMove.applied.editReceipt));
        }
        const facts = editStatement === null ? [] : (this.#edits.mergeFacts(editStatement));
        const effective: ProposalSettlement = editStatement === null || facts.length === 0
            ? settledMove
            : {
                ...settledMove,
                ...(settledMove.applied === undefined ? {} : { applied: this.withMergeFacts(editStatement, settledMove.applied) }),
                // The accepted row is composed from resolution.result ({§proposal-projection}).
                resolution: { ...settledMove.resolution, result: { ...settledMove.resolution.result, merged: facts } },
            };
        return effective;
    }
}
