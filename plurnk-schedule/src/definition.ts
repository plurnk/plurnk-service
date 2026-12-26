// {§schedule-family} {§schedule-principals} {§schedule-triggers} — generalized RFC 8984 Task obligations
// and schedules: agentic `prompt` delivery to `session://<name>`, deterministic `_plurnk` tool-call
// execution (`run`), or zero-inference declarative obligations, with optional `on` URI event triggers,
// transition hooks, and vendor/URI extension properties.
import {
    Validator,
    SESSION_NAME,
    SKILL_NAME,
    extractExteriorActorId,
    isRecord,
    type JsonSchema,
    type ScheduleTaskFields as SharedScheduleTaskFields,
    type ScheduledToolCall,
} from "@plurnk/plurnk-contracts";

export type { ScheduledToolCall };

export type UntimedRule = "manual" | "once";

export const isUntimedRule = (rule: string): rule is UntimedRule =>
    rule === "manual" || rule === "once";

export interface ScheduleHookPromptAction {
    readonly target: string;
    readonly prompt: string;
    readonly persona?: string;
}

export interface ScheduleHookScriptAction {
    readonly run: readonly ScheduledToolCall[];
}

export type ScheduleHookAction = ScheduleHookPromptAction | ScheduleHookScriptAction;

export const isHookScriptAction = (hook: ScheduleHookAction): hook is ScheduleHookScriptAction =>
    "run" in hook;

export interface ScheduleTriggerMap {
    readonly events?: string | readonly string[];
    readonly review?: ScheduleHookAction;
    readonly done?: ScheduleHookAction;
    readonly fail?: ScheduleHookAction;
    readonly due?: ScheduleHookAction;
}

export type ScheduleTriggerSpec = string | readonly string[] | ScheduleTriggerMap;

export const isTriggerMap = (on: ScheduleTriggerSpec | undefined): on is ScheduleTriggerMap =>
    on !== undefined && typeof on === "object" && !Array.isArray(on);

export const extractTriggerEvents = (on: ScheduleTriggerSpec | undefined): readonly string[] => {
    if (on === undefined) return [];
    if (typeof on === "string") return [on];
    if (Array.isArray(on)) return on;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Array.isArray does not narrow readonly string[] from ScheduleTriggerMap
    const events = (on as ScheduleTriggerMap).events;
    if (events === undefined) return [];
    return typeof events === "string" ? [events] : events;
};

export const extractHookToolCalls = (
    on: ScheduleTriggerSpec | undefined,
): readonly (readonly ScheduledToolCall[])[] => {
    if (!isTriggerMap(on)) return [];
    const scripts: Array<readonly ScheduledToolCall[]> = [];
    for (const key of ["review", "done", "fail", "due"] as const) {
        const hook = on[key];
        if (hook !== undefined && isHookScriptAction(hook)) {
            scripts.push(hook.run);
        }
    }
    return scripts;
};

export type ScheduleTaskFields = SharedScheduleTaskFields<ScheduleTriggerSpec>;

export interface PromptScheduleDefinition extends ScheduleTaskFields {
    readonly target: string;
    readonly prompt: string;
    readonly persona?: string;
    readonly outputSchema?: JsonSchema;
    readonly run?: never;
}

export interface ScriptScheduleDefinition extends ScheduleTaskFields {
    readonly run: readonly ScheduledToolCall[];
    readonly target?: string;
    readonly prompt?: never;
}

export interface DeclarativeScheduleDefinition extends ScheduleTaskFields {
    readonly persona?: string;
    readonly prompt?: never;
    readonly run?: never;
    readonly target?: never;
}

export type ScheduleDefinition =
    | PromptScheduleDefinition
    | ScriptScheduleDefinition
    | DeclarativeScheduleDefinition;

export const isPromptDefinition = (
    definition: ScheduleDefinition,
): definition is PromptScheduleDefinition =>
    "prompt" in definition && typeof definition.prompt === "string";

export const isScriptDefinition = (
    definition: ScheduleDefinition,
): definition is ScriptScheduleDefinition =>
    "run" in definition && Array.isArray(definition.run);

export const isDeclarativeDefinition = (
    definition: ScheduleDefinition,
): definition is DeclarativeScheduleDefinition =>
    !isPromptDefinition(definition) && !isScriptDefinition(definition);

export const isPureDeclarativeDefinition = (
    definition: ScheduleDefinition,
): definition is DeclarativeScheduleDefinition =>
    isDeclarativeDefinition(definition) && definition.on === undefined;

const TARGET = new RegExp(`^session://(${SESSION_NAME.source.slice(1, -1)})$`, "u");
const PRINCIPAL = new RegExp(
    `^(?:acp://(?!_plurnk$)(?:[A-Za-z0-9._~:|+@-]|%[0-9A-Fa-f]{2})+|session://(${SESSION_NAME.source.slice(1, -1)}))$`,
    "u",
);

export const VENDOR_EXTENSION_PATTERN =
    "^(?:https?://\\S+|urn:[A-Za-z0-9][A-Za-z0-9._:-]*|[a-z0-9]+(?:-[a-z0-9]+)*:[A-Za-z0-9_./-]+)$";

const VENDOR_EXTENSION_PROPERTIES: Readonly<Record<string, JsonSchema>> = Object.freeze({
    [VENDOR_EXTENSION_PATTERN]: Object.freeze({
        type: ["string", "number", "boolean", "object", "array", "null"],
    }),
});

const RULE_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    minLength: 1,
    description: "'manual' (default when omitted; reusable on-demand trigger), 'once' (unscheduled single-shot obligation), 5-field cron expression, RFC 5545 RRULE/DTSTART (including VALUE=DATE or YYYY-MM-DD), or one-shot ISO-8601 timestamp or +duration / PT... offset.",
});

const TARGET_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    pattern: TARGET.source,
    description: "The session:// target in this workspace.",
});

const PRINCIPAL_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    pattern: PRINCIPAL.source,
    description: "Principal URI (acp://<id> or session://<name>).",
});

const PERSONA_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    pattern: SKILL_NAME.source,
    description: "Optional persona applied when auto-creating an absent session.",
});

const TITLE_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    minLength: 1,
    description: "Short obligation title.",
});

const DESCRIPTION_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    description: "Obligation notes or instructions.",
});

const STICKY_SCHEMA: JsonSchema = Object.freeze({
    type: "boolean",
    description: "Whether an unsettled occurrence carries forward past its window (true) instead of advancing to open at the next window (false, default).",
});

const CATCHUP_SCHEMA: JsonSchema = Object.freeze({
    type: "boolean",
    description: "Whether an occurrence missed while the daemon was offline fires once on wake (defaults to true for one-shot and daily/slower rules).",
});

const EPHEMERAL_SCHEMA: JsonSchema = Object.freeze({
    type: "boolean",
    description: "Whether to automatically remove this non-host schedule once it is permanently exhausted and settled done (retaining completed VALUE=DATE items until end-of-day midnight); defaults to false and is forbidden with rule 'manual'.",
});

const TRIGGER_STRING_SCHEMA: JsonSchema = Object.freeze({
    type: "string",
    minLength: 1,
});

const TRIGGER_EVENTS_SCHEMA: JsonSchema = Object.freeze({
    oneOf: [
        TRIGGER_STRING_SCHEMA,
        {
            type: "array",
            minItems: 1,
            items: TRIGGER_STRING_SCHEMA,
        },
    ],
});

const ON_SCHEMA: JsonSchema = Object.freeze({
    $ref: "#/$defs/scheduleTrigger",
    description: "URI event trigger string, array of trigger strings, or { events?, review?, done?, fail?, due? } hook map.",
});

const CORE_TASK_PROPERTIES: Readonly<Record<string, JsonSchema>> = Object.freeze({
    rule: RULE_SCHEMA,
    title: TITLE_SCHEMA,
    description: DESCRIPTION_SCHEMA,
    owner: PRINCIPAL_SCHEMA,
    assignee: PRINCIPAL_SCHEMA,
    sticky: STICKY_SCHEMA,
    catchup: CATCHUP_SCHEMA,
    ephemeral: EPHEMERAL_SCHEMA,
    on: ON_SCHEMA,
});

const SCHEDULED_TOOL_CALL_SCHEMA: JsonSchema = Object.freeze({
    type: "object",
    additionalProperties: false,
    required: ["server", "tool"],
    properties: {
        server: {
            type: "string",
            minLength: 1,
            description: "Target runtime ('plurnk') or enabled MCP server alias.",
        },
        tool: {
            type: "string",
            minLength: 1,
            description: "Tool name on the target server.",
        },
        arguments: {
            type: "object",
            description: "JSON object arguments passed to the tool call.",
        },
        aside: {
            type: "string",
            minLength: 1,
            description: "Optional short label recorded beside the operation.",
        },
    },
});

const SCHEDULE_HOOK_ACTION_SCHEMA: JsonSchema = Object.freeze({
    oneOf: [
        {
            type: "object",
            additionalProperties: false,
            required: ["target", "prompt"],
            properties: {
                target: TARGET_SCHEMA,
                prompt: {
                    type: "string",
                    minLength: 1,
                    description: "Message delivered to the target session when the transition fires.",
                },
                persona: PERSONA_SCHEMA,
            },
        },
        {
            type: "object",
            additionalProperties: false,
            required: ["run"],
            properties: {
                run: {
                    type: "array",
                    minItems: 1,
                    items: SCHEDULED_TOOL_CALL_SCHEMA,
                    description: "Ordered tool calls executed deterministically in _plurnk when the transition fires.",
                },
            },
        },
    ],
});

const SCHEDULE_TRIGGER_SCHEMA: JsonSchema = Object.freeze({
    oneOf: [
        TRIGGER_STRING_SCHEMA,
        {
            type: "array",
            minItems: 1,
            items: TRIGGER_STRING_SCHEMA,
        },
        {
            type: "object",
            additionalProperties: false,
            properties: {
                events: TRIGGER_EVENTS_SCHEMA,
                review: { $ref: "#/$defs/scheduleHookAction" },
                done: { $ref: "#/$defs/scheduleHookAction" },
                fail: { $ref: "#/$defs/scheduleHookAction" },
                due: { $ref: "#/$defs/scheduleHookAction" },
            },
        },
    ],
});

export const DEFINITION_SCHEMA = Object.freeze({
    oneOf: [
        { $ref: "#/$defs/promptSchedule" },
        { $ref: "#/$defs/scriptSchedule" },
        { $ref: "#/$defs/declarativeSchedule" },
    ],
    $defs: {
        scheduleHookAction: SCHEDULE_HOOK_ACTION_SCHEMA,
        scheduleTrigger: SCHEDULE_TRIGGER_SCHEMA,
        promptSchedule: {
            title: "PromptSchedule",
            type: "object",
            additionalProperties: false,
            patternProperties: VENDOR_EXTENSION_PROPERTIES,
            required: ["target", "prompt"],
            properties: {
                ...CORE_TASK_PROPERTIES,
                target: TARGET_SCHEMA,
                prompt: {
                    type: "string",
                    minLength: 1,
                    description: "The message delivered to the target session at each occurrence.",
                },
                persona: PERSONA_SCHEMA,
                outputSchema: {
                    type: "object",
                    additionalProperties: true,
                    description: "Optional JSON Schema 2020-12 contract required on the target session's done response.",
                },
            },
        },
        scriptSchedule: {
            title: "ScriptSchedule",
            type: "object",
            additionalProperties: false,
            patternProperties: VENDOR_EXTENSION_PROPERTIES,
            required: ["run"],
            properties: {
                ...CORE_TASK_PROPERTIES,
                run: {
                    type: "array",
                    minItems: 1,
                    items: SCHEDULED_TOOL_CALL_SCHEMA,
                    description: "Ordered array of { server, tool, arguments?, aside? } calls executed deterministically in _plurnk without model inference.",
                },
                target: TARGET_SCHEMA,
            },
        },
        declarativeSchedule: {
            title: "DeclarativeSchedule",
            type: "object",
            minProperties: 1,
            additionalProperties: false,
            patternProperties: VENDOR_EXTENSION_PROPERTIES,
            dependentSchemas: {
                persona: {
                    required: ["owner"],
                    properties: {
                        owner: TARGET_SCHEMA,
                    },
                },
            },
            properties: {
                ...CORE_TASK_PROPERTIES,
                persona: PERSONA_SCHEMA,
            },
        },
    },
}) satisfies JsonSchema;

export class DefinitionError extends TypeError {
    readonly errors: readonly unknown[];

    constructor(errors: readonly unknown[]) {
        super("The schedule definition does not match its schema.");
        this.name = "DefinitionError";
        this.errors = errors;
    }
}

export const readDefinition = (value: unknown): ScheduleDefinition => {
    const validation = Validator.validateJsonSchemaInstance(DEFINITION_SCHEMA, value);
    if (!validation.valid || !isRecord(value)) throw new DefinitionError(validation.errors);
    const cloned = structuredClone(value);
    if ("outputSchema" in cloned && cloned.outputSchema !== undefined) {
        const checked = Validator.validateOutputSchemaDefinition(cloned.outputSchema);
        if (!checked.ok) {
            throw new DefinitionError([
                {
                    instanceLocation: "#/outputSchema",
                    keyword: "outputSchema",
                    keywordLocation: "#/$defs/promptSchedule/properties/outputSchema",
                    error: checked.detail,
                },
            ]);
        }
    }
    const normalizedRecord: Record<string, unknown> = {
        ...cloned,
        rule: typeof cloned.rule === "string" ? cloned.rule : "manual",
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated against DEFINITION_SCHEMA above
    const normalized = normalizedRecord as unknown as ScheduleDefinition;
    for (const field of ["owner", "assignee"] as const) {
        const uri = normalized[field];
        if (typeof uri === "string" && uri.startsWith("acp://")) {
            const actorId = extractExteriorActorId(uri);
            if (typeof actorId !== "string" || actorId.length === 0 || actorId === "_plurnk") {
                throw new DefinitionError([
                    {
                        instanceLocation: `#/${field}`,
                        keyword: "pattern",
                        keywordLocation: `#/properties/${field}/pattern`,
                        error: `Principal '${uri}' is not a valid exterior actor URI.`,
                    },
                ]);
            }
        }
    }
    if (
        isDeclarativeDefinition(normalized)
        && normalized.persona !== undefined
        && (normalized.owner === undefined || !TARGET.test(normalized.owner))
    ) {
        throw new DefinitionError([
            {
                instanceLocation: "#/persona",
                keyword: "dependentSchemas",
                keywordLocation: "#/$defs/declarativeSchedule/dependentSchemas/persona",
                error: "Declarative obligations only admit 'persona' when 'owner' is a session://<name> target.",
            },
        ]);
    }
    if (normalized.ephemeral === true && normalized.rule === "manual") {
        throw new DefinitionError([
            {
                instanceLocation: "#/ephemeral",
                keyword: "dependentSchemas",
                keywordLocation: "#/properties/ephemeral",
                error: "Ephemeral retirement cannot be combined with reusable rule 'manual'.",
            },
        ]);
    }
    return normalized;
};

export const targetSessionName = (target: string): string => {
    const match = TARGET.exec(target);
    if (match === null) throw new TypeError(`'${target}' is not a session:// target.`);
    return match[1];
};
