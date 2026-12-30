import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import ProposalPolicies from "./ProposalPolicies.ts";
import { OperationFailureError } from "../sql/results.ts";
import { ConfigurationError } from "@plurnk/plurnk-meta";

const originalPolicy = process.env.PLURNK_SERVICE_PROPOSALS;
afterEach(() => {
    if (originalPolicy === undefined) delete process.env.PLURNK_SERVICE_PROPOSALS;
    else process.env.PLURNK_SERVICE_PROPOSALS = originalPolicy;
});

const MODEL_TURN = { maintenance: false, clientOperation: false };
const CLIENT_OPERATION = { maintenance: false, clientOperation: true };

test("{§proposal-disposition}: server disposition, workspace policy, standing permissions, the turn's producer and declared review capability determine settlement", () => {
    for (const [policy, tools, turn, expected] of [
        ["review", ["request_approval"], MODEL_TURN, { decision: "review" }],
        ["review", ["question"], MODEL_TURN, { decision: "reject", outcome: "no_review_channel" }],
        ["review", [], MODEL_TURN, { decision: "reject", outcome: "no_review_channel" }],
        ["review", ["request_approval"], CLIENT_OPERATION, { decision: "accept", outcome: "client_operation" }],
        ["review", [], CLIENT_OPERATION, { decision: "accept", outcome: "client_operation" }],
        ["review", [], { ...MODEL_TURN, standing: "allow_always" as const }, { decision: "accept", outcome: "allow_always" }],
        ["review", ["request_approval"], { ...MODEL_TURN, standing: "reject_always" as const }, { decision: "reject", outcome: "reject_always" }],
        ["review", ["request_approval"], { ...MODEL_TURN, workspacePolicy: "accept" as const }, { decision: "accept" }],
        ["accept", ["request_approval"], { ...MODEL_TURN, workspacePolicy: "reject" as const }, { decision: "reject", outcome: "policy_veto" }],
        ["accept", ["request_approval"], { ...MODEL_TURN, workspacePolicy: "review" as const }, { decision: "review" }],
        ["accept", [], MODEL_TURN, { decision: "accept" }],
        ["accept", ["request_approval"], MODEL_TURN, { decision: "accept" }],
        ["accept", [], CLIENT_OPERATION, { decision: "accept" }],
        ["accept", ["request_approval"], { ...MODEL_TURN, standing: "reject_always" as const }, { decision: "reject", outcome: "reject_always" }],
        ["accept", ["request_approval"], { ...MODEL_TURN, hostBurstTripped: true }, { decision: "review" }],
        ["accept", [], { ...MODEL_TURN, hostBurstTripped: true }, { decision: "reject", outcome: "host_effect_burst_exceeded" }],
        ["review", ["request_approval"], { ...MODEL_TURN, standing: "allow_always" as const, hostBurstTripped: true }, { decision: "review" }],
        ["review", [], { ...MODEL_TURN, standing: "allow_always" as const, hostBurstTripped: true }, { decision: "reject", outcome: "host_effect_burst_exceeded" }],
        ["review", ["request_approval"], { ...MODEL_TURN, standing: "reject_always" as const, hostBurstTripped: true }, { decision: "reject", outcome: "reject_always" }],
        ["review", [], { ...MODEL_TURN, effectPolicyAccept: true }, { decision: "accept" }],
        ["reject", ["request_approval"], MODEL_TURN, { decision: "reject", outcome: "policy_veto" }],
        ["reject", ["request_approval"], CLIENT_OPERATION, { decision: "reject", outcome: "policy_veto" }],
    ] as const) {
        process.env.PLURNK_SERVICE_PROPOSALS = policy;
        assert.deepEqual(ProposalPolicies.disposition(tools, turn), expected, `${policy}, ${turn.clientOperation ? "a client operation" : "a model turn"}, [${tools.join(", ")}]`);
    }
});

test("{§proposal-disposition}: maintenance cannot acquire approval authority, even with an invalid panel", () => {
    for (const policy of ["review", "accept", "reject", "invalid"]) {
        process.env.PLURNK_SERVICE_PROPOSALS = policy;
        for (const clientOperation of [false, true]) {
            assert.deepEqual(ProposalPolicies.disposition(["request_approval"], { maintenance: true, clientOperation }),
                { decision: "reject", outcome: "runtime_bookkeeping" });
        }
    }
});

test("{§configuration-repair-path}: invalid server disposition is diagnosed without substituting authority", () => {
    process.env.PLURNK_SERVICE_PROPOSALS = "sometimes";
    assert.throws(() => ProposalPolicies.read(), ConfigurationError);
    assert.throws(() => ProposalPolicies.disposition(["request_approval"], MODEL_TURN), (error: unknown) => {
        assert.ok(error instanceof OperationFailureError);
        assert.equal(error.result.status, 503);
        assert.equal(error.result.problem.key, "PLURNK_SERVICE_PROPOSALS");
        assert.ok(error.cause instanceof Error);
        return true;
    });
});

test("{§proposal-disposition} {§session-scheme}: child proposal_policy inheritance preserves explicit session/loop policies and clamps to caller authority ceiling", () => {
    process.env.PLURNK_SERVICE_PROPOSALS = "review";
    for (const [input, expected] of [
        [{}, null],
        [{ parentSessionPolicy: "accept" as const }, "accept"],
        [{ parentSessionPolicy: "reject" as const }, "reject"],
        [{ sourceLoopPolicy: "accept" as const }, "accept"],
        [{ parentSessionPolicy: "accept" as const, sourceLoopPolicy: "review" as const }, "review"],
        [{ parentSessionPolicy: "accept" as const, sourceLoopPolicy: "reject" as const }, "reject"],
        [{ workspacePolicy: "reject" as const, parentSessionPolicy: "accept" as const }, "accept"],
        [{ workspacePolicy: "reject" as const, parentSessionPolicy: null, donorSessionPolicy: "accept" as const }, "reject"],
        [{ workspacePolicy: "review" as const, parentSessionPolicy: "review" as const, donorSessionPolicy: "accept" as const }, "review"],
        [{ workspacePolicy: "accept" as const, parentSessionPolicy: "accept" as const, donorSessionPolicy: "review" as const }, "review"],
    ] as const) {
        assert.equal(ProposalPolicies.resolveChildProposalPolicy(input), expected, JSON.stringify(input));
    }
});
