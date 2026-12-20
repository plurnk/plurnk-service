// {§provider-request-accounting} {§contract-representations}
// Runtime-neutral JSON Schema field and choice extraction for form-mode client elicitations.

import { isRecord } from "@plurnk/plurnk-contracts";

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
