// Shapes shared by the resource mutation classes (edit preparation, selection, transfers, effects).
import { type LineMarker, type MatcherBody, type ParsedPath, type ResourceSelection, type TextLineMarker } from "@plurnk/plurnk-contracts";
import { type ScopeNormalization, type SchemeHandler, type SchemeResult } from "@plurnk/plurnk-schemes";
import type { SchemeManifest, PlurnkSchemeContext } from "./scheme-types.ts";
import { type LineAnchorPrecondition, type ResourceEffect } from "../content/index.ts";
import type { EntryAddressResolution } from "./EntryAddressBinding.ts";

export type DispatchResult = SchemeResult;

// {§op-methods-op-dispatch} — an evidence-gated normalization reported on its operation.
export type EditMergeFact = { readonly rule: string } & Record<string, unknown>;

export type MetadataResourceSelection = ResourceSelection & {
    readonly headers: Readonly<Record<string, string>> | null;
};

export type ResourceAddress = {
    readonly target: ParsedPath;
    readonly headers: Readonly<Record<string, string>> | null;
    readonly scheme: string;
    readonly authority: string;
    readonly pathname: string;
    readonly identityPathname: string;
    readonly projectRoot?: string | null;
    readonly channel: string;
    readonly manifest: SchemeManifest;
};

export type AddressedResourceSelection = ResourceAddress & {
    readonly lineMarker: TextLineMarker | null;
    readonly matcher: MatcherBody | null;
};

export type ResolvedResourceSelection = ResourceAddress & {
    readonly lineMarker: LineMarker | null;
};

export type SelectedSource = ResolvedResourceSelection & {
    readonly fileRevision?: string;
    readonly identity?: string;
    readonly content: string;
    readonly completeContent: string;
    // {§copy} A MOVE removes the same source regions it transferred.
    readonly matchedScopes?: readonly LineMarker[];
    // {§binary-parity} — a binary source carries its selected bytes here (whole resource, or the byte
    // range the marker names); `content` is then "". The destination writes them verbatim.
    readonly bytes?: Uint8Array;
    readonly bytePrecondition?: string;
    readonly mimetype: string;
    readonly lineAnchorPrecondition: LineAnchorPrecondition | null;
    readonly scopeNormalizations?: ReadonlyArray<ScopeNormalization>;
};

export type DeferredMoveSource = {
    readonly fileRevision?: string;
    readonly target: ParsedPath;
    readonly headers: Readonly<Record<string, string>> | null;
    readonly lineMarker: LineMarker | null;
    readonly matchedScopes?: readonly LineMarker[];
    readonly bytePrecondition?: string;
    readonly scheme: string;
    readonly authority: string;
    readonly pathname: string;
    readonly channel: string;
    readonly destination: string;
    readonly lineAnchorPrecondition: LineAnchorPrecondition | null;
};

export type PendingResourceEffect = Pick<ResourceEffect, "target" | "action">;

export type OrchestrationProposalAttrs = {
    readonly proposalScheme?: string;
    readonly proposalTarget?: {
        readonly scheme: string;
        readonly authority: string;
        readonly pathname: string;
    };
    readonly proposalEffects?: readonly PendingResourceEffect[];
    readonly moveSource?: DeferredMoveSource;
    readonly moveDestinationWritten?: string;
    readonly moveDestinationEffects?: readonly ResourceEffect[];
};

export type PrepareDataRepresentation = (args: {
    target: ParsedPath;
    headers: Readonly<Record<string, string>> | null;
    routedScheme: string;
    handler: SchemeHandler;
    manifest: SchemeManifest;
    ctx: PlurnkSchemeContext;
    publishedChannel: string | null;
}) => Promise<EntryAddressResolution>;

export type ProposalIds = {
    workspaceId: number;
    sessionId: number;
    loopId: number;
    turnId: number;
    // {§log-wire-format} — the operation row being settled, for the facts a scheme keeps on it.
    logEntryId?: number;
    writer?: PlurnkSchemeContext["writer"];
};
