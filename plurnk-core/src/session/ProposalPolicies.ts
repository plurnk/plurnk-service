import { PROPOSAL_POLICIES, type ProposalDisposition, type ProposalPolicy } from "@plurnk/plurnk-contracts";
import { ConfigurationError, Knob } from "@plurnk/plurnk-meta";
import Results, { OperationFailureError } from "../sql/results.ts";
import type { StandingPermission } from "../config/workspace-settings.ts";

const POLICY_RANK: Readonly<Record<ProposalPolicy, number>> = {
    reject: 0,
    review: 1,
    accept: 2,
};

// {§session-ownership} The server's approval disposition; review routes to the session's owner.
export default class ProposalPolicies {
    static read(): ProposalPolicy {
        return Knob.choice("PLURNK_SERVICE_PROPOSALS", PROPOSAL_POLICIES);
    }

    static clamp(policy: ProposalPolicy, ceiling: ProposalPolicy): ProposalPolicy {
        return POLICY_RANK[policy] <= POLICY_RANK[ceiling] ? policy : ceiling;
    }

    static resolveChildProposalPolicy(args: {
        readonly workspacePolicy?: ProposalPolicy | null;
        readonly parentSessionPolicy?: ProposalPolicy | null;
        readonly sourceLoopPolicy?: ProposalPolicy | null;
        readonly donorSessionPolicy?: ProposalPolicy | null;
    }): ProposalPolicy | null {
        const workspacePolicy = args.workspacePolicy ?? null;
        const parentSessionPolicy = args.parentSessionPolicy ?? null;
        const sourceLoopPolicy = args.sourceLoopPolicy ?? null;
        const donorSessionPolicy = args.donorSessionPolicy;
        const callerEffective = ProposalPolicies.effective(
            workspacePolicy,
            parentSessionPolicy,
            sourceLoopPolicy,
        );
        const callerOverride = sourceLoopPolicy ?? parentSessionPolicy;
        if (donorSessionPolicy !== undefined && donorSessionPolicy !== null) {
            return ProposalPolicies.clamp(donorSessionPolicy, callerEffective);
        }
        if (callerOverride !== null) {
            return ProposalPolicies.clamp(callerOverride, callerEffective);
        }
        return null;
    }

    static effective(
        workspacePolicy: ProposalPolicy | null,
        sessionPolicy: ProposalPolicy | null = null,
        loopPolicy: ProposalPolicy | null = null,
    ): ProposalPolicy {
        if (loopPolicy !== null) return loopPolicy;
        if (sessionPolicy !== null) return sessionPolicy;
        if (workspacePolicy !== null) return workspacePolicy;
        try {
            return ProposalPolicies.read();
        } catch (cause) {
            if (cause instanceof ConfigurationError) return "review";
            throw cause;
        }
    }

    static disposition(
        tools: readonly string[],
        turn: {
            readonly maintenance: boolean;
            readonly clientOperation: boolean;
            readonly workspacePolicy?: ProposalPolicy | null;
            readonly sessionPolicy?: ProposalPolicy | null;
            readonly loopPolicy?: ProposalPolicy | null;
            readonly standing?: StandingPermission;
            readonly hostBurstTripped?: boolean;
            readonly effectPolicyAccept?: boolean;
        },
    ): ProposalDisposition {
        // {§proposal-disposition} Unexpected maintenance effects never acquire authority.
        if (turn.maintenance) return { decision: "reject", outcome: "runtime_bookkeeping" };
        try {
            const policy =
                turn.loopPolicy ??
                turn.sessionPolicy ??
                turn.workspacePolicy ??
                ProposalPolicies.read();
            if (policy === "reject") return { decision: "reject", outcome: "policy_veto" };
            if (!turn.clientOperation && turn.standing === "reject_always") {
                return { decision: "reject", outcome: "reject_always" };
            }
            if (!turn.clientOperation && turn.hostBurstTripped === true) {
                return tools.includes("request_approval")
                    ? { decision: "review" }
                    : { decision: "reject", outcome: "host_effect_burst_exceeded" };
            }
            if (policy === "accept" || (!turn.clientOperation && turn.effectPolicyAccept === true)) {
                return { decision: "accept" };
            }
            // {§proposal-disposition} A person's client operation is that person's decision already.
            if (turn.clientOperation) return { decision: "accept", outcome: "client_operation" };
            if (turn.standing === "allow_always") return { decision: "accept", outcome: "allow_always" };
            return tools.includes("request_approval")
                ? { decision: "review" }
                : { decision: "reject", outcome: "no_review_channel" };
        } catch (cause) {
            if (!(cause instanceof ConfigurationError)) throw cause;
            throw new OperationFailureError(Results.configurationFailure(cause), { cause });
        }
    }
}
