// {§contract-representations} {§execution-output-identity}
// Canonical workspace-name validation shared across daemon and clients.

export type WorkspaceNameFailureReason =
    | "empty"
    | "digits-only"
    | "ill-formed-unicode"
    | "dot-segment";

export type WorkspaceNameValidation =
    | { readonly ok: true; readonly value: string }
    | {
          readonly ok: false;
          readonly reason: WorkspaceNameFailureReason;
          readonly detail: string;
          readonly recovery: string;
          readonly segment?: "." | "..";
      };

export class WorkspaceNameError extends Error {
    readonly reason: WorkspaceNameFailureReason;
    readonly recovery: string;
    readonly segment?: "." | "..";

    constructor(issue: Extract<WorkspaceNameValidation, { readonly ok: false }>) {
        super(issue.detail);
        this.name = "WorkspaceNameError";
        this.reason = issue.reason;
        this.recovery = issue.recovery;
        if (issue.segment !== undefined) {
            this.segment = issue.segment;
        }
    }
}

export const validateWorkspaceName = (value: unknown, field = "name"): WorkspaceNameValidation => {
    if (typeof value !== "string" || value.length === 0) {
        return {
            ok: false,
            reason: "empty",
            detail: `${field} is not a non-empty string.`,
            recovery: `Provide a non-empty ${field}.`,
        };
    }
    if (/^[0-9]+$/u.test(value)) {
        return {
            ok: false,
            reason: "digits-only",
            detail: `${field} consists only of ASCII decimal digits, reserved for workspace IDs.`,
            recovery: `Provide a ${field} containing a non-digit character.`,
        };
    }
    if (!value.isWellFormed()) {
        return {
            ok: false,
            reason: "ill-formed-unicode",
            detail: `${field} is not well-formed Unicode: it holds an unpaired surrogate.`,
            recovery: `Provide a ${field} of well-formed Unicode.`,
        };
    }
    const segment = value.split("/").find((part): part is "." | ".." => part === "." || part === "..");
    if (segment !== undefined) {
        return {
            ok: false,
            reason: "dot-segment",
            detail: `${field} '${value}' has the path segment '${segment}'.`,
            recovery: `Provide a ${field} with no '.' or '..' between its slashes; a dot within a segment is ordinary.`,
            segment,
        };
    }
    return { ok: true, value };
};

export const isValidWorkspaceName = (value: unknown): value is string =>
    validateWorkspaceName(value).ok;

export const assertWorkspaceName = (value: unknown, field = "name"): string => {
    const res = validateWorkspaceName(value, field);
    if (!res.ok) throw new WorkspaceNameError(res);
    return res.value;
};
