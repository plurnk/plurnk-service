// {§acp-action-binding} {§acp-daemon-client} Built-in `_plurnk/action` JSON Schemas and discovery projection.

import { Validator, type AcpDiscovery } from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";

export const TARGET_PROPS = {
    workspace: { type: "string" },
    workspaceId: { type: "integer" },
    session: { type: "string" },
    sessionId: { type: ["string", "integer"] },
    cwd: { type: "string" },
    projectRoot: { type: ["string", "null"] },
} as const;

const FILE_REVISION_INPUT_SCHEMA = {
    $ref: "https://schemas.plurnk.xyz/v0/WorkspaceFileRevision.json",
} as const;

export const formatParameterRejection = (
    kind: string,
    errors: ReadonlyArray<{ readonly instanceLocation?: string; readonly error?: string }>,
): string => {
    const detail = Validator.formatLeafError(errors);
    return detail === null ? `Action '${kind}' rejected parameters.` : `Action '${kind}' rejected parameters. ${detail}`;
};

const EMPTY_OBJECT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    properties: {},
} as const;

export const BUILTIN_ACTIONS: Readonly<
    Record<
        string,
        {
            readonly scope: "daemon" | "workspace" | "session";
            readonly inputSchema: Record<string, unknown>;
            readonly outputSchema: Record<string, unknown>;
        }
    >
> = {
    ping: {
        scope: "daemon",
        inputSchema: EMPTY_OBJECT_SCHEMA,
        outputSchema: EMPTY_OBJECT_SCHEMA,
    },
    discover: {
        scope: "daemon",
        inputSchema: EMPTY_OBJECT_SCHEMA,
        outputSchema: {
            type: "object",
            required: ["schemaVersion", "actions", "display"],
            additionalProperties: false,
            properties: {
                schemaVersion: { type: "integer", const: 1 },
                actions: { type: "object" },
                display: { type: "array" },
            },
        },
    },
    "models.list": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer", minimum: 1 },
                workspace: { type: "string", minLength: 1 },
                search: { type: "string" },
                provider: { type: "string" },
                availability: { enum: ["configured", "all"] },
                all: { type: "boolean" },
                minInputPer1M: { type: "number", minimum: 0 },
                maxInputPer1M: { type: "number", minimum: 0 },
                sort: { enum: ["selector", "cost-asc", "cost-desc", "context-desc"] },
                offset: { type: "integer", minimum: 0 },
                limit: { type: "integer", minimum: 1, maximum: 100 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["total", "offset", "items"],
            additionalProperties: false,
            properties: {
                total: { type: "integer" },
                offset: { type: "integer" },
                nextOffset: { type: "integer" },
                providers: { type: "array", items: { type: "string" } },
                items: { type: "array" },
            },
        },
    },
    "models.providers": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer", minimum: 1 },
                workspace: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ModelProvidersResult.json",
        },
    },
    "service.update": {
        scope: "daemon",
        inputSchema: EMPTY_OBJECT_SCHEMA,
        outputSchema: {
            type: "object",
            required: ["catalog", "service"],
            additionalProperties: false,
            properties: {
                catalog: { type: "object" },
                service: { type: "object" },
            },
        },
    },
    "service.quiescence": {
        scope: "daemon",
        inputSchema: EMPTY_OBJECT_SCHEMA,
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ServiceQuiescence.json",
        },
    },
    "service.storage.status": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer", minimum: 1 },
                workspace: { type: "string" },
                refresh: { type: "boolean" },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ServiceStorageStatus.json",
        },
    },
    "service.storage.reclaim": {
        scope: "daemon",
        inputSchema: EMPTY_OBJECT_SCHEMA,
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ServiceStorageReclaimResult.json",
        },
    },
    "service.usage.status": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer", minimum: 1 },
                workspace: { type: "string" },
                days: { type: "integer", minimum: 1, maximum: 366 },
                timeZone: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ServiceUsageStatus.json",
        },
    },
    "workspace.create": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                name: { type: "string" },
                projectRoot: { type: ["string", "null"] },
                config: {
                    type: "object",
                    additionalProperties: {
                        anyOf: [
                            { type: "string" },
                            {
                                type: "object",
                                required: ["value"],
                                additionalProperties: false,
                                properties: {
                                    value: { type: "string" },
                                    secret: { type: "boolean" },
                                },
                            },
                        ],
                    },
                },
                client: { type: "string" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["workspaceId", "workspaceName"],
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer" },
                workspaceName: { type: "string" },
                projectRoot: { type: ["string", "null"] },
                projectLabel: { type: ["string", "null"] },
            },
        },
    },
    "workspace.attach": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                id: { type: "integer" },
                workspaceId: { type: "integer" },
                name: { type: "string" },
                projectRoot: { type: "string" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["workspaceId", "workspaceName"],
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer" },
                workspaceName: { type: "string" },
                projectRoot: { type: ["string", "null"] },
                projectLabel: { type: ["string", "null"] },
            },
        },
    },
    "workspace.list": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                archived: { type: "boolean" },
                includeArchived: { type: "boolean" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["workspaces"],
            additionalProperties: false,
            properties: {
                workspaces: { type: "array" },
            },
        },
    },
    "workspace.sessions": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                archived: { type: "boolean" },
                includeArchived: { type: "boolean" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["sessions"],
            additionalProperties: false,
            properties: {
                sessions: { type: "array" },
            },
        },
    },
    "workspace.rename": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                from: { type: "string" },
                name: { type: "string" },
                to: { type: "string" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["id", "name"],
            additionalProperties: false,
            properties: {
                id: { type: "integer" },
                name: { type: "string" },
            },
        },
    },
    "workspace.archive": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                archived: { type: "boolean" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["id", "archivedAt"],
            additionalProperties: false,
            properties: {
                id: { type: "integer" },
                archivedAt: { type: ["string", "null"] },
            },
        },
    },
    "workspace.delete": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                deleteFiles: { type: "boolean" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["id", "name", "deletedFiles", "reclaimedBytes"],
            additionalProperties: false,
            properties: {
                id: { type: "integer" },
                name: { type: "string" },
                deletedFiles: { type: "boolean" },
                reclaimedBytes: { type: "integer", minimum: 0 },
            },
        },
    },
    "workspace.share": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                folder: { type: "string" },
                format: { enum: ["sqlite", "digest-tar", "digest", "atif"] },
            },
        },
        outputSchema: {
            type: "object",
            required: ["folder"],
            additionalProperties: true,
            properties: {
                folder: { type: "string" },
            },
        },
    },
    "workspace.files.list": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                prefix: { type: "string" },
                query: { type: "string" },
                offset: { type: "integer", minimum: 0 },
                limit: { type: "integer", minimum: 1, maximum: 1000 },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/WorkspaceFilesListResult.json",
        },
    },
    "workspace.files.read": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["path"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                path: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/WorkspaceFileReadResult.json",
        },
    },
    "workspace.files.write": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["path"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                path: { type: "string", minLength: 1 },
                content: { type: "string" },
                directory: { type: "boolean" },
                expectedRevision: FILE_REVISION_INPUT_SCHEMA,
                createOnly: { type: "boolean" },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/WorkspaceFileWriteResult.json",
        },
    },
    "workspace.files.move": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["from", "to"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                from: { type: "string", minLength: 1 },
                to: { type: "string", minLength: 1 },
                expectedRevision: FILE_REVISION_INPUT_SCHEMA,
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/WorkspaceFileMoveResult.json",
        },
    },
    "workspace.files.delete": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["path"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                path: { type: "string", minLength: 1 },
                expectedRevision: FILE_REVISION_INPUT_SCHEMA,
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/WorkspaceFileDeleteResult.json",
        },
    },
    "workspace.prompts": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                limit: { type: "integer", minimum: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["prompts"],
            additionalProperties: false,
            properties: {
                prompts: { type: "array", items: { type: "string" } },
            },
        },
    },
    "workspace.actors.list": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                includeInactive: { type: "boolean" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["policy", "actors"],
            additionalProperties: false,
            properties: {
                policy: { enum: ["open", "closed"] },
                actors: { type: "array", items: { type: "object" } },
            },
        },
    },
    "workspace.personas.profiles": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
            },
        },
        outputSchema: {
            type: "object",
            required: ["personas"],
            additionalProperties: false,
            properties: {
                personas: { type: "array", items: { type: "object" } },
            },
        },
    },
    "workspace.actors.set": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["actor"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                actor: { type: "object" },
                merge: { type: "boolean" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["actor"],
            additionalProperties: false,
            properties: {
                actor: { type: "object" },
            },
        },
    },
    "workspace.actors.remove": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["id"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                id: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["id", "removed"],
            additionalProperties: false,
            properties: {
                id: { type: "string", minLength: 1 },
                removed: { type: "boolean" },
            },
        },
    },
    "session.capability.attenuate": {
        scope: "session",
        inputSchema: {
            type: "object",
            required: ["scopes"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                scopes: {
                    type: "array",
                    items: { type: "string" },
                },
            },
        },
        outputSchema: {
            type: "object",
            required: ["workspaceId", "sessionId", "capabilityScope"],
            additionalProperties: false,
            properties: {
                workspaceId: { type: "integer", minimum: 1 },
                sessionId: { type: "integer", minimum: 1 },
                capabilityScope: {
                    type: ["array", "null"],
                    items: { type: "string" },
                },
            },
        },
    },
    "session.loops": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                loopSeq: { type: "integer", minimum: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["items"],
            additionalProperties: false,
            properties: {
                items: { type: "array" },
                updates: { type: "array" },
            },
        },
    },
    "log.read": {
        scope: "session",
        inputSchema: {
            type: "object",
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                loopId: { type: "integer" },
                turnId: { type: "integer" },
                sinceId: { type: "integer" },
                beforeId: { type: "integer" },
                limit: { type: "integer", minimum: 1 },
                loopSeq: { type: "integer", minimum: 1 },
                beforeLoopSeq: { type: "integer", minimum: 1 },
                afterLoopSeq: { type: "integer", minimum: 1 },
                lastLoops: { type: "integer", minimum: 1 },
                turnSeq: { type: "integer", minimum: 1 },
                sequence: { type: "integer", minimum: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["entries"],
            additionalProperties: false,
            properties: {
                entries: { type: "array" },
            },
        },
    },
    "entry.read": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["target"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                target: { type: "string" },
                channel: { type: "string" },
                offset: { type: "integer", minimum: 0 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["status"],
            additionalProperties: true,
            properties: {
                status: { type: "integer" },
                entry: { type: "object" },
            },
        },
    },
    "entry.write": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["target", "content"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                target: { type: "string", minLength: 1 },
                content: { type: "string" },
                mimetype: { type: "string", minLength: 1 },
                encoding: { type: "string", enum: ["utf8", "base64"] },
                mode: { type: "string", enum: ["replace", "append"] },
                expectedRevision: { type: ["string", "null"], minLength: 1 },
                createOnly: { type: "boolean" },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ClientEntryWriteResult.json",
        },
    },
    "entry.delete": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["target"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                target: { type: "string", minLength: 1 },
                channel: { type: "string", minLength: 1 },
                expectedRevision: { type: ["string", "null"], minLength: 1 },
            },
        },
        outputSchema: {
            $ref: "https://schemas.plurnk.xyz/v0/ClientEntryDeleteResult.json",
        },
    },
    "entry.find": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["path"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                path: { type: "string", minLength: 1 },
                pattern: { type: "string" },
                limit: { type: "integer", minimum: 1, maximum: 1000 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["total", "truncated", "items"],
            additionalProperties: false,
            properties: {
                total: { type: "integer", minimum: 0 },
                truncated: { type: "boolean" },
                items: { type: "array", items: { type: "object" } },
            },
        },
    },
    "stream.append": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["target", "content"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                target: { type: "string", minLength: 1 },
                content: { type: "string" },
                mimetype: { type: "string", minLength: 1 },
                mode: { type: "string", enum: ["append", "replace"] },
            },
        },
        outputSchema: {
            type: "object",
            required: ["entryId", "target", "channel", "mimetype", "state", "firstLine", "lines", "retainedBytes", "created"],
            additionalProperties: false,
            properties: {
                entryId: { type: "integer", minimum: 1 },
                target: { type: "string", minLength: 1 },
                channel: { type: "string", minLength: 1 },
                mimetype: { type: "string", minLength: 1 },
                state: { type: "string", enum: ["passive", "closed"] },
                firstLine: { type: "integer", minimum: 1 },
                lines: { type: "integer", minimum: 0 },
                retainedBytes: { type: "integer", minimum: 0 },
                created: { type: "boolean" },
            },
        },
    },
    "stream.close": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["target"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                target: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["entryId", "target", "channel", "mimetype", "state", "firstLine", "lines", "retainedBytes", "created"],
            additionalProperties: false,
            properties: {
                entryId: { type: "integer", minimum: 1 },
                target: { type: "string", minLength: 1 },
                channel: { type: "string", minLength: 1 },
                mimetype: { type: "string", minLength: 1 },
                state: { type: "string", enum: ["passive", "closed"] },
                firstLine: { type: "integer", minimum: 1 },
                lines: { type: "integer", minimum: 0 },
                retainedBytes: { type: "integer", minimum: 0 },
                created: { type: "boolean" },
            },
        },
    },
    "session.reference.bind": {
        scope: "session",
        inputSchema: {
            type: "object",
            required: ["reference"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: [
                "namespace",
                "reference",
                "workspaceId",
                "workspaceName",
                "sessionId",
                "sessionName",
                "canonicalSessionId",
            ],
            additionalProperties: false,
            properties: {
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
                workspaceId: { type: "integer", minimum: 1 },
                workspaceName: { type: "string", minLength: 1 },
                sessionId: { type: "integer", minimum: 1 },
                sessionName: { type: "string", minLength: 1 },
                canonicalSessionId: { type: "string", minLength: 1 },
            },
        },
    },
    "session.reference.read": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            required: ["reference"],
            additionalProperties: false,
            properties: {
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            type: ["object", "null"],
        },
    },
    "session.reference.ensure": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            required: ["reference"],
            additionalProperties: false,
            properties: {
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: [
                "namespace",
                "reference",
                "workspaceId",
                "workspaceName",
                "sessionId",
                "sessionName",
                "canonicalSessionId",
            ],
            additionalProperties: false,
            properties: {
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
                workspaceId: { type: "integer", minimum: 1 },
                workspaceName: { type: "string", minLength: 1 },
                sessionId: { type: "integer", minimum: 1 },
                sessionName: { type: "string", minLength: 1 },
                canonicalSessionId: { type: "string", minLength: 1 },
            },
        },
    },
    "session.reference.unbind": {
        scope: "daemon",
        inputSchema: {
            type: "object",
            required: ["reference"],
            additionalProperties: false,
            properties: {
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
            },
        },
        outputSchema: {
            type: "object",
            required: ["namespace", "reference", "unbound"],
            additionalProperties: false,
            properties: {
                namespace: { type: "string", minLength: 1 },
                reference: { type: "string", minLength: 1 },
                unbound: { type: "boolean" },
            },
        },
    },
    "op.exec": {
        scope: "workspace",
        inputSchema: {
            type: "object",
            required: ["text"],
            additionalProperties: false,
            properties: {
                ...TARGET_PROPS,
                text: { type: "string" },
            },
        },
        outputSchema: {
            type: "object",
            required: ["results"],
            additionalProperties: false,
            properties: {
                results: { type: "array" },
            },
        },
    },
};

export const buildDiscovery = async (seam: ApplicationPort): Promise<AcpDiscovery> => {
    const display = (await seam.listClientDisplayCapabilities?.()) ?? [];
    const moduleActions = seam.listModuleActions?.() ?? [];
    const actions: Record<
        string,
        {
            readonly scope: "daemon" | "workspace" | "session";
            readonly inputSchema: Record<string, unknown>;
            readonly outputSchema: Record<string, unknown>;
        }
    > = { ...BUILTIN_ACTIONS };
    for (const act of moduleActions) {
        actions[act.name] = {
            scope: act.scope,
            inputSchema: act.inputSchema,
            outputSchema: act.outputSchema,
        };
    }
    return {
        schemaVersion: 1,
        actions,
        display,
    };
};
