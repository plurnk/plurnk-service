// {§mcp-http-server} — Singular `/mcp` `send` tool schema, specialist discovery identity, and `McpServer` registration.

import {
    fromJsonSchema,
    type CallToolResult,
    type JsonSchemaType,
    type JsonSchemaValidator,
    type McpServer,
    type RegisteredTool,
    type ServerContext,
    type jsonSchemaValidator,
} from "@modelcontextprotocol/server";
import {
    SESSION_NAME,
    Validator,
    isRecord,
    type JsonSchema,
} from "@plurnk/plurnk-contracts";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { McpCallerClaims, McpRouteTarget } from "./EventBus.ts";

interface McpServerIdentity {
    readonly serverInfo: {
        readonly name: "plurnk";
        readonly version: string;
        readonly title: string;
        readonly description?: string;
    };
    readonly instructions?: string;
}

export type ToolInvokeCallback = (args: {
    readonly target: McpRouteTarget;
    readonly fallbackClaims: McpCallerClaims;
    readonly toolName: string;
    readonly rawArgs: unknown;
    readonly extra: ServerContext;
}) => Promise<CallToolResult>;

export const plurnkJsonSchemaValidator: jsonSchemaValidator = {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
        return (input: unknown) => {
            const result = Validator.validateJsonSchemaInstance(schema, input);
            if (result.valid) {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- schema validation guarantees input satisfies T
                return { valid: true, data: input as T, errorMessage: undefined };
            }
            const errorMessage =
                result.errors
                    .map((err) => `${err.instanceLocation || "/"}: ${err.error}`)
                    .join("; ") || "Invalid arguments";
            return { valid: false, data: undefined, errorMessage };
        };
    },
};

const plurnkToolOutputSchemaValidator: jsonSchemaValidator = {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
        const validate = plurnkJsonSchemaValidator.getValidator<T>(schema);
        return (input: unknown) => {
            if (
                isRecord(input) &&
                input.delivered === true &&
                typeof input.session === "string" &&
                typeof input.loop === "number"
            ) {
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fire-and-forget reply:false delivery receipt
                return { valid: true, data: input as T, errorMessage: undefined };
            }
            return validate(input);
        };
    },
};

const readDefaultWorkspacePersonaName = async (
    seam: ApplicationPort,
    workspaceId: number,
): Promise<string | null> => {
    try {
        const actions = seam.listModuleActions();
        if (!actions.some((a) => a.name === "workspace.config.list")) {
            return null;
        }
        const raw = await seam.invokeModuleAction(
            "workspace.config.list",
            { query: "PLURNK_PERSONA" },
            { scope: "workspace", workspaceId },
        );
        if (!isRecord(raw) || !Array.isArray(raw.entries)) return null;
        const entry = raw.entries.find(
            (item): item is Record<string, unknown> =>
                isRecord(item) && item.key === "PLURNK_PERSONA",
        );
        const val = typeof entry?.value === "string" ? entry.value.trim() : "";
        return val.length > 0 ? val : null;
    } catch {
        return null;
    }
};

export const resolveMcpServerIdentity = async (
    seam: ApplicationPort,
    target: McpRouteTarget,
    version: string,
): Promise<McpServerIdentity> => {
    if (target.workspaceId === null) {
        const wsName = target.pendingWorkspaceName ?? target.workspaceName;
        const title =
            target.isPinnedSession && target.pinnedSessionName !== undefined
                ? `Plurnk (${wsName}/${target.pinnedSessionName})`
                : wsName !== "default"
                  ? `Plurnk (${wsName})`
                  : "Plurnk";
        return {
            serverInfo: { name: "plurnk", version, title },
        };
    }

    const [workspaces, personas] = await Promise.all([
        seam.listWorkspaces({ archived: false }).catch(() => []),
        typeof seam.listPersonas === "function"
            ? seam.listPersonas({ workspaceId: target.workspaceId }).catch(() => [])
            : Promise.resolve([]),
    ]);
    const ws = workspaces.find((item) => item.id === target.workspaceId);
    const wsName = ws?.name ?? target.workspaceName;

    if (target.isPinnedSession) {
        const pinnedSession =
            target.sessionId !== null
                ? await seam
                      .readSession({
                          workspaceId: target.workspaceId,
                          identity: { id: target.sessionId },
                      })
                      .catch(() => null)
                : target.pinnedSessionName !== undefined
                  ? await seam
                        .readSession({
                            workspaceId: target.workspaceId,
                            identity: { name: target.pinnedSessionName },
                        })
                        .catch(() => null)
                  : null;
        const sessionTitle =
            typeof pinnedSession?.title === "string" && pinnedSession.title.trim().length > 0
                ? pinnedSession.title.trim()
                : null;
        const sessionLabel =
            pinnedSession?.name ?? target.pinnedSessionName ?? "session";
        const personaName =
            (typeof pinnedSession?.persona === "string" && pinnedSession.persona.trim().length > 0
                ? pinnedSession.persona.trim()
                : null) ?? (await readDefaultWorkspacePersonaName(seam, target.workspaceId));
        const persona =
            personaName !== null
                ? personas.find((p) => p.name === personaName)
                : undefined;
        const personaTitle =
            typeof persona?.title === "string" && persona.title.trim().length > 0
                ? persona.title.trim()
                : undefined;
        const personaDescription =
            typeof persona?.description === "string" && persona.description.trim().length > 0
                ? persona.description.trim()
                : undefined;
        const title = sessionTitle ?? personaTitle ?? `Plurnk (${wsName}/${sessionLabel})`;
        const description =
            personaDescription ??
            (sessionTitle !== null ? `${sessionTitle} (${wsName}/${sessionLabel}).` : undefined);
        return {
            serverInfo: {
                name: "plurnk",
                version,
                title,
                ...(description !== undefined ? { description } : {}),
            },
            ...(description !== undefined ? { instructions: description } : {}),
        };
    }

    const personaName = await readDefaultWorkspacePersonaName(seam, target.workspaceId);
    const persona =
        personaName !== null
            ? personas.find((p) => p.name === personaName)
            : undefined;
    const personaTitle =
        typeof persona?.title === "string" && persona.title.trim().length > 0
            ? persona.title.trim()
            : undefined;
    const personaDescription =
        typeof persona?.description === "string" && persona.description.trim().length > 0
            ? persona.description.trim()
            : undefined;
    const projectLabel =
        typeof ws?.projectLabel === "string" && ws.projectLabel.trim().length > 0
            ? ws.projectLabel.trim()
            : undefined;
    const title = personaTitle ?? (wsName !== "default" ? `Plurnk (${wsName})` : "Plurnk");
    const description =
        personaDescription ??
        (projectLabel !== undefined ? `Plurnk workspace '${wsName}' (${projectLabel}).` : undefined);
    return {
        serverInfo: {
            name: "plurnk",
            version,
            title,
            ...(description !== undefined ? { description } : {}),
        },
        ...(description !== undefined ? { instructions: description } : {}),
    };
};

const resolveActivePersonaOutputSchema = async (
    seam: ApplicationPort,
    target: McpRouteTarget,
): Promise<JsonSchema | undefined> => {
    if (target.workspaceId === null || typeof seam.listPersonas !== "function") {
        return undefined;
    }
    const personas = await seam.listPersonas({ workspaceId: target.workspaceId }).catch(() => []);
    if (personas.length === 0) return undefined;

    let personaName: string | null = null;
    if (target.isPinnedSession) {
        const pinnedSession =
            target.sessionId !== null
                ? await seam
                      .readSession({
                          workspaceId: target.workspaceId,
                          identity: { id: target.sessionId },
                      })
                      .catch(() => null)
                : target.pinnedSessionName !== undefined
                  ? await seam
                        .readSession({
                            workspaceId: target.workspaceId,
                            identity: { name: target.pinnedSessionName },
                        })
                        .catch(() => null)
                  : null;
        if (pinnedSession !== null) {
            personaName =
                typeof pinnedSession.persona === "string" && pinnedSession.persona.trim().length > 0
                    ? pinnedSession.persona.trim()
                    : null;
        } else {
            personaName = await readDefaultWorkspacePersonaName(seam, target.workspaceId);
        }
    } else {
        personaName = await readDefaultWorkspacePersonaName(seam, target.workspaceId);
    }

    if (personaName === null) return undefined;
    const persona = personas.find((p) => p.name === personaName);
    if (!isRecord(persona?.outputSchema) || persona.outputSchema.type !== "object") {
        return undefined;
    }
    return persona.outputSchema;
};

export const buildSendToolSchema = (options: {
    readonly isPinnedSession: boolean;
    readonly allowDelegatedActor: boolean;
}): JsonSchema => ({
    type: "object",
    additionalProperties: false,
    required: ["text"],
    properties: {
        text: {
            type: "string",
            description: "Message text delivered to the Plurnk agent session.",
        },
        ...(!options.isPinnedSession
            ? {
                  session: {
                      type: "string",
                      pattern: SESSION_NAME.source,
                      description:
                          "Optional session name to create or continue. Omit to allocate an isolated session.",
                  },
              }
            : {}),
        attachments: {
            type: "array",
            description:
                "Optional attachments: remote skill:// URIs, remote workspace:/// URIs or tracked remote workspace-relative paths, or inline { name, mimeType?, text | blob } items.",
            items: {
                anyOf: [
                    { type: "string", minLength: 1 },
                    {
                        type: "object",
                        additionalProperties: false,
                        required: ["name"],
                        properties: {
                            name: { type: "string", minLength: 1 },
                            mimeType: { type: "string", minLength: 1 },
                            text: { type: "string" },
                            blob: { type: "string" },
                        },
                    },
                ],
            },
        },
        reply: {
            type: "boolean",
            description:
                "Wait for the session's reply (default true). Set false for asynchronous fire-and-forget delivery.",
        },
        outputSchema: {
            type: "object",
            additionalProperties: true,
            description:
                "Optional JSON Schema 2020-12 contract required on the session's done response (projected onto structuredContent when reply is not false).",
        },
        ...(options.allowDelegatedActor
            ? {
                  actor: {
                      anyOf: [
                          { type: "string", minLength: 1 },
                          {
                              type: "object",
                              additionalProperties: false,
                              required: ["id"],
                              properties: {
                                  id: { type: "string", minLength: 1 },
                                  handle: { type: ["string", "null"] },
                                  name: { type: ["string", "null"] },
                              },
                          },
                      ],
                      description:
                          "Delegated exterior actor ID/URI (<id>, mcp://<id>, acp://<id>) or { id, handle?, name? } profile.",
                  },
              }
            : {}),
    },
});

export class CatalogToolCache {
    clear(): void {
        // Stateless singular `send` schema requires no entry cache.
    }

    invalidate(_workspaceId: number, _sessionId: number | null): void {
        // Stateless singular `send` schema requires no entry cache.
    }

    async syncServerTools(args: {
        readonly seam: ApplicationPort;
        readonly server: McpServer;
        readonly getTarget: () => McpRouteTarget;
        readonly fallbackClaims: McpCallerClaims;
        readonly invokeTool: ToolInvokeCallback;
        readonly registry?: Map<string, RegisteredTool>;
    }): Promise<void> {
        const { seam, server, getTarget, fallbackClaims, invokeTool, registry } = args;
        const target = getTarget();
        if (!target.hasSessionAccess) {
            if (registry !== undefined) {
                for (const [name, handle] of [...registry.entries()]) {
                    handle.remove();
                    registry.delete(name);
                }
            }
            return;
        }

        const allowDelegatedActor =
            seam.credentials.face() !== null && fallbackClaims.canDelegateActor === true;
        const schema = buildSendToolSchema({
            isPinnedSession: target.isPinnedSession,
            allowDelegatedActor,
        });
        const inputSchema = fromJsonSchema(schema as JsonSchemaType, plurnkJsonSchemaValidator);
        const personaOutputSchema = await resolveActivePersonaOutputSchema(seam, target);
        const outputSchema =
            personaOutputSchema !== undefined
                ? fromJsonSchema(personaOutputSchema as JsonSchemaType, plurnkToolOutputSchemaValidator)
                : undefined;
        const description = target.isPinnedSession
            ? "Send a message to the remote Plurnk agent session and return its reply."
            : "Send a message to a Plurnk agent session in the remote workspace and return its reply. Omit 'session' to allocate an isolated session, or pass the returned session name on follow-up calls to continue it.";

        if (registry !== undefined) {
            for (const [name, handle] of [...registry.entries()]) {
                if (name !== "send") {
                    handle.remove();
                    registry.delete(name);
                }
            }
        }

        const existing = registry?.get("send");
        if (existing !== undefined) {
            if (existing.outputSchema !== undefined && outputSchema === undefined) {
                existing.remove();
                registry?.delete("send");
            } else {
                existing.update({
                    description,
                    paramsSchema: inputSchema,
                    ...(outputSchema !== undefined ? { outputSchema } : {}),
                    callback: async (rawArgs: unknown, extra: ServerContext) =>
                        invokeTool({
                            target: getTarget(),
                            fallbackClaims,
                            toolName: "send",
                            rawArgs,
                            extra,
                        }),
                });
                return;
            }
        }

        const registered = server.registerTool(
            "send",
            {
                title: "Send Message",
                description,
                inputSchema,
                ...(outputSchema !== undefined ? { outputSchema } : {}),
            },
            async (rawArgs, extra) =>
                invokeTool({
                    target: getTarget(),
                    fallbackClaims,
                    toolName: "send",
                    rawArgs,
                    extra,
                }),
        );
        registry?.set("send", registered);
    }
}
