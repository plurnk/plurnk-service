import { Validator as CfValidator, type OutputUnit, type Schema } from "@cfworker/json-schema";
import positionSchema from "../schema/Position.json" with { type: "json" };
import lineMarkerSchema from "../schema/LineMarker.json" with { type: "json" };
import textLineMarkerSchema from "../schema/TextLineMarker.json" with { type: "json" };
import parsedPathSchema from "../schema/ParsedPath.json" with { type: "json" };
import matcherBodySchema from "../schema/MatcherBody.json" with { type: "json" };
import sendBodySchema from "../schema/SendBody.json" with { type: "json" };
import resourceSelectionSchema from "../schema/ResourceSelection.json" with { type: "json" };
import plurnkStatementSchema from "../schema/PlurnkStatement.json" with { type: "json" };
import daemonNotificationEnvelopeSchema from "../schema/DaemonNotificationEnvelope.json" with { type: "json" };
import noticeSchema from "../schema/Notice.json" with { type: "json" };
import problemDetailsSchema from "../schema/ProblemDetails.json" with { type: "json" };
import problemProjectionSchema from "../schema/ProblemProjection.json" with { type: "json" };
import operationResultSchema from "../schema/OperationResult.json" with { type: "json" };
import entryReadResultSchema from "../schema/EntryReadResult.json" with { type: "json" };
import clientEntryWriteResultSchema from "../schema/ClientEntryWriteResult.json" with { type: "json" };
import clientEntryDeleteResultSchema from "../schema/ClientEntryDeleteResult.json" with { type: "json" };
import clientEntryFindResultSchema from "../schema/ClientEntryFindResult.json" with { type: "json" };
import passiveStreamResultSchema from "../schema/PassiveStreamResult.json" with { type: "json" };
import textRegionSchema from "../schema/TextRegion.json" with { type: "json" };
import rangeExtentSchema from "../schema/RangeExtent.json" with { type: "json" };
import proposalProjectionSchema from "../schema/ProposalProjection.json" with { type: "json" };
import proposalDispositionSchema from "../schema/ProposalDisposition.json" with { type: "json" };
import sessionOwnerSchema from "../schema/SessionOwner.json" with { type: "json" };
import type { SessionOwner, RewindReport, AcpDiscovery, ClientDisplayCapabilities, ClientEntryDeleteResult, ClientEntryFindResult, ClientEntryWriteResult, ClientInteractionProjection, ClientInteractionRequest, ClientInteractionResolution, ConfigListQuery, ConfigListResult, ConfigMutationResult, DaemonNotificationEnvelope, EntryReadResult, FunctionalityDiscoverResult, FunctionalityListQuery, FunctionalityListResult, FunctionalityMutationResult, HttpModuleSurface, McpOAuth, McpServerDefinition, ModelCatalogPage, ModelCatalogQuery, ModelProvidersResult, ModelReadiness, ModelRoute, Notice, OperationResult, PassiveStreamResult, ProblemDetails, ProblemProjection, ProposalProjection, RangeExtent, Effort, ScimUser, ServiceQuiescence, ServiceStorageReclaimResult, ServiceStorageStatus, ServiceUsageStatus, SkillDefinition, TextRegion, JsonSchema, ParsedPath, PlurnkStatement, WorkspaceFileDeleteResult, WorkspaceFileMoveResult, WorkspaceFileReadResult, WorkspaceFileRevision, WorkspaceFilesListResult, WorkspaceFileWriteResult } from "./types.generated.ts";
import { validateScimUserSemantics } from "./ActorIdentity.ts";
import scimUserSchema from "../schema/ScimUser.json" with { type: "json" };
import workspaceFileRevisionSchema from "../schema/WorkspaceFileRevision.json" with { type: "json" };
import workspaceFilesListResultSchema from "../schema/WorkspaceFilesListResult.json" with { type: "json" };
import workspaceFileReadResultSchema from "../schema/WorkspaceFileReadResult.json" with { type: "json" };
import workspaceFileWriteResultSchema from "../schema/WorkspaceFileWriteResult.json" with { type: "json" };
import workspaceFileMoveResultSchema from "../schema/WorkspaceFileMoveResult.json" with { type: "json" };
import workspaceFileDeleteResultSchema from "../schema/WorkspaceFileDeleteResult.json" with { type: "json" };
import clientDisplayCapabilitiesSchema from "../schema/ClientDisplayCapabilities.json" with { type: "json" };
import httpModuleSurfaceSchema from "../schema/HttpModuleSurface.json" with { type: "json" };
import serviceQuiescenceSchema from "../schema/ServiceQuiescence.json" with { type: "json" };
import serviceStorageStatusSchema from "../schema/ServiceStorageStatus.json" with { type: "json" };
import serviceStorageReclaimResultSchema from "../schema/ServiceStorageReclaimResult.json" with { type: "json" };
import serviceUsageStatusSchema from "../schema/ServiceUsageStatus.json" with { type: "json" };
import mcpServerDefinitionSchema from "../schema/McpServerDefinition.json" with { type: "json" };
import skillDefinitionSchema from "../schema/SkillDefinition.json" with { type: "json" };
import mcpOAuthSchema from "../schema/McpOAuth.json" with { type: "json" };
import clientInteractionRequestSchema from "../schema/ClientInteractionRequest.json" with { type: "json" };
import clientInteractionProjectionSchema from "../schema/ClientInteractionProjection.json" with { type: "json" };
import clientInteractionResolutionSchema from "../schema/ClientInteractionResolution.json" with { type: "json" };
import effortSchema from "../schema/Effort.json" with { type: "json" };
import modelCatalogPageSchema from "../schema/ModelCatalogPage.json" with { type: "json" };
import modelCatalogQuerySchema from "../schema/ModelCatalogQuery.json" with { type: "json" };
import modelProvidersResultSchema from "../schema/ModelProvidersResult.json" with { type: "json" };
import functionalityCandidateSchema from "../schema/FunctionalityCandidate.json" with { type: "json" };
import functionalityProvenanceSchema from "../schema/FunctionalityProvenance.json" with { type: "json" };
import functionalityDiscoverQuerySchema from "../schema/FunctionalityDiscoverQuery.json" with { type: "json" };
import functionalityDiscoverResultSchema from "../schema/FunctionalityDiscoverResult.json" with { type: "json" };
import functionalityDefinitionStateSchema from "../schema/FunctionalityDefinitionState.json" with { type: "json" };
import functionalityListQuerySchema from "../schema/FunctionalityListQuery.json" with { type: "json" };
import functionalityListResultSchema from "../schema/FunctionalityListResult.json" with { type: "json" };
import functionalityMutationResultSchema from "../schema/FunctionalityMutationResult.json" with { type: "json" };
import rewindReportSchema from "../schema/RewindReport.json" with { type: "json" };
import mcpOAuthCompletionResultSchema from "../schema/McpOAuthCompletionResult.json" with { type: "json" };
import mcpOAuthBeginResultSchema from "../schema/McpOAuthBeginResult.json" with { type: "json" };
import functionalityPreparationActivitySchema from "../schema/FunctionalityPreparationActivity.json" with { type: "json" };
import modelReadinessSchema from "../schema/ModelReadiness.json" with { type: "json" };
import modelRouteSchema from "../schema/ModelRoute.json" with { type: "json" };
import acpDiscoverySchema from "../schema/AcpDiscovery.json" with { type: "json" };
import providerAccountingSchema from "../schema/ProviderAccounting.json" with { type: "json" };
import providerRequestAccountingSchema from "../schema/ProviderRequestAccounting.json" with { type: "json" };
import providerUsageSchema from "../schema/ProviderUsage.json" with { type: "json" };
import providerCostSchema from "../schema/ProviderCost.json" with { type: "json" };
import configEntrySchema from "../schema/ConfigEntry.json" with { type: "json" };
import configListQuerySchema from "../schema/ConfigListQuery.json" with { type: "json" };
import configListResultSchema from "../schema/ConfigListResult.json" with { type: "json" };
import configMutationResultSchema from "../schema/ConfigMutationResult.json" with { type: "json" };

export type ValidationResult = { valid: boolean; errors: OutputUnit[] };

export interface SchemaValidationIssue {
    readonly path: string;
    readonly keyword: string;
    readonly message: string;
}

export type OutputSchemaDefinitionValidation =
    | { readonly ok: true; readonly schema: JsonSchema }
    | { readonly ok: false; readonly detail: string };

const JSON_SCHEMA_PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
    "null",
    "boolean",
    "object",
    "array",
    "number",
    "integer",
    "string",
]);

const CONTAINER_ROLLUP_KEYWORDS: ReadonlySet<string> = new Set([
    "properties",
    "patternProperties",
    "items",
    "prefixItems",
    "dependentSchemas",
    "$ref",
]);

const isPlainJsonObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

const validateJsonValueTree = (value: unknown, pointer: string, active: Set<object>): string | null => {
    if (value === null || typeof value === "string" || typeof value === "boolean") return null;
    if (typeof value === "number") {
        return Number.isFinite(value) ? null : `${pointer} contains a non-finite number.`;
    }
    if (Array.isArray(value)) {
        if (active.has(value)) return `${pointer} contains a circular reference.`;
        active.add(value);
        for (let i = 0; i < value.length; i += 1) {
            const err = validateJsonValueTree(value[i], `${pointer}/${i}`, active);
            if (err !== null) {
                active.delete(value);
                return err;
            }
        }
        active.delete(value);
        return null;
    }
    if (!isPlainJsonObject(value)) {
        return `${pointer} must be a JSON value.`;
    }
    if (active.has(value)) return `${pointer} contains a circular reference.`;
    active.add(value);
    for (const [key, child] of Object.entries(value)) {
        const escaped = key.replaceAll("~", "~0").replaceAll("/", "~1");
        const err = validateJsonValueTree(child, `${pointer}/${escaped}`, active);
        if (err !== null) {
            active.delete(value);
            return err;
        }
    }
    active.delete(value);
    return null;
};

const resolveJsonPointer = (root: Record<string, unknown>, ref: string): unknown => {
    if (ref === "#") return root;
    if (!ref.startsWith("#/")) return undefined;
    const parts = ref.slice(2).split("/").map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
    let cur: unknown = root;
    for (const part of parts) {
        if (Array.isArray(cur)) {
            if (!/^\d+$/u.test(part)) return undefined;
            const idx = Number(part);
            if (idx < 0 || idx >= cur.length) return undefined;
            cur = cur[idx];
        } else if (isPlainJsonObject(cur) && Object.hasOwn(cur, part)) {
            cur = cur[part];
        } else {
            return undefined;
        }
    }
    return cur;
};

const validateSubschema = (node: unknown, pointer: string, root: Record<string, unknown>): string | null => {
    if (typeof node === "boolean") return null;
    if (!isPlainJsonObject(node)) {
        return `${pointer} must be a JSON Schema object or boolean.`;
    }
    if ("$schema" in node && (typeof node.$schema !== "string" || node.$schema.trim().length === 0)) {
        return `${pointer}/$schema must be a non-empty URI string.`;
    }
    if ("$ref" in node) {
        if (typeof node.$ref !== "string" || node.$ref.trim().length === 0) {
            return `${pointer}/$ref must be a non-empty string.`;
        }
        if (node.$ref.startsWith("#") && resolveJsonPointer(root, node.$ref) === undefined) {
            return `${pointer}/$ref '${node.$ref}' does not resolve within the schema document.`;
        }
    }
    if ("type" in node) {
        const t = node.type;
        if (typeof t === "string") {
            if (!JSON_SCHEMA_PRIMITIVE_TYPES.has(t)) {
                return `${pointer}/type '${t}' is not a valid JSON Schema type.`;
            }
        } else if (Array.isArray(t)) {
            if (t.length === 0) return `${pointer}/type must not be empty.`;
            const seen = new Set<string>();
            for (const item of t) {
                if (typeof item !== "string" || !JSON_SCHEMA_PRIMITIVE_TYPES.has(item)) {
                    return `${pointer}/type contains invalid JSON Schema type ${JSON.stringify(item)}.`;
                }
                if (seen.has(item)) return `${pointer}/type contains duplicate type '${item}'.`;
                seen.add(item);
            }
        } else {
            return `${pointer}/type must be a JSON Schema type string or non-empty string array.`;
        }
    }
    if ("required" in node) {
        if (!Array.isArray(node.required) || !node.required.every((item): item is string => typeof item === "string")) {
            return `${pointer}/required must be an array of property-name strings.`;
        }
    }
    if ("enum" in node) {
        if (!Array.isArray(node.enum) || node.enum.length === 0) {
            return `${pointer}/enum must be a non-empty array.`;
        }
    }
    if ("pattern" in node) {
        if (typeof node.pattern !== "string") {
            return `${pointer}/pattern must be a string.`;
        }
        try {
            new RegExp(node.pattern, "u");
        } catch {
            return `${pointer}/pattern '${node.pattern}' is not a valid regular expression.`;
        }
    }
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const) {
        if (key in node && (typeof node[key] !== "number" || !Number.isFinite(node[key]))) {
            return `${pointer}/${key} must be a finite number.`;
        }
    }
    if ("multipleOf" in node && (typeof node.multipleOf !== "number" || !Number.isFinite(node.multipleOf) || node.multipleOf <= 0)) {
        return `${pointer}/multipleOf must be a positive finite number.`;
    }
    for (const key of ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"] as const) {
        if (key in node && (typeof node[key] !== "number" || !Number.isInteger(node[key]) || node[key] < 0)) {
            return `${pointer}/${key} must be a non-negative integer.`;
        }
    }
    for (const [minKey, maxKey] of [
        ["minimum", "maximum"],
        ["minLength", "maxLength"],
        ["minItems", "maxItems"],
        ["minProperties", "maxProperties"],
    ] as const) {
        const minVal = node[minKey];
        const maxVal = node[maxKey];
        if (typeof minVal === "number" && typeof maxVal === "number" && minVal > maxVal) {
            return `${pointer}/${minKey} (${minVal}) exceeds ${maxKey} (${maxVal}).`;
        }
    }
    for (const mapKey of ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"] as const) {
        if (!(mapKey in node)) continue;
        const mapVal = node[mapKey];
        if (!isPlainJsonObject(mapVal)) {
            return `${pointer}/${mapKey} must be an object mapping keys to subschemas.`;
        }
        for (const [subKey, subVal] of Object.entries(mapVal)) {
            const escaped = subKey.replaceAll("~", "~0").replaceAll("/", "~1");
            if (mapKey === "patternProperties") {
                try {
                    new RegExp(subKey, "u");
                } catch {
                    return `${pointer}/patternProperties/${escaped} is not a valid regular expression.`;
                }
            }
            const err = validateSubschema(subVal, `${pointer}/${mapKey}/${escaped}`, root);
            if (err !== null) return err;
        }
    }
    for (const singleKey of ["items", "additionalProperties", "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else"] as const) {
        if (!(singleKey in node)) continue;
        const err = validateSubschema(node[singleKey], `${pointer}/${singleKey}`, root);
        if (err !== null) return err;
    }
    for (const listKey of ["allOf", "anyOf", "oneOf", "prefixItems"] as const) {
        if (!(listKey in node)) continue;
        const listVal = node[listKey];
        if (!Array.isArray(listVal) || listVal.length === 0) {
            return `${pointer}/${listKey} must be a non-empty array of subschemas.`;
        }
        for (let i = 0; i < listVal.length; i += 1) {
            const err = validateSubschema(listVal[i], `${pointer}/${listKey}/${i}`, root);
            if (err !== null) return err;
        }
    }
    return null;
};

export class InvalidProblemDetailsError extends TypeError {}
export class InvalidOperationResultError extends TypeError {}

export default class Validator {
    static #jsonSchemaValidators = new WeakMap<JsonSchema, CfValidator>();
    static #exhaustiveJsonSchemaValidators = new WeakMap<JsonSchema, CfValidator>();
    static #publicSchemas = [
        daemonNotificationEnvelopeSchema,
        plurnkStatementSchema,
        positionSchema,
        lineMarkerSchema,
        textLineMarkerSchema,
        parsedPathSchema,
        matcherBodySchema,
        sendBodySchema,
        resourceSelectionSchema,
        acpDiscoverySchema,
        clientDisplayCapabilitiesSchema,
        httpModuleSurfaceSchema,
        serviceQuiescenceSchema,
        serviceStorageStatusSchema,
        serviceStorageReclaimResultSchema,
        serviceUsageStatusSchema,
        clientInteractionProjectionSchema,
        clientInteractionRequestSchema,
        clientInteractionResolutionSchema,
        entryReadResultSchema,
        clientEntryWriteResultSchema,
        clientEntryDeleteResultSchema,
        clientEntryFindResultSchema,
        passiveStreamResultSchema,
        functionalityCandidateSchema,
        functionalityProvenanceSchema,
        functionalityDefinitionStateSchema,
        functionalityDiscoverQuerySchema,
        functionalityDiscoverResultSchema,
        functionalityListQuerySchema,
        functionalityListResultSchema,
        functionalityMutationResultSchema,
        functionalityPreparationActivitySchema,
        rewindReportSchema,
        mcpOAuthCompletionResultSchema,
        mcpOAuthBeginResultSchema,
        mcpOAuthSchema,
        mcpServerDefinitionSchema,
        skillDefinitionSchema,
        sessionOwnerSchema,
        modelCatalogPageSchema,
        modelCatalogQuerySchema,
        modelProvidersResultSchema,
        modelReadinessSchema,
        modelRouteSchema,
        noticeSchema,
        operationResultSchema,
        problemDetailsSchema,
        problemProjectionSchema,
        proposalDispositionSchema,
        proposalProjectionSchema,
        providerAccountingSchema,
        providerRequestAccountingSchema,
        providerUsageSchema,
        providerCostSchema,
        rangeExtentSchema,
        textRegionSchema,
        effortSchema,
        configEntrySchema,
        configListQuerySchema,
        configListResultSchema,
        configMutationResultSchema,
        workspaceFileRevisionSchema,
        workspaceFilesListResultSchema,
        workspaceFileReadResultSchema,
        workspaceFileWriteResultSchema,
        workspaceFileMoveResultSchema,
        workspaceFileDeleteResultSchema,
        scimUserSchema,
    ];

    // The exact schema behind a `$ref` a Functionality family declares as its definition
    // schema — the source its generated document teaches the definition from.
    static schemaByRef(ref: string): object | null {
        const schema = Validator.#publicSchemas.find((candidate) => Validator.#schemaId(candidate) === ref);
        return schema === undefined ? null : schema;
    }

    // {§text-region} A schema document is an object, naming its dialect in `$schema` or taking the validator's
    // default; every validator compiles one, the checked-in documents and the dynamic ones callers own alike. What
    // the document then means is the validator's to read, its declared dialect included.
    static #schemaDocument(value: unknown): value is Schema {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
        return !("$schema" in value) || typeof value.$schema === "string";
    }

    static #schemaId(document: unknown): string | undefined {
        return typeof document === "object" && document !== null && "$id" in document && typeof document.$id === "string"
            ? document.$id
            : undefined;
    }

    static #compile(document: unknown, shortCircuit = true): CfValidator {
        if (!Validator.#schemaDocument(document)) {
            throw new TypeError("a JSON Schema document is an object declaring draft 2020-12, or no draft");
        }
        return new CfValidator(document, "2020-12", shortCircuit);
    }

    static #withRefs(mainSchema: unknown, refSchemas: unknown[], shortCircuit = true): CfValidator {
        const validator = Validator.#compile(mainSchema, shortCircuit);
        const mainId = Validator.#schemaId(mainSchema);
        for (const ref of refSchemas) {
            if (Validator.#schemaId(ref) === mainId) continue;
            if (!Validator.#schemaDocument(ref)) {
                throw new TypeError("a referenced JSON Schema document is an object declaring draft 2020-12, or no draft");
            }
            validator.addSchema(ref);
        }
        return validator;
    }

    // {§text-region} The schema's acceptance is the proof a value has its wire type: a guard over the result of
    // validating that value, the one place a validated `unknown` takes its type. The caller names the type the
    // schema it validated against generates; the predicate is where it appears.
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- a type predicate's parameter appears once by nature
    static #accepted<T>(value: unknown, result: ValidationResult): value is T {
        return result.valid;
    }

    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- schema assertion returns the type the validated schema generates
    static #assert<T>(
        schema: JsonSchema,
        label: string,
        value: unknown,
        ErrorClass: new (message: string) => Error = TypeError,
    ): T {
        const result = Validator.validateJsonSchemaInstance(schema, value);
        if (!Validator.#accepted<T>(value, result)) {
            throw new ErrorClass(`invalid ${label}: ${JSON.stringify(result.errors)}`);
        }
        return value;
    }

    static validateJsonSchemaInstance(schema: JsonSchema, value: unknown): ValidationResult {
        let validator = Validator.#jsonSchemaValidators.get(schema);
        if (validator === undefined) {
            // @cfworker annotates a schema while dereferencing it. Dynamic wire
            // schemas are caller-owned discovery values and may be frozen; never
            // mutate the authority merely by compiling its executable projection.
            validator = Validator.#withRefs(structuredClone(schema), Validator.#publicSchemas);
            Validator.#jsonSchemaValidators.set(schema, validator);
        }
        const result = validator.validate(value);
        return { valid: result.valid, errors: result.errors };
    }

    static assertJsonSchemaInstance<T>(label: string, schema: JsonSchema, value: T): T {
        const result = Validator.validateJsonSchemaInstance(schema, value);
        if (!result.valid) {
            throw new TypeError(`${label} does not satisfy its JSON Schema: ${JSON.stringify(result.errors)}`);
        }
        return value;
    }

    static validateOutputSchemaDefinition(value: unknown): OutputSchemaDefinitionValidation {
        if (!isPlainJsonObject(value)) {
            return { ok: false, detail: "Schema definition must be a plain JSON object." };
        }
        const treeError = validateJsonValueTree(value, "#", new Set());
        if (treeError !== null) {
            return { ok: false, detail: treeError };
        }
        const subschemaError = validateSubschema(value, "#", value);
        if (subschemaError !== null) {
            return { ok: false, detail: subschemaError };
        }
        const cloned = structuredClone(value);
        try {
            Validator.#withRefs(structuredClone(cloned), Validator.#publicSchemas).validate(null);
        } catch (cause) {
            return {
                ok: false,
                detail: cause instanceof Error ? cause.message : "Schema definition failed JSON Schema 2020-12 compilation.",
            };
        }
        return { ok: true, schema: cloned };
    }

    static validateOutputSchemaInstance(
        schema: JsonSchema,
        value: unknown,
    ): { readonly valid: true } | { readonly valid: false; readonly issues: SchemaValidationIssue[] } {
        let validator = Validator.#exhaustiveJsonSchemaValidators.get(schema);
        if (validator === undefined) {
            validator = Validator.#withRefs(structuredClone(schema), Validator.#publicSchemas, false);
            Validator.#exhaustiveJsonSchemaValidators.set(schema, validator);
        }
        const result = validator.validate(value);
        if (result.valid) return { valid: true };
        return { valid: false, issues: Validator.formatSchemaIssues(result.errors) };
    }

    static formatSchemaIssues(errors: readonly OutputUnit[]): SchemaValidationIssue[] {
        const filtered = errors.filter((unit) => {
            if (!CONTAINER_ROLLUP_KEYWORDS.has(unit.keyword)) return true;
            const prefix = unit.instanceLocation === "#" ? "#/" : `${unit.instanceLocation}/`;
            return !errors.some(
                (other) =>
                    other !== unit &&
                    (other.instanceLocation.startsWith(prefix) ||
                        (other.instanceLocation === unit.instanceLocation && !CONTAINER_ROLLUP_KEYWORDS.has(other.keyword))),
            );
        });
        const source = filtered.length > 0 ? filtered : errors;
        const seen = new Set<string>();
        const issues: SchemaValidationIssue[] = [];
        for (const unit of source) {
            const path = unit.instanceLocation || "#";
            const key = `${path}\u0000${unit.keyword}\u0000${unit.error}`;
            if (seen.has(key)) continue;
            seen.add(key);
            issues.push({
                path,
                keyword: unit.keyword,
                message: unit.error,
            });
        }
        return issues;
    }

    static formatLeafError(
        errors: ReadonlyArray<{ readonly instanceLocation?: string; readonly error?: string }>,
    ): string | null {
        const leaf = errors.findLast((item) => item.error !== "False boolean schema.") ?? errors.at(-1);
        if (leaf === undefined) return null;
        const path = typeof leaf.instanceLocation === "string" && leaf.instanceLocation.length > 0
            ? leaf.instanceLocation
            : "#";
        const reason = typeof leaf.error === "string" && leaf.error.length > 0
            ? leaf.error.replace(/\.+$/u, "")
            : "invalid parameter";
        return `${path}: ${reason}.`;
    }

    static validateParsedPath(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(parsedPathSchema, value);
    }

    static validatePlurnkStatement(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(plurnkStatementSchema, value);
    }

    static validateEffort(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(effortSchema, value);
    }

    static assertSessionOwner(value: unknown): SessionOwner {
        return Validator.#assert<SessionOwner>(sessionOwnerSchema, "SessionOwner", value);
    }

    static assertRewindReport(value: unknown): RewindReport {
        return Validator.#assert<RewindReport>(rewindReportSchema, "RewindReport", value);
    }

    static assertNotice(value: unknown): Notice {
        return Validator.#assert<Notice>(noticeSchema, "Notice", value);
    }

    static assertProblemDetails(value: unknown): ProblemDetails {
        return Validator.#assert<ProblemDetails>(
            problemDetailsSchema,
            "RFC 9457 Problem Details",
            value,
            InvalidProblemDetailsError,
        );
    }

    static assertProblemProjection(value: unknown): ProblemProjection {
        return Validator.#assert<ProblemProjection>(problemProjectionSchema, "model Problem projection", value);
    }

    static assertOperationResult(value: unknown): OperationResult {
        const exact = Validator.#assert<OperationResult>(
            operationResultSchema,
            "operation result",
            value,
            InvalidOperationResultError,
        );
        if (exact.problem !== undefined && exact.problem.status !== exact.status) {
            throw new InvalidOperationResultError(
                `operation result status ${exact.status} does not match problem status ${exact.problem.status}`,
            );
        }
        if (exact.range !== undefined) {
            try {
                Validator.assertRangeExtent(exact.range);
            } catch (cause) {
                throw new InvalidOperationResultError("operation result contains an invalid RangeExtent", { cause });
            }
        }
        return exact;
    }

    static assertEntryReadResult(value: unknown): EntryReadResult {
        const exact = Validator.#assert<EntryReadResult>(entryReadResultSchema, "EntryReadResult", value);
        if (exact.problem !== undefined && exact.problem.status !== exact.status) {
            throw new TypeError(`EntryReadResult status ${exact.status} does not match problem status ${exact.problem.status}`);
        }
        if (exact.entry !== null) {
            for (const [name, channel] of Object.entries(exact.entry.channels)) {
                const returnedLength = Array.from(channel.content).length;
                if (channel.contentOffset + returnedLength !== channel.contentLength) {
                    throw new TypeError(
                        `invalid EntryReadResult: /entry/channels/${name} contentOffset plus the returned Unicode-code-point length must equal contentLength`,
                    );
                }
            }
        }
        return exact;
    }

    static assertClientEntryWriteResult(value: unknown): ClientEntryWriteResult {
        return Validator.#assert<ClientEntryWriteResult>(clientEntryWriteResultSchema, "ClientEntryWriteResult", value);
    }

    static assertClientEntryDeleteResult(value: unknown): ClientEntryDeleteResult {
        return Validator.#assert<ClientEntryDeleteResult>(clientEntryDeleteResultSchema, "ClientEntryDeleteResult", value);
    }

    static assertClientEntryFindResult(value: unknown): ClientEntryFindResult {
        return Validator.#assert<ClientEntryFindResult>(clientEntryFindResultSchema, "ClientEntryFindResult", value);
    }

    static assertPassiveStreamResult(value: unknown): PassiveStreamResult {
        return Validator.#assert<PassiveStreamResult>(passiveStreamResultSchema, "PassiveStreamResult", value);
    }

    static assertTextRegion(value: unknown): TextRegion {
        const exact = Validator.#assert<TextRegion>(textRegionSchema, "TextRegion", value);
        if (
            exact.endLine < exact.startLine
            || (exact.endLine === exact.startLine && exact.endColumn < exact.startColumn)
        ) {
            throw new TypeError("TextRegion ends before it starts");
        }
        return exact;
    }

    static assertRangeExtent(value: unknown): RangeExtent {
        const exact = Validator.#assert<RangeExtent>(rangeExtentSchema, "RangeExtent", value);
        if (exact.returned !== undefined) {
            const [first, last] = exact.returned;
            if (first > last || last > exact.total) {
                throw new TypeError("RangeExtent returned positions must be ordered within total");
            }
        }
        return exact;
    }

    static assertProposalProjection(value: unknown): ProposalProjection {
        return Validator.#assert<ProposalProjection>(proposalProjectionSchema, "ProposalProjection", value);
    }

    static assertClientDisplayCapabilities(value: unknown): ClientDisplayCapabilities {
        return Validator.#assert<ClientDisplayCapabilities>(clientDisplayCapabilitiesSchema, "ClientDisplayCapabilities", value);
    }

    static assertMcpServerDefinition(value: unknown): McpServerDefinition {
        return Validator.#assert<McpServerDefinition>(mcpServerDefinitionSchema, "MCP server definition", value);
    }

    static assertSkillDefinition(value: unknown): SkillDefinition {
        return Validator.#assert<SkillDefinition>(skillDefinitionSchema, "Skill definition", value);
    }

    static assertMcpOAuth(value: unknown): McpOAuth {
        return Validator.#assert<McpOAuth>(mcpOAuthSchema, "MCP OAuth settings", value);
    }

    static assertClientInteractionRequest(value: unknown): ClientInteractionRequest {
        return Validator.#assert<ClientInteractionRequest>(clientInteractionRequestSchema, "ClientInteractionRequest", value);
    }

    static assertClientInteractionProjection(value: unknown): ClientInteractionProjection {
        return Validator.#assert<ClientInteractionProjection>(clientInteractionProjectionSchema, "ClientInteractionProjection", value);
    }

    static assertClientInteractionResolution(value: unknown): ClientInteractionResolution {
        return Validator.#assert<ClientInteractionResolution>(clientInteractionResolutionSchema, "ClientInteractionResolution", value);
    }

    static assertParsedPath(value: unknown): ParsedPath {
        return Validator.#assert<ParsedPath>(parsedPathSchema, "ParsedPath", value);
    }

    static assertPlurnkStatement(value: unknown): PlurnkStatement {
        return Validator.#assert<PlurnkStatement>(plurnkStatementSchema, "PlurnkStatement", value);
    }

    static assertEffort(value: unknown): Effort {
        return Validator.#assert<Effort>(effortSchema, "Effort", value);
    }

    static assertModelCatalogPage(value: unknown): ModelCatalogPage {
        const page = Validator.#assert<ModelCatalogPage>(modelCatalogPageSchema, "ModelCatalogPage", value);
        const selectors = new Set<string>();
        for (const item of page.items) {
            Validator.assertModelReadiness(item.readiness);
            if (item.selector !== `${item.provider}/${item.model}`) {
                throw new TypeError("ModelCatalogPage item selector must equal provider/model");
            }
            if (selectors.has(item.selector)) {
                throw new TypeError("ModelCatalogPage item selectors must be unique");
            }
            selectors.add(item.selector);
        }
        const pageEnd = page.offset + page.items.length;
        if (page.items.length > 0 && pageEnd > page.total) {
            throw new TypeError("ModelCatalogPage items extend beyond total");
        }
        if (page.nextOffset !== undefined) {
            if (page.nextOffset !== pageEnd || page.nextOffset >= page.total) {
                throw new TypeError("ModelCatalogPage nextOffset must equal the page end and leave remaining items");
            }
        } else if (page.offset < page.total && pageEnd < page.total) {
            throw new TypeError("ModelCatalogPage omits nextOffset before total");
        }
        return page;
    }

    static assertFunctionalityListQuery(value: unknown): FunctionalityListQuery {
        return Validator.#assert<FunctionalityListQuery>(functionalityListQuerySchema, "FunctionalityListQuery", value);
    }

    static assertFunctionalityListResult(value: unknown): FunctionalityListResult {
        const result = Validator.#assert<FunctionalityListResult>(functionalityListResultSchema, "FunctionalityListResult", value);
        const pageEnd = result.offset + result.definitions.length;
        if (result.definitions.length > 0 && pageEnd > result.total) {
            throw new TypeError("FunctionalityListResult definitions extend beyond total");
        }
        if (result.nextOffset !== undefined) {
            if (result.nextOffset !== pageEnd || result.nextOffset >= result.total) {
                throw new TypeError("FunctionalityListResult nextOffset must equal the page end and leave remaining items");
            }
        } else if (result.offset < result.total && pageEnd < result.total) {
            throw new TypeError("FunctionalityListResult omits nextOffset before total");
        }
        return result;
    }

    static assertFunctionalityDiscoverResult(value: unknown): FunctionalityDiscoverResult {
        return Validator.#assert<FunctionalityDiscoverResult>(functionalityDiscoverResultSchema, "FunctionalityDiscoverResult", value);
    }

    static assertFunctionalityMutationResult(value: unknown): FunctionalityMutationResult {
        return Validator.#assert<FunctionalityMutationResult>(functionalityMutationResultSchema, "FunctionalityMutationResult", value);
    }

    static assertConfigListQuery(value: unknown): ConfigListQuery {
        return Validator.#assert<ConfigListQuery>(configListQuerySchema, "ConfigListQuery", value);
    }

    static assertConfigListResult(value: unknown): ConfigListResult {
        return Validator.#assert<ConfigListResult>(configListResultSchema, "ConfigListResult", value);
    }

    static assertConfigMutationResult(value: unknown): ConfigMutationResult {
        return Validator.#assert<ConfigMutationResult>(configMutationResultSchema, "ConfigMutationResult", value);
    }

    static assertModelCatalogQuery(value: unknown): ModelCatalogQuery {
        return Validator.#assert<ModelCatalogQuery>(modelCatalogQuerySchema, "ModelCatalogQuery", value);
    }

    static assertModelProvidersResult(value: unknown): ModelProvidersResult {
        const result = Validator.#assert<ModelProvidersResult>(modelProvidersResultSchema, "ModelProvidersResult", value);
        const seen = new Set<string>();
        for (const item of result.providers) {
            Validator.assertModelReadiness(item.readiness);
            if (item.ready !== item.readiness.ready) {
                throw new TypeError("ModelProvidersResult provider ready must match readiness.ready");
            }
            if (seen.has(item.provider)) {
                throw new TypeError("ModelProvidersResult providers must be unique");
            }
            seen.add(item.provider);
        }
        return result;
    }

    static assertModelReadiness(value: unknown): ModelReadiness {
        const readiness = Validator.#assert<ModelReadiness>(modelReadinessSchema, "ModelReadiness", value);
        if (readiness.ready !== (readiness.causes.length === 0)) {
            throw new TypeError("invalid ModelReadiness: ready must be true exactly when causes is empty");
        }
        return readiness;
    }

    static assertModelRoute(value: unknown): ModelRoute {
        return Validator.#assert<ModelRoute>(modelRouteSchema, "ModelRoute", value);
    }

    static assertAcpDiscovery(value: unknown): AcpDiscovery {
        return Validator.#assert<AcpDiscovery>(acpDiscoverySchema, "ACP discovery manifest", value);
    }

    static validateHttpModuleSurface(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(httpModuleSurfaceSchema, value);
    }

    static assertHttpModuleSurface(value: unknown): HttpModuleSurface {
        return Validator.#assert<HttpModuleSurface>(httpModuleSurfaceSchema, "HttpModuleSurface", value);
    }

    static validateServiceQuiescence(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(serviceQuiescenceSchema, value);
    }

    static assertServiceQuiescence(value: unknown): ServiceQuiescence {
        const result = Validator.#assert<ServiceQuiescence>(serviceQuiescenceSchema, "ServiceQuiescence", value);
        if (result.idle !== (result.blockers.length === 0)) {
            throw new TypeError("ServiceQuiescence idle must be true exactly when blockers is empty");
        }
        if (result.idle !== (result.idleSince !== null)) {
            throw new TypeError("ServiceQuiescence idleSince must be non-null exactly when idle is true");
        }
        if (result.idleSince !== null && Number.isNaN(Date.parse(result.idleSince))) {
            throw new TypeError("ServiceQuiescence idleSince must be a valid RFC 3339 timestamp");
        }
        if (result.nextWakeAt !== null && Number.isNaN(Date.parse(result.nextWakeAt))) {
            throw new TypeError("ServiceQuiescence nextWakeAt must be a valid RFC 3339 timestamp");
        }
        return result;
    }

    static validateServiceStorageStatus(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(serviceStorageStatusSchema, value);
    }

    static assertServiceStorageStatus(value: unknown): ServiceStorageStatus {
        const status = Validator.#assert<ServiceStorageStatus>(serviceStorageStatusSchema, "ServiceStorageStatus", value);
        if ((status.state === "unlimited") !== (status.quotaBytes === null)) {
            throw new TypeError("ServiceStorageStatus state 'unlimited' must match quotaBytes === null");
        }
        if ((status.percent === null) !== (status.quotaBytes === null)) {
            throw new TypeError("ServiceStorageStatus percent === null must match quotaBytes === null");
        }
        return status;
    }

    static validateServiceStorageReclaimResult(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(serviceStorageReclaimResultSchema, value);
    }

    static assertServiceStorageReclaimResult(value: unknown): ServiceStorageReclaimResult {
        return Validator.#assert<ServiceStorageReclaimResult>(
            serviceStorageReclaimResultSchema,
            "ServiceStorageReclaimResult",
            value,
        );
    }

    static validateServiceUsageStatus(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(serviceUsageStatusSchema, value);
    }

    static assertServiceUsageStatus(value: unknown): ServiceUsageStatus {
        const status = Validator.#assert<ServiceUsageStatus>(
            serviceUsageStatusSchema,
            "ServiceUsageStatus",
            value,
        );
        if (Number.isNaN(Date.parse(status.measuredAt))) {
            throw new TypeError("ServiceUsageStatus measuredAt must be a valid RFC 3339 timestamp");
        }
        if (status.days.length !== status.windowDays) {
            throw new TypeError("ServiceUsageStatus days length must equal windowDays");
        }
        if (status.days[0]?.date !== status.from || status.days[status.days.length - 1]?.date !== status.through) {
            throw new TypeError("ServiceUsageStatus from/through must match days bounds");
        }
        for (let i = 1; i < status.days.length; i += 1) {
            if (status.days[i].date <= status.days[i - 1].date) {
                throw new TypeError("ServiceUsageStatus days must be strictly chronological");
            }
        }
        const seenModels = new Set<string>();
        for (const bucket of status.models) {
            const key = `${bucket.provider}\u0000${bucket.model}`;
            if (seenModels.has(key)) {
                throw new TypeError("ServiceUsageStatus models must be unique per (provider, model)");
            }
            seenModels.add(key);
        }
        return status;
    }

    static validateDaemonNotification(value: unknown): ValidationResult {
        return Validator.validateJsonSchemaInstance(daemonNotificationEnvelopeSchema, value);
    }

    static assertDaemonNotification(value: unknown): DaemonNotificationEnvelope {
        return Validator.#assert<DaemonNotificationEnvelope>(
            daemonNotificationEnvelopeSchema,
            "DaemonNotificationEnvelope",
            value,
        );
    }

    static assertWorkspaceFileRevision(value: unknown): WorkspaceFileRevision {
        return Validator.#assert<WorkspaceFileRevision>(workspaceFileRevisionSchema, "WorkspaceFileRevision", value);
    }

    static assertWorkspaceFilesListResult(value: unknown): WorkspaceFilesListResult {
        const result = Validator.#assert<WorkspaceFilesListResult>(
            workspaceFilesListResultSchema,
            "WorkspaceFilesListResult",
            value,
        );
        const pageEnd = result.offset + result.items.length;
        if (result.items.length > 0 && pageEnd > result.total) {
            throw new TypeError("WorkspaceFilesListResult items extend beyond total");
        }
        if (result.nextOffset !== undefined) {
            if (result.nextOffset !== pageEnd || result.nextOffset >= result.total) {
                throw new TypeError("WorkspaceFilesListResult nextOffset must equal the page end and leave remaining items");
            }
        } else if (result.offset < result.total && pageEnd < result.total) {
            throw new TypeError("WorkspaceFilesListResult omits nextOffset before total");
        }
        return result;
    }

    static assertWorkspaceFileReadResult(value: unknown): WorkspaceFileReadResult {
        return Validator.#assert<WorkspaceFileReadResult>(
            workspaceFileReadResultSchema,
            "WorkspaceFileReadResult",
            value,
        );
    }

    static assertWorkspaceFileWriteResult(value: unknown): WorkspaceFileWriteResult {
        return Validator.#assert<WorkspaceFileWriteResult>(
            workspaceFileWriteResultSchema,
            "WorkspaceFileWriteResult",
            value,
        );
    }

    static assertWorkspaceFileMoveResult(value: unknown): WorkspaceFileMoveResult {
        return Validator.#assert<WorkspaceFileMoveResult>(
            workspaceFileMoveResultSchema,
            "WorkspaceFileMoveResult",
            value,
        );
    }

    static assertWorkspaceFileDeleteResult(value: unknown): WorkspaceFileDeleteResult {
        return Validator.#assert<WorkspaceFileDeleteResult>(
            workspaceFileDeleteResultSchema,
            "WorkspaceFileDeleteResult",
            value,
        );
    }

    static validateScimUser(value: unknown): ValidationResult {
        const result = Validator.validateJsonSchemaInstance(scimUserSchema, value);
        if (!Validator.#accepted<ScimUser>(value, result)) {
            return result;
        }
        const semanticIssue = validateScimUserSemantics(value);
        if (semanticIssue !== null) {
            return {
                valid: false,
                errors: [
                    {
                        instanceLocation: semanticIssue.path,
                        keyword: "scimUser",
                        keywordLocation: "#/scimUser",
                        error: semanticIssue.message,
                    },
                ],
            };
        }
        return result;
    }

    static assertScimUser(value: unknown): ScimUser {
        const user = Validator.#assert<ScimUser>(scimUserSchema, "ScimUser", value);
        const semanticIssue = validateScimUserSemantics(user);
        if (semanticIssue !== null) {
            throw new TypeError(`invalid ScimUser (${semanticIssue.path}): ${semanticIssue.message}`);
        }
        return user;
    }
}
