// {§provider-request-accounting} {§contract-representations} {§client-interactive-commands}
// Runtime-neutral JSON Schema field and choice extraction, single-gate selection, and `/answer`
// schema-keyed payload coercion for client permission and elicitation gates.

import { Problems, isRecord, type ProblemDetails } from "@plurnk/plurnk-contracts";

export interface SchemaChoiceOption {
    readonly value: string | number | boolean;
    readonly label: string;
}

export type ElicitationFieldKind =
    | "string"
    | "number"
    | "integer"
    | "boolean"
    | "single-select"
    | "multi-select";

export interface ParsedElicitationField {
    readonly name: string;
    readonly title: string;
    readonly description?: string;
    readonly required: boolean;
    readonly kind: ElicitationFieldKind;
    readonly choices?: readonly SchemaChoiceOption[];
    readonly defaultValue?: unknown;
    readonly minLength?: number;
    readonly maxLength?: number;
    readonly minimum?: number;
    readonly maximum?: number;
}

export interface ParsedElicitationSchema {
    readonly fields: readonly ParsedElicitationField[];
}

export const resolveLocalSchemaRef = (
    rawProp: Readonly<Record<string, unknown>>,
    defs: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> => {
    const ref = typeof rawProp.$ref === "string" ? rawProp.$ref : "";
    if (defs === null || !ref.startsWith("#/$defs/")) return { ...rawProp };
    const key = ref.slice("#/$defs/".length);
    const target = defs[key];
    return isRecord(target) ? { ...target, ...rawProp } : { ...rawProp };
};

export const extractTitledConstChoices = (list: unknown): SchemaChoiceOption[] | null => {
    if (!Array.isArray(list) || list.length === 0) return null;
    const out: SchemaChoiceOption[] = [];
    for (const item of list) {
        if (!isRecord(item)) return null;
        const c = item.const;
        if (typeof c !== "string" && typeof c !== "number" && typeof c !== "boolean") return null;
        const title = typeof item.title === "string" && item.title.length > 0 ? item.title : String(c);
        const label =
            typeof item.description === "string" && item.description.length > 0
                ? `${title} — ${item.description}`
                : title;
        out.push({ value: c, label });
    }
    return out;
};

const isScalarChoice = (v: unknown): v is string | number | boolean =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean";

export const extractSingleChoices = (
    field: Readonly<Record<string, unknown>>,
): SchemaChoiceOption[] | null => {
    if (field.enum !== undefined) {
        if (
            !Array.isArray(field.enum)
            || field.enum.length === 0
            || !field.enum.every(isScalarChoice)
        ) {
            return null;
        }
        const names = Array.isArray(field.enumNames) ? field.enumNames : [];
        return field.enum.map((value, index) => ({
            value,
            label: typeof names[index] === "string" && names[index].length > 0 ? names[index] : String(value),
        }));
    }
    if (field.oneOf !== undefined || field.anyOf !== undefined) {
        return extractTitledConstChoices(field.oneOf ?? field.anyOf);
    }
    return [];
};

export const extractMultiChoices = (
    field: Readonly<Record<string, unknown>>,
): SchemaChoiceOption[] | null => {
    if (field.type !== "array" || !isRecord(field.items)) return null;
    const items = field.items;
    if (items.enum !== undefined) {
        if (
            !Array.isArray(items.enum)
            || items.enum.length === 0
            || !items.enum.every(isScalarChoice)
        ) {
            return null;
        }
        const names = Array.isArray(items.enumNames) ? items.enumNames : [];
        return items.enum.map((value, index) => ({
            value,
            label: typeof names[index] === "string" && names[index].length > 0 ? names[index] : String(value),
        }));
    }
    return extractTitledConstChoices(items.anyOf ?? items.oneOf);
};

export const extractPrimaryType = (
    prop: Readonly<Record<string, unknown>>,
    defs: Readonly<Record<string, unknown>> | null = null,
): string | undefined => {
    const rawType = prop.type;
    if (typeof rawType === "string") return rawType;
    if (Array.isArray(rawType)) {
        return rawType.find((t): t is string => typeof t === "string" && t !== "null");
    }
    const union = Array.isArray(prop.oneOf) ? prop.oneOf : Array.isArray(prop.anyOf) ? prop.anyOf : null;
    if (union !== null) {
        for (const preferred of ["string", "integer", "number", "boolean", "array"]) {
            for (const rawBranch of union) {
                if (!isRecord(rawBranch)) continue;
                const branch = resolveLocalSchemaRef(rawBranch, defs);
                if (
                    branch.type === preferred
                    || (Array.isArray(branch.type) && branch.type.includes(preferred))
                ) {
                    return preferred;
                }
            }
        }
    }
    return undefined;
};

export const parseElicitationSchema = (schema: unknown): ParsedElicitationSchema | null => {
    if (!isRecord(schema)) return null;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const defs = isRecord(schema.$defs) ? schema.$defs : isRecord(schema.definitions) ? schema.definitions : null;
    const requiredSet = new Set(
        Array.isArray(schema.required)
            ? schema.required.filter((item): item is string => typeof item === "string")
            : [],
    );

    const fields: ParsedElicitationField[] = [];
    for (const [name, rawProp] of Object.entries(properties)) {
        if (!isRecord(rawProp)) return null;
        const prop = resolveLocalSchemaRef(rawProp, defs);
        const primaryType = extractPrimaryType(prop, defs);
        const title = typeof prop.title === "string" && prop.title.length > 0 ? prop.title : name;
        const description =
            typeof prop.description === "string" && prop.description.length > 0 ? prop.description : undefined;
        const required = requiredSet.has(name);

        if (primaryType === "array" || prop.type === "array") {
            const multi = extractMultiChoices(prop);
            if (multi === null) return null;
            fields.push({
                name,
                title,
                ...(description === undefined ? {} : { description }),
                required,
                kind: "multi-select",
                choices: multi,
                ...(prop.default === undefined ? {} : { defaultValue: prop.default }),
            });
            continue;
        }

        const single = extractSingleChoices(prop);
        if (single === null) return null;
        if (single.length > 0) {
            fields.push({
                name,
                title,
                ...(description === undefined ? {} : { description }),
                required,
                kind: "single-select",
                choices: single,
                ...(prop.default === undefined ? {} : { defaultValue: prop.default }),
            });
            continue;
        }

        if (
            primaryType !== "string"
            && primaryType !== "number"
            && primaryType !== "integer"
            && primaryType !== "boolean"
        ) {
            return null;
        }

        fields.push({
            name,
            title,
            ...(description === undefined ? {} : { description }),
            required,
            kind: primaryType,
            ...(prop.default === undefined ? {} : { defaultValue: prop.default }),
            ...(typeof prop.minLength === "number" ? { minLength: prop.minLength } : {}),
            ...(typeof prop.maxLength === "number" ? { maxLength: prop.maxLength } : {}),
            ...(typeof prop.minimum === "number" ? { minimum: prop.minimum } : {}),
            ...(typeof prop.maximum === "number" ? { maximum: prop.maximum } : {}),
        });
    }

    return { fields };
};

export interface PendingGateCandidate {
    readonly id: string;
    readonly kind?: "permission" | "elicitation";
    readonly method?: string;
}

export interface SelectPendingGateOptions {
    readonly expectedKind?: "permission" | "elicitation";
}

class GateSelectionError extends Error {
    readonly problem: ProblemDetails;

    constructor(code: "usage" | "gate-not-found", status: 400 | 404, title: string, detail: string) {
        super(detail);
        this.name = "GateSelectionError";
        this.problem = Problems.create("client", code, status, detail, { retryable: false }, { title });
    }
}

const resolveGateKind = (gate: PendingGateCandidate): "permission" | "elicitation" | undefined => {
    if (gate.kind === "permission" || gate.kind === "elicitation") return gate.kind;
    if (gate.method === "session/request_permission") return "permission";
    if (gate.method === "elicitation/create") return "elicitation";
    return undefined;
};

/**
 * {§client-interactive-commands} Resolves a pending permission or elicitation gate from an explicit `@<id>`
 * token or automatically selects the sole pending gate when `@<id>` is omitted.
 */
export const selectPendingGate = <T extends PendingGateCandidate>(
    gates: readonly T[],
    rawTarget: string | undefined,
    commandName: string,
    options?: SelectPendingGateOptions,
): T => {
    const expectedKind = options?.expectedKind;
    if (rawTarget !== undefined && rawTarget.startsWith("@")) {
        if (rawTarget.length < 2) {
            throw new GateSelectionError(
                "usage",
                400,
                "Missing gate identifier",
                `Specify @<id> for /${commandName}; inspect pending gates with /review.`,
            );
        }
        const id = rawTarget.slice(1);
        const exact = gates.find((g) => g.id === id);
        if (exact === undefined) {
            throw new GateSelectionError(
                "gate-not-found",
                404,
                "Gate not found",
                `No pending gate with id @${id}.`,
            );
        }
        const kind = resolveGateKind(exact);
        if (expectedKind !== undefined && kind !== undefined && kind !== expectedKind) {
            const label = expectedKind === "elicitation" ? "an elicitation" : "a permission";
            throw new GateSelectionError(
                "usage",
                400,
                "Incompatible gate kind",
                `Gate @${id} is not ${label} gate.`,
            );
        }
        return exact;
    }

    if (gates.length === 0) {
        throw new GateSelectionError("gate-not-found", 404, "No pending gates", "No pending gates.");
    }

    const matching =
        expectedKind === undefined
            ? gates
            : gates.filter((g) => {
                  const kind = resolveGateKind(g);
                  return kind === undefined || kind === expectedKind;
              });

    if (matching.length === 0) {
        const label = expectedKind === "elicitation" ? "elicitation" : "permission";
        throw new GateSelectionError(
            "gate-not-found",
            404,
            "Gate not found",
            `No pending ${label} gates; inspect pending gates with /review.`,
        );
    }

    if (matching.length === 1 && matching[0] !== undefined) {
        return matching[0];
    }

    throw new GateSelectionError(
        "usage",
        400,
        "Ambiguous gate target",
        `Specify @<id> for /${commandName}; inspect pending gates with /review.`,
    );
};

const matchChoiceToken = (
    rawToken: string,
    choices: readonly SchemaChoiceOption[],
): string | number | boolean | undefined => {
    const exact = choices.find((c) => String(c.value) === rawToken);
    if (exact !== undefined) return exact.value;

    if (/^[1-9]\d*$/u.test(rawToken)) {
        const ordinal = Number.parseInt(rawToken, 10);
        if (ordinal >= 1 && ordinal <= choices.length) {
            return choices[ordinal - 1]?.value;
        }
    }

    const lower = rawToken.toLowerCase();
    const caseMatches = choices.filter((c) => {
        const labelHead = c.label.split(" — ", 1)[0] ?? c.label;
        return String(c.value).toLowerCase() === lower || labelHead.toLowerCase() === lower;
    });
    return caseMatches.length === 1 ? caseMatches[0]?.value : undefined;
};

/**
 * {§client-interactive-commands} Coerces a raw `/answer` payload into an `elicitation/create` content object,
 * preserving JSON objects verbatim and binding plain-text or scalar answers to the schema's single field key
 * and scalar/choice type when `requestedSchema` declares a single property.
 */
export const coerceElicitationAnswer = (
    rawPayload: string,
    requestedSchema?: unknown,
): Record<string, unknown> => {
    const trimmed = rawPayload.trim();
    if (trimmed.length === 0) return {};

    let hasParsedJson = false;
    let parsedJson: unknown;
    try {
        parsedJson = JSON.parse(trimmed);
        hasParsedJson = true;
    } catch {
        hasParsedJson = false;
    }

    if (hasParsedJson && isRecord(parsedJson)) {
        return parsedJson;
    }

    const parsedSchema = parseElicitationSchema(requestedSchema);
    const singleField =
        parsedSchema !== null && parsedSchema.fields.length === 1 ? parsedSchema.fields[0] : undefined;

    if (singleField !== undefined) {
        const { name, kind, choices } = singleField;
        if (kind === "boolean") {
            const lower = trimmed.toLowerCase();
            if (lower === "true" || lower === "yes" || lower === "y" || lower === "1") {
                return { [name]: true };
            }
            if (lower === "false" || lower === "no" || lower === "n" || lower === "0") {
                return { [name]: false };
            }
            return { [name]: hasParsedJson ? parsedJson : trimmed };
        }
        if (kind === "integer") {
            if (/^[+-]?\d+$/u.test(trimmed)) {
                const intVal = Number.parseInt(trimmed, 10);
                if (Number.isSafeInteger(intVal)) return { [name]: intVal };
            }
            return { [name]: hasParsedJson ? parsedJson : trimmed };
        }
        if (kind === "number") {
            const numVal = Number(trimmed);
            if (Number.isFinite(numVal)) {
                return { [name]: numVal };
            }
            return { [name]: hasParsedJson ? parsedJson : trimmed };
        }
        if (kind === "single-select" && choices !== undefined && choices.length > 0) {
            if (hasParsedJson) {
                const direct = choices.find((c) => c.value === parsedJson);
                if (direct !== undefined) return { [name]: direct.value };
            }
            const token = hasParsedJson && typeof parsedJson === "string" ? parsedJson : trimmed;
            const matched = matchChoiceToken(token, choices);
            return { [name]: matched !== undefined ? matched : (hasParsedJson ? parsedJson : trimmed) };
        }
        if (kind === "multi-select") {
            const rawItems =
                hasParsedJson && Array.isArray(parsedJson)
                    ? parsedJson.map((item) => String(item).trim()).filter((s) => s.length > 0)
                    : trimmed
                          .split(",")
                          .map((s) => s.trim())
                          .filter((s) => s.length > 0);
            const coerced =
                choices !== undefined && choices.length > 0
                    ? rawItems.map((tok) => matchChoiceToken(tok, choices) ?? tok)
                    : rawItems;
            return { [name]: coerced };
        }
        if (kind === "string") {
            return {
                [name]: hasParsedJson && typeof parsedJson === "string" ? parsedJson : trimmed,
            };
        }
    }

    const rawProps =
        isRecord(requestedSchema) && isRecord(requestedSchema.properties)
            ? Object.keys(requestedSchema.properties)
            : [];
    const fallbackKey = rawProps.length === 1 && rawProps[0] !== undefined ? rawProps[0] : "answer";
    return { [fallbackKey]: hasParsedJson ? parsedJson : trimmed };
};
