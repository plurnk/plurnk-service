// {§mcp-module} {§mcp-event-watch} — MCP module action schemas and registrations.
import type { JsonSchema } from "@plurnk/plurnk-contracts";
import type { FunctionalityFamilyHandle, ModuleSetupSeam, WorkspacePaths } from "@plurnk/plurnk-modules";
import type ServerConnection from "./client.ts";
import type * as ClientRuntimeModule from "./client-runtime.ts";
import { workspaceIdentityOf } from "./attachment.ts";
import type { ContinuationHost, ServiceContinuationHost } from "./continuation.ts";
import { executeDeclaredSkillsAction, executeSkillsAction } from "./moduleHelpers.ts";
import {
    serviceSecretsList,
    serviceSecretsSet,
    serviceSecretsUnset,
    workspaceSecretsList,
    workspaceSecretsSet,
    workspaceSecretsUnset,
    type McpSecretsHost,
} from "./secretsActions.ts";

const NONEMPTY_STRING = { type: "string", minLength: 1 } as const;
const OPEN_OBJECT = { type: "object", additionalProperties: true } as const;
export const MCP_DEFINITION = { $ref: "https://schemas.plurnk.xyz/v0/McpServerDefinition.json" } as const;

export const SECRETS_MAP_SCHEMA: JsonSchema = {
    type: "object",
    minProperties: 1,
    additionalProperties: { type: "string" },
};

const SECRET_KEYS_ARRAY_SCHEMA: JsonSchema = {
    type: "array",
    items: NONEMPTY_STRING,
};

const actionInput = (
    properties: Readonly<Record<string, JsonSchema>>,
    required: readonly string[] = [],
): JsonSchema => ({
    type: "object",
    additionalProperties: false,
    properties,
    ...(required.length === 0 ? {} : { required: [...required] }),
});

const DECLARED_SKILLS_OUTPUT: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["skills"],
    properties: {
        skills: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                required: ["alias", "server", "source", "origin", "provenance"],
                properties: {
                    alias: NONEMPTY_STRING,
                    server: NONEMPTY_STRING,
                    source: NONEMPTY_STRING,
                    sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
                    origin: { type: "string", enum: ["host", "service", "workspace", "session"] },
                    provenance: {
                        type: "object",
                        additionalProperties: false,
                        required: ["kind", "source"],
                        properties: {
                            kind: NONEMPTY_STRING,
                            source: NONEMPTY_STRING,
                            reference: NONEMPTY_STRING,
                        },
                    },
                },
            },
        },
    },
};

const EVENTS_WATCH_OUTPUT: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["watching", "target"],
    properties: {
        watching: { type: "boolean" },
        target: NONEMPTY_STRING,
    },
};

export interface McpModuleActionsHost {
    readonly env: NodeJS.ProcessEnv;
    readonly continuation: ContinuationHost;
    readonly serviceContinuation: ServiceContinuationHost;
    readonly secretsHost: McpSecretsHost;
    readonly loadClientRuntime: () => Promise<typeof ClientRuntimeModule>;
    readonly resolveWorkspaceOAuthSubject: (context: { readonly subject?: string }) => string | undefined;
    readonly withServerConnection: <T>(
        workspaceId: number,
        server: string,
        fn: (connection: ServerConnection) => Promise<T>,
    ) => Promise<T>;
    readonly workspacePaths: (workspaceId: number) => Promise<WorkspacePaths>;
    readonly handleOrThrow: () => FunctionalityFamilyHandle;
    readonly watchEvents: (workspaceId: number, params: unknown) => Promise<{ readonly watching: boolean; readonly target: string }>;
}

export const registerMcpModuleActions = (
    registerModuleAction: ModuleSetupSeam["registerModuleAction"],
    host: McpModuleActionsHost,
): void => {
    registerModuleAction({
        name: "service.mcp.oauth.begin",
        scope: "daemon",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, redirectUrl: NONEMPTY_STRING }, ["alias", "redirectUrl"]),
        outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthBeginResult.json" },
        handler: async (params, context) => {
            if (context.scope !== "daemon") throw new Error("service.mcp.oauth.begin requires a daemon-scoped context.");
            return (await host.loadClientRuntime()).beginServiceOAuth(host.serviceContinuation, params);
        },
    });
    registerModuleAction({
        name: "service.mcp.oauth.complete",
        scope: "daemon",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, callbackUrl: NONEMPTY_STRING }, ["alias", "callbackUrl"]),
        outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthCompletionResult.json" },
        handler: async (params, context) => {
            if (context.scope !== "daemon") throw new Error("service.mcp.oauth.complete requires a daemon-scoped context.");
            return (await host.loadClientRuntime()).completeServiceOAuth(host.serviceContinuation, params);
        },
    });
    registerModuleAction({
        name: "workspace.mcp.oauth.begin",
        scope: "workspace",
        residency: "required",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, redirectUrl: NONEMPTY_STRING }, ["alias", "redirectUrl"]),
        outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthBeginResult.json" },
        handler: async (params, context) =>
            (await host.loadClientRuntime()).beginOAuth(
                host.continuation,
                workspaceIdentityOf(context),
                params,
                host.resolveWorkspaceOAuthSubject(context),
            ),
    });
    registerModuleAction({
        name: "workspace.mcp.oauth.complete",
        scope: "workspace",
        residency: "required",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, callbackUrl: NONEMPTY_STRING }, ["alias", "callbackUrl"]),
        outputSchema: { $ref: "https://schemas.plurnk.xyz/v0/McpOAuthCompletionResult.json" },
        handler: async (params, context) =>
            (await host.loadClientRuntime()).completeOAuth(
                host.continuation,
                workspaceIdentityOf(context),
                params,
                host.resolveWorkspaceOAuthSubject(context),
            ),
    });
    registerModuleAction({
        name: "workspace.mcp.complete",
        scope: "workspace",
        residency: "required",
        inputSchema: actionInput({
            server: NONEMPTY_STRING,
            ref: OPEN_OBJECT,
            argument: OPEN_OBJECT,
            context: OPEN_OBJECT,
        }, ["server", "ref", "argument"]),
        outputSchema: OPEN_OBJECT,
        handler: async (params, context) =>
            (await host.loadClientRuntime()).completePromptOrResource(
                host.continuation,
                workspaceIdentityOf(context).workspaceId,
                params,
            ),
    });
    registerModuleAction({
        name: "workspace.mcp.skills",
        scope: "workspace",
        residency: "none",
        inputSchema: actionInput({
            server: NONEMPTY_STRING,
            skill: NONEMPTY_STRING,
            includeFiles: { type: "boolean" },
            includeManifest: { type: "boolean" },
            readPath: NONEMPTY_STRING,
            verify: { type: "boolean" },
        }, ["server"]),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => executeSkillsAction({
            workspaceId: workspaceIdentityOf(context).workspaceId,
            params,
            withServerConnection: host.withServerConnection,
            loadClientRuntime: host.loadClientRuntime,
        }),
    });
    // {§mcp-declarative-skills}
    registerModuleAction({
        name: "workspace.mcp.declaredSkills",
        scope: "workspace",
        residency: "none",
        inputSchema: actionInput({}),
        outputSchema: DECLARED_SKILLS_OUTPUT,
        handler: (params, context) => executeDeclaredSkillsAction({
            workspaceId: workspaceIdentityOf(context).workspaceId,
            params,
            env: host.env,
            workspacePaths: host.workspacePaths,
            invokeList: (identity) => host.handleOrThrow().invoke("list", {}, identity),
        }),
    });
    // {§mcp-event-watch}
    registerModuleAction({
        name: "workspace.mcp.events.watch",
        scope: "workspace",
        residency: "required",
        inputSchema: actionInput({
            server: NONEMPTY_STRING,
            event: NONEMPTY_STRING,
            query: OPEN_OBJECT,
            unwatch: { type: "boolean" },
        }, ["server", "event"]),
        outputSchema: EVENTS_WATCH_OUTPUT,
        handler: (params, context) => host.watchEvents(workspaceIdentityOf(context).workspaceId, params),
    });
    registerModuleAction({
        name: "service.mcp.secrets.list",
        scope: "daemon",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING }),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => {
            if (context.scope !== "daemon") throw new Error("service.mcp.secrets.list requires a daemon-scoped context.");
            return serviceSecretsList(host.secretsHost, params);
        },
    });
    registerModuleAction({
        name: "service.mcp.secrets.set",
        scope: "daemon",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, secrets: SECRETS_MAP_SCHEMA }, ["alias", "secrets"]),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => {
            if (context.scope !== "daemon") throw new Error("service.mcp.secrets.set requires a daemon-scoped context.");
            return serviceSecretsSet(host.secretsHost, params);
        },
    });
    registerModuleAction({
        name: "service.mcp.secrets.unset",
        scope: "daemon",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, keys: SECRET_KEYS_ARRAY_SCHEMA }, ["alias"]),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => {
            if (context.scope !== "daemon") throw new Error("service.mcp.secrets.unset requires a daemon-scoped context.");
            return serviceSecretsUnset(host.secretsHost, params);
        },
    });
    registerModuleAction({
        name: "workspace.mcp.secrets.list",
        scope: "workspace",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING }),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => workspaceSecretsList(host.secretsHost, workspaceIdentityOf(context).workspaceId, params),
    });
    registerModuleAction({
        name: "workspace.mcp.secrets.set",
        scope: "workspace",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, secrets: SECRETS_MAP_SCHEMA }, ["alias", "secrets"]),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => workspaceSecretsSet(host.secretsHost, workspaceIdentityOf(context).workspaceId, params),
    });
    registerModuleAction({
        name: "workspace.mcp.secrets.unset",
        scope: "workspace",
        residency: "none",
        inputSchema: actionInput({ alias: NONEMPTY_STRING, keys: SECRET_KEYS_ARRAY_SCHEMA }, ["alias"]),
        outputSchema: OPEN_OBJECT,
        handler: (params, context) => workspaceSecretsUnset(host.secretsHost, workspaceIdentityOf(context).workspaceId, params),
    });
};
