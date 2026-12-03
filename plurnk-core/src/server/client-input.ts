// Client-input validation at the seam. Malformed external input becomes one
// exact public operation failure for every module riding the daemon surface.
// Internal invariant violations still throw ordinary implementation errors.
import { isAbsolute, resolve } from "node:path";
import { parsePath } from "@plurnk/plurnk-parser";
import Results, { OperationFailureError } from "../core/results.ts";
import {
    PROPOSAL_POLICIES,
    type ProposalPolicy,
    type ProposalResolution,
    Validator,
    PathSyntax,
    PlurnkParseError,
    parseExteriorActor,
    type ClientInteractionResolution,
    type ExteriorActorProfile,
    type MessageResource,
    isRecord,
    isSafeInteger,
    validateWorkspaceName,
} from "@plurnk/plurnk-contracts";
import SessionName, { SessionNameError } from "../core/SessionName.ts";


export default class ClientInput {
    static #invalid(
        context: string,
        code: string,
        detail: string,
        extensions: Readonly<Record<string, unknown>> = {},
        cause?: unknown,
    ): never {
        throw new OperationFailureError(Results.failure(
            "daemon:input",
            code,
            400,
            detail,
            {},
            {
                context,
                stage: "input-validation",
                retryable: false,
                ...extensions,
            },
        ), { cause });
    }

    // A workspace pin must be an absolute path (or null = headless) - a relative root would
    // silently resolve against the daemon's cwd, never the client's.
    // {§share} — the client resolves the folder; the daemon writes it on its own host.
    static assertShareFolder(context: string, folder: unknown): string {
        if (typeof folder !== "string" || !isAbsolute(folder)) {
            ClientInput.#invalid(
                context,
                "share-folder-not-absolute",
                `${context} requires an absolute folder.`,
                { field: "folder", value: folder, recovery: "Resolve the folder against the client's working directory first." },
            );
        }
        return folder;
    }

    static assertProjectRoot(context: string, projectRoot: unknown): string | null {
        const root = projectRoot ?? null;
        if (root === null) return null;
        if (typeof root !== "string" || root.length === 0) {
            ClientInput.#invalid(
                context,
                "project-root-invalid",
                "projectRoot is neither a non-empty string nor null.",
                { field: "projectRoot", recovery: "Provide an absolute project path or null." },
            );
        }
        // A lone surrogate has no UTF-8 spelling: the filesystem would be asked for a different folder.
        if (!root.isWellFormed()) {
            ClientInput.#invalid(
                context,
                "project-root-invalid",
                "projectRoot is not well-formed Unicode: it holds an unpaired surrogate.",
                { field: "projectRoot", recovery: "Provide an absolute project path of well-formed Unicode." },
            );
        }
        if (!isAbsolute(root)) {
            ClientInput.#invalid(
                context,
                "project-root-not-absolute",
                `projectRoot '${root}' is not an absolute path.`,
                { field: "projectRoot", value: root, recovery: "Provide an absolute project path." },
            );
        }
        return resolve(root);
    }

    static assertOptionalName(context: string, field: string, value: unknown): string | undefined {
        if (value === undefined) return undefined;
        if (typeof value !== "string" || value.length === 0) {
            ClientInput.#invalid(
                context,
                "name-invalid",
                `${field} is not a non-empty string.`,
                { field, recovery: `Provide a non-empty ${field}.` },
            );
        }
        return value;
    }

    static assertName(context: string, field: string, value: unknown): string {
        const checked = ClientInput.assertOptionalName(context, field, value);
        if (checked === undefined) {
            ClientInput.#invalid(
                context,
                "name-invalid",
                `${field} is required.`,
                { field, recovery: `Provide a non-empty ${field}.` },
            );
        }
        return checked;
    }

    static assertReferenceKey(context: string, field: string, value: unknown): string {
        if (typeof value !== "string") {
            ClientInput.#invalid(
                context,
                "reference-invalid",
                `${field} is not a string.`,
                { field, recovery: `Provide a string ${field}.` },
            );
        }
        return value;
    }

    // {§execution-output-identity} — new names are checked at creation and rename; existing names are not rewritten.
    static assertOptionalWorkspaceName(context: string, field: string, value: unknown): string | undefined {
        const name = ClientInput.assertOptionalName(context, field, value);
        if (name === undefined) return undefined;
        const checked = validateWorkspaceName(name, field);
        if (!checked.ok) {
            ClientInput.#invalid(context, "name-invalid", checked.detail, {
                field,
                ...(checked.reason === "dot-segment"
                    ? { value: name, segment: checked.segment }
                    : {}),
                recovery: checked.recovery,
            });
        }
        return checked.value;
    }

    static assertOptionalSessionName(context: string, field: string, value: unknown): string | undefined {
        const sessionName = ClientInput.assertOptionalName(context, field, value);
        if (sessionName === undefined) return undefined;
        try {
            return SessionName.assert(sessionName);
        } catch (error) {
            if (!(error instanceof SessionNameError)) throw error;
            throw new OperationFailureError(Results.failure(
                "daemon:session",
                error.code,
                400,
                error.message,
                {},
                {
                    context,
                    field,
                    name: error.sessionName,
                    recovery: error.recovery,
                    retryable: false,
                },
            ));
        }
    }

    static assertOptionalSelector(context: string, field: "selector" | "childSelector" | "model", value: unknown): string | undefined {
        if (value === undefined) return undefined;
        if (typeof value !== "string" || value.length === 0) {
            const codeField = field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
            ClientInput.#invalid(
                context,
                `${codeField}-invalid`,
                `${field} is not a non-empty string.`,
                { field, recovery: "Provide a declared alias or provider/model route." },
            );
        }
        return value;
    }

    static assertSelector(context: string, field: "selector" | "childSelector" | "model", value: unknown): string {
        const selector = ClientInput.assertOptionalSelector(context, field, value);
        if (selector === undefined) {
            const codeField = field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
            ClientInput.#invalid(
                context,
                `${codeField}-invalid`,
                `${field} is required.`,
                { field, recovery: "Provide a declared alias or provider/model route." },
            );
        }
        return selector;
    }

    static assertOptionalChildSelector(context: string, value: unknown): string | null | undefined {
        if (value === null) return null;
        return ClientInput.assertOptionalSelector(context, "childSelector", value);
    }

    static assertChildSelector(context: string, value: unknown): string | null {
        if (value === null) return null;
        return ClientInput.assertSelector(context, "childSelector", value);
    }

    static assertOptionalProposalPolicy(context: string, value: unknown): ProposalPolicy | null | undefined {
        if (value === undefined) return undefined;
        if (value === null) return null;
        if (value === "review" || value === "accept" || value === "reject") return value;
        ClientInput.#invalid(
            context,
            "proposal-policy-invalid",
            `proposalPolicy must be null or one of ${PROPOSAL_POLICIES.join(", ")}.`,
            { field: "proposalPolicy", allowedPolicies: [...PROPOSAL_POLICIES] },
        );
    }

    // {§text-region} The empty name selects an unnamed default channel, a log row's.
    static assertOptionalChannel(context: string, channel: unknown): string | undefined {
        if (channel === undefined) return undefined;
        if (typeof channel !== "string") {
            ClientInput.#invalid(
                context,
                "channel-invalid",
                "channel is not a string.",
                { field: "channel", recovery: "Provide a channel name." },
            );
        }
        return channel;
    }

    static assertId(context: string, field: string, value: unknown): number {
        if (!isSafeInteger(value) || value < 1) {
            ClientInput.#invalid(
                context,
                "identifier-invalid",
                `${field} is not a positive safe integer.`,
                { field, value, recovery: `Provide a valid ${field}.` },
            );
        }
        return value;
    }

    static assertFlag(context: string, field: string, value: unknown): boolean {
        if (typeof value !== "boolean") {
            ClientInput.#invalid(
                context,
                "flag-invalid",
                `${field} is not boolean.`,
                { field, value, recovery: `Use true or false for ${field}.` },
            );
        }
        return value;
    }

    static assertPrompt(context: string, prompt: unknown, allowEmpty = false): string {
        if (typeof prompt !== "string" || (!allowEmpty && prompt.length === 0)) {
            ClientInput.#invalid(
                context,
                "prompt-invalid",
                "prompt is not a non-empty string.",
                { field: "prompt", recovery: "Provide a non-empty prompt." },
            );
        }
        return prompt;
    }

    static assertMessageResources(context: string, resources: unknown): readonly MessageResource[] {
        if (resources === undefined) return [];
        if (!Array.isArray(resources) || resources.some((resource) =>
            resource === null || typeof resource !== "object"
            || typeof resource.name !== "string"
            || typeof resource.mediaType !== "string" || resource.mediaType.length === 0
            || !(resource.bytes instanceof Uint8Array))) {
            ClientInput.#invalid(context, "message-resources-invalid", "Message attachments require a name, mediaType, and Uint8Array bytes.", { field: "attachments" });
        }
        return resources;
    }

    // {§connection-lifecycle} The canonical address of the person a client operation acts for.
    static assertActor(context: string, actor: unknown): string {
        if (typeof actor !== "string" || actor.length === 0) {
            ClientInput.#invalid(
                context,
                "actor-invalid",
                "actor is not a non-empty string.",
                { field: "actor", recovery: "Name the acting person's canonical address." },
            );
        }
        return actor;
    }

    static assertOptionalSource(context: string, source: unknown): string | undefined {
        if (source === undefined) return undefined;
        if (typeof source !== "string" || source.length === 0) {
            ClientInput.#invalid(
                context,
                "source-invalid",
                "source is not a non-empty string.",
                { field: "source", recovery: "Provide a canonical actor address or omit source." },
            );
        }
        return source;
    }

    static assertOptionalActorProfile(context: string, value: unknown): ExteriorActorProfile | undefined {
        if (value === undefined) return undefined;
        const parsed = parseExteriorActor(value);
        if (parsed === null) {
            ClientInput.#invalid(
                context,
                "actor-invalid",
                "actor is not a valid exterior actor profile.",
                { field: "actor", recovery: "Provide a valid exterior actor { id, handle?, name? } or omit actor." },
            );
        }
        return {
            id: parsed.id,
            handle: parsed.handle,
            ...(parsed.name === undefined ? {} : { name: parsed.name }),
        };
    }

    static assertMaxTurns(context: string, maxTurns: unknown): number | undefined {
        if (maxTurns === undefined) return undefined;
        if (!isSafeInteger(maxTurns) || maxTurns < -1) {
            ClientInput.#invalid(
                context,
                "max-turns-invalid",
                "maxTurns is neither -1 nor a non-negative safe integer.",
                {
                    field: "maxTurns",
                    value: maxTurns,
                    recovery: "Use -1 for no per-call ceiling or a non-negative integer ceiling.",
                },
            );
        }
        return maxTurns;
    }

    static assertOpenPaths(context: string, openPaths: unknown): string[] | undefined {
        if (openPaths === undefined) return undefined;
        if (!Array.isArray(openPaths)) {
            ClientInput.#invalid(
                context,
                "open-paths-invalid",
                "openPaths is not an array.",
                { field: "openPaths", recovery: "Provide an array of non-empty paths." },
            );
        }
        return openPaths.map((openPath: unknown, i): string => {
            if (typeof openPath !== "string" || openPath.length === 0) {
                ClientInput.#invalid(
                    context,
                    "open-path-invalid",
                    `openPaths[${i}] is not a non-empty string.`,
                    { field: `openPaths[${i}]`, recovery: "Provide a non-empty path." },
                );
            }
            try {
                parsePath(PathSyntax.escapeTarget(openPath));
            } catch (cause) {
                if (!(cause instanceof PlurnkParseError)) throw cause;
                ClientInput.#invalid(context, "open-path-invalid", `openPaths[${i}] is not a valid resource address.`,
                    { field: `openPaths[${i}]` }, cause);
            }
            return openPath;
        });
    }

    static assertLimit(context: string, limit: unknown): number | undefined {
        if (limit === undefined) return undefined;
        if (!isSafeInteger(limit) || limit < 1) {
            ClientInput.#invalid(
                context,
                "limit-invalid",
                "limit is not a positive safe integer.",
                { field: "limit", value: limit, recovery: "Use a positive integer limit." },
            );
        }
        return limit;
    }

    static assertProposalResolution(context: string, resolution: unknown): ProposalResolution {
        if (!isRecord(resolution)) {
            ClientInput.#invalid(
                context,
                "proposal-resolution-invalid",
                "resolution is not an object.",
                { field: "resolution", recovery: "Provide a proposal decision." },
            );
        }
        const value = resolution;
        const supported = new Set(["decision", "scope", "body", "outcome"]);
        for (const key of Object.keys(value)) {
            if (!supported.has(key)) {
                ClientInput.#invalid(
                    context,
                    "proposal-resolution-field-not-supported",
                    `resolution.${key} is not supported.`,
                    {
                        field: `resolution.${key}`,
                        supportedFields: [...supported],
                        recovery: "Remove the unsupported proposal resolution field.",
                    },
                );
            }
        }
        if (value.decision !== "accept" && value.decision !== "reject" && value.decision !== "cancel") {
            ClientInput.#invalid(
                context,
                "proposal-decision-invalid",
                "resolution.decision is not accept, reject, or cancel.",
                {
                    field: "resolution.decision",
                    allowedDecisions: ["accept", "reject", "cancel"],
                    recovery: "Use an allowed proposal decision.",
                },
            );
        }
        if (value.scope !== undefined && value.scope !== "once" && value.scope !== "always") {
            ClientInput.#invalid(
                context,
                "proposal-scope-invalid",
                "resolution.scope is not once or always.",
                {
                    field: "resolution.scope",
                    allowedScopes: ["once", "always"],
                    recovery: "Use once or always, or omit resolution.scope.",
                },
            );
        }
        if (value.body !== undefined && typeof value.body !== "string") {
            ClientInput.#invalid(
                context,
                "proposal-body-invalid",
                "resolution.body is not a string.",
                { field: "resolution.body", recovery: "Provide a string body or omit it." },
            );
        }
        if (value.outcome !== undefined && (typeof value.outcome !== "string" || value.outcome.length === 0)) {
            ClientInput.#invalid(
                context,
                "proposal-outcome-invalid",
                "resolution.outcome is not a non-empty string.",
                { field: "resolution.outcome", recovery: "Provide a non-empty outcome or omit it." },
            );
        }
        return {
            decision: value.decision,
            ...(value.scope === undefined ? {} : { scope: value.scope }),
            ...(value.body === undefined ? {} : { body: value.body }),
            ...(value.outcome === undefined ? {} : { outcome: value.outcome }),
        };
    }

    static assertClientInteractionResolution(
        context: string,
        resolution: unknown,
    ): ClientInteractionResolution {
        try {
            return Validator.assertClientInteractionResolution(resolution);
        } catch {
            ClientInput.#invalid(
                context,
                "interaction-resolution-invalid",
                "resolution is not a valid client interaction resolution.",
                {
                    field: "resolution",
                    recovery: "Resolve with action 'accept' (and optional content), 'decline', or 'cancel'.",
                },
            );
        }
    }

    static assertDeliveryFlags(
        context: string,
        reply: unknown,
        wake: unknown,
    ): { readonly reply: boolean; readonly wake: boolean } {
        if (reply !== undefined && typeof reply !== "boolean") {
            ClientInput.#invalid(
                context,
                "flag-invalid",
                "reply is not a boolean.",
                { field: "reply", recovery: "Provide a boolean reply or omit reply." },
            );
        }
        if (wake !== undefined && typeof wake !== "boolean") {
            ClientInput.#invalid(
                context,
                "flag-invalid",
                "wake is not a boolean.",
                { field: "wake", recovery: "Provide a boolean wake or omit wake." },
            );
        }
        const effectiveReply = reply ?? true;
        const effectiveWake = wake ?? effectiveReply;
        if (effectiveReply && !effectiveWake) {
            ClientInput.#invalid(
                context,
                "wake-required-for-reply",
                `${context} with wake: false requires reply: false.`,
                { field: "wake", recovery: "Pass reply: false when wake is false, or omit wake." },
            );
        }
        return { reply: effectiveReply, wake: effectiveWake };
    }

    // {§emission-admission} — workspace-stable frontend id (e.g. "@plurnk/plurnk/6.0.0"), stored with the
    // workspace and never forwarded to a provider. Self-identified.
    static assertOptionalClient(context: string, value: unknown): string | undefined {
        if (value === undefined || value === null) return undefined;
        if (typeof value !== "string" || value.length === 0) {
            ClientInput.#invalid(
                context,
                "client-invalid",
                "client is not a non-empty string.",
                { field: "client", recovery: "Provide a non-empty client identifier or omit client." },
            );
        }
        return value;
    }

}
