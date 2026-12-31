// {§acp-actor-directory} {§acp-http-authorization} Additive RFC 7644 SCIM 2.0 Core User HTTP routes
// mounted at `/acp/<workspaceSpecifier>/scim/v2/Users` and `/acp/<workspaceSpecifier>/scim/v2/Users/<id>`.

import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
    Problems,
    SCIM_CORE_USER_SCHEMA,
    createInsufficientScopeRefusal,
    hasWorkspaceParticipantAccess,
    isDefaultExteriorActor,
    isRecord,
    isWorkspaceActorOnlyPrincipal,
    isWorkspaceFullAuthority,
    type BearerAdmission,
    type ProblemDetails,
    type ScimUser,
    type WorkspaceScopeTarget,
    type evaluatePrincipalCapabilities,
} from "@plurnk/plurnk-contracts";
import { readIncomingMessageBody, type ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { ActorDirectory } from "./actors.ts";
import { resolveCallerIdentity } from "./sessions.ts";
import { httpProblem, writeHttpProblem } from "./transport.ts";

const SCIM_LIST_RESPONSE_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse" as const;
const SCIM_PATCH_OP_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp" as const;
export const SCIM_MEDIA_TYPE = "application/scim+json; charset=utf-8" as const;

const isScimExtensionKey = (key: string): boolean => {
    const colon = key.indexOf(":");
    return colon > 0 && key !== SCIM_CORE_USER_SCHEMA && /^[a-z][a-z0-9+.-]*:\S+$/iu.test(key);
};

const matchesIfNoneMatch = (
    rawHeader: string | readonly string[] | undefined,
    revision: string,
): boolean => {
    const combined = Array.isArray(rawHeader)
        ? rawHeader.join(",")
        : typeof rawHeader === "string"
          ? rawHeader
          : "";
    const trimmed = combined.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "*") return true;
    const expected = revision.toLowerCase();
    for (const token of trimmed.split(",")) {
        const part = token.trim();
        if (part === "*") return true;
        const stripped = part.startsWith("W/") ? part.slice(2).trim() : part;
        const m = /^"([^"]+)"$/u.exec(stripped);
        if (m !== null && (m[1] ?? "").toLowerCase() === expected) {
            return true;
        }
    }
    return false;
};

const scimUserLocation = (publicOrigin: string, workspaceId: number, actorId: string): string =>
    `${publicOrigin}/acp/${workspaceId}/scim/v2/Users/${encodeURIComponent(actorId)}`;

const withScimLocation = (user: ScimUser, publicOrigin: string, workspaceId: number): ScimUser => {
    const location = user.meta?.location ?? scimUserLocation(publicOrigin, workspaceId, user.id);
    const now = new Date().toISOString();
    return {
        ...user,
        meta: {
            resourceType: "User",
            created: user.meta?.created ?? now,
            lastModified: user.meta?.lastModified ?? now,
            location,
            ...(user.meta?.version !== undefined ? { version: user.meta.version } : {}),
        },
    };
};

const validateScimRequestContentType = (
    req: IncomingMessage,
): { readonly ok: true } | { readonly ok: false; readonly problem: ProblemDetails } => {
    const raw = req.headers["content-type"];
    const first = Array.isArray(raw) ? raw[0] : raw;
    if (first === undefined || first.trim().length === 0) {
        return { ok: true };
    }
    const essence = (first.split(";", 1)[0] ?? "").trim().toLowerCase();
    if (essence === "application/scim+json" || essence === "application/json") {
        return { ok: true };
    }
    return {
        ok: false,
        problem: httpProblem(
            "unsupported-media-type",
            415,
            `Unsupported SCIM Content-Type '${essence}'; expected 'application/scim+json' or 'application/json'.`,
            { stage: "validation", retryable: false },
        ),
    };
};

const applyDottedOperation = (
    container: Record<string, unknown>,
    op: "add" | "replace" | "remove",
    rawSubPath: string,
    value: unknown,
): { readonly ok: true } | { readonly ok: false; readonly detail: string } => {
    const filterMatch = /^([A-Za-z][A-Za-z0-9]*)\[([A-Za-z][A-Za-z0-9]*)\s+eq\s+"([^"]*)"\](?:\.([A-Za-z][A-Za-z0-9]*))?$/iu.exec(
        rawSubPath.trim(),
    );
    if (filterMatch !== null) {
        const listAttr = filterMatch[1] ?? "";
        const filterField = filterMatch[2] ?? "";
        const filterVal = filterMatch[3] ?? "";
        const leafAttr = filterMatch[4];
        const current = container[listAttr];
        const list = Array.isArray(current) ? [...current] : [];
        const matchesFilterEntry = (entry: unknown): entry is Record<string, unknown> =>
            isRecord(entry) && typeof entry[filterField] === "string" && entry[filterField] === filterVal;
        if (op === "remove") {
            if (leafAttr === undefined) {
                const filtered = list.filter((entry) => !matchesFilterEntry(entry));
                if (filtered.length === 0) {
                    delete container[listAttr];
                } else {
                    container[listAttr] = filtered;
                }
            } else {
                container[listAttr] = list.map((entry) => {
                    if (!matchesFilterEntry(entry)) return entry;
                    const copy: Record<string, unknown> = { ...entry };
                    delete copy[leafAttr];
                    return copy;
                });
            }
            return { ok: true };
        }
        let matched = false;
        const nextList = list.map((entry) => {
            if (!matchesFilterEntry(entry)) return entry;
            matched = true;
            if (leafAttr !== undefined) {
                return { ...entry, [leafAttr]: value };
            }
            return isRecord(value) ? { ...entry, ...value } : entry;
        });
        if (!matched && op === "add") {
            if (leafAttr !== undefined) {
                nextList.push({ [filterField]: filterVal, [leafAttr]: value });
            } else if (isRecord(value)) {
                nextList.push({ [filterField]: filterVal, ...value });
            }
        }
        container[listAttr] = nextList;
        return { ok: true };
    }

    const parts = rawSubPath
        .split(".")
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
    if (parts.length === 0 || parts.length > 2) {
        return { ok: false, detail: `Unsupported SCIM PatchOp path '${rawSubPath}'.` };
    }
    const rootKey = parts[0] ?? "";
    if (rootKey === "id" || rootKey === "schemas" || rootKey === "meta") {
        return { ok: false, detail: `SCIM User attribute '${rootKey}' cannot be mutated via PATCH.` };
    }
    const prevRoot = container[rootKey];
    if (parts.length === 1) {
        if (op === "remove") {
            delete container[rootKey];
            return { ok: true };
        }
        if (op === "add" && Array.isArray(prevRoot) && Array.isArray(value)) {
            container[rootKey] = [...prevRoot, ...value];
            return { ok: true };
        }
        if (op === "add" && isRecord(prevRoot) && isRecord(value)) {
            container[rootKey] = { ...prevRoot, ...value };
            return { ok: true };
        }
        container[rootKey] = value;
        return { ok: true };
    }

    const subKey = parts[1] ?? "";
    if (op === "remove") {
        if (isRecord(prevRoot)) {
            const nextSub: Record<string, unknown> = { ...prevRoot };
            delete nextSub[subKey];
            if (Object.keys(nextSub).length === 0) {
                delete container[rootKey];
            } else {
                container[rootKey] = nextSub;
            }
        }
        return { ok: true };
    }
    const existingObj: Record<string, unknown> = isRecord(prevRoot) ? { ...prevRoot } : {};
    existingObj[subKey] = value;
    container[rootKey] = existingObj;
    return { ok: true };
};

const applyScimPatchOperations = (
    existing: ScimUser,
    actorId: string,
    body: Record<string, unknown>,
): { readonly ok: true; readonly candidate: Record<string, unknown> } | { readonly ok: false; readonly detail: string } => {
    if (body.schemas !== undefined) {
        if (
            !Array.isArray(body.schemas) ||
            body.schemas.length === 0 ||
            !body.schemas.every(
                (s) => typeof s === "string" && s.toLowerCase() === SCIM_PATCH_OP_SCHEMA.toLowerCase(),
            )
        ) {
            return {
                ok: false,
                detail: `SCIM PatchOp 'schemas' must equal ['${SCIM_PATCH_OP_SCHEMA}'].`,
            };
        }
    }
    if (!Array.isArray(body.Operations) || body.Operations.length === 0) {
        return {
            ok: false,
            detail: "SCIM PatchOp requires a non-empty 'Operations' array.",
        };
    }

    const working: Record<string, unknown> = { ...existing };
    delete working.schemas;
    delete working.meta;

    for (let i = 0; i < body.Operations.length; i += 1) {
        const rawOp = body.Operations[i];
        if (!isRecord(rawOp) || typeof rawOp.op !== "string") {
            return { ok: false, detail: `SCIM PatchOp 'Operations[${i}].op' must be a string.` };
        }
        const opLower = rawOp.op.trim().toLowerCase();
        if (opLower !== "add" && opLower !== "replace" && opLower !== "remove") {
            return {
                ok: false,
                detail: `SCIM PatchOp 'Operations[${i}].op' must be 'add', 'replace', or 'remove'.`,
            };
        }
        const rawPath = typeof rawOp.path === "string" ? rawOp.path.trim() : "";
        if (rawOp.path !== undefined && typeof rawOp.path !== "string") {
            return { ok: false, detail: `SCIM PatchOp 'Operations[${i}].path' must be a string when provided.` };
        }

        if (rawPath.length === 0) {
            if (opLower === "remove") {
                return { ok: false, detail: `SCIM PatchOp 'Operations[${i}]' with op 'remove' requires a 'path'.` };
            }
            if (!isRecord(rawOp.value)) {
                return {
                    ok: false,
                    detail: `SCIM PatchOp 'Operations[${i}].value' must be an object when 'path' is omitted.`,
                };
            }
            for (const [k, v] of Object.entries(rawOp.value)) {
                if (k === "schemas" || k === "meta") continue;
                if (k === "id") {
                    if (typeof v !== "string" || v.trim() !== actorId) {
                        return { ok: false, detail: "SCIM User attribute 'id' is immutable." };
                    }
                    continue;
                }
                if (isScimExtensionKey(k)) {
                    const prevExt = working[k];
                    if (v === null) {
                        delete working[k];
                    } else if (opLower === "add" && isRecord(prevExt) && isRecord(v)) {
                        working[k] = { ...prevExt, ...v };
                    } else {
                        working[k] = v;
                    }
                    continue;
                }
                const applied = applyDottedOperation(working, opLower, k, v);
                if (!applied.ok) return applied;
            }
            continue;
        }

        const corePrefix = `${SCIM_CORE_USER_SCHEMA}:`;
        const strippedCore = rawPath.toLowerCase().startsWith(corePrefix.toLowerCase())
            ? rawPath.slice(corePrefix.length)
            : rawPath;

        if (isScimExtensionKey(strippedCore)) {
            let matchedExtUri: string | null = null;
            let extSubPath = "";
            for (const existingKey of Object.keys(working)) {
                if (isScimExtensionKey(existingKey)) {
                    if (strippedCore === existingKey) {
                        matchedExtUri = existingKey;
                        extSubPath = "";
                        break;
                    }
                    if (strippedCore.startsWith(`${existingKey}:`)) {
                        matchedExtUri = existingKey;
                        extSubPath = strippedCore.slice(existingKey.length + 1);
                        break;
                    }
                }
            }
            if (matchedExtUri === null) {
                const lastColon = strippedCore.lastIndexOf(":");
                const candidateExt = lastColon > 0 ? strippedCore.slice(0, lastColon) : "";
                const candidateTail = lastColon > 0 ? strippedCore.slice(lastColon + 1) : "";
                if (
                    isScimExtensionKey(candidateExt) &&
                    /^[A-Za-z][A-Za-z0-9_.]*$/u.test(candidateTail) &&
                    !isRecord(rawOp.value)
                ) {
                    matchedExtUri = candidateExt;
                    extSubPath = candidateTail;
                } else {
                    matchedExtUri = strippedCore;
                    extSubPath = "";
                }
            }
            const prevExt = working[matchedExtUri];
            const opValue = rawOp.value;
            if (extSubPath.length === 0) {
                if (opLower === "remove") {
                    delete working[matchedExtUri];
                } else if (!isRecord(opValue)) {
                    return {
                        ok: false,
                        detail: `SCIM extension '${matchedExtUri}' value must be a JSON object.`,
                    };
                } else if (opLower === "add" && isRecord(prevExt)) {
                    working[matchedExtUri] = { ...prevExt, ...opValue };
                } else {
                    working[matchedExtUri] = structuredClone(opValue);
                }
                continue;
            }
            const extContainer: Record<string, unknown> = isRecord(prevExt) ? { ...prevExt } : {};
            const appliedExt = applyDottedOperation(extContainer, opLower, extSubPath, opValue);
            if (!appliedExt.ok) return appliedExt;
            if (Object.keys(extContainer).length === 0) {
                delete working[matchedExtUri];
            } else {
                working[matchedExtUri] = extContainer;
            }
            continue;
        }

        const applied = applyDottedOperation(working, opLower, strippedCore, rawOp.value);
        if (!applied.ok) return applied;
    }

    working.id = actorId;
    return { ok: true, candidate: working };
};

const writeScimUserResponse = (
    req: IncomingMessage,
    res: ServerResponse,
    status: 200 | 201,
    user: ScimUser,
    method: string,
): void => {
    const json = `${JSON.stringify(user, null, 2)}\n`;
    const bodyBytes = Buffer.from(json, "utf8");
    const revision = createHash("sha256").update(bodyBytes).digest("hex");
    const etag = `"${revision}"`;
    const locationHeader = user.meta?.location !== undefined ? { location: user.meta.location } : {};
    if (status === 200 && (method === "GET" || method === "HEAD") && matchesIfNoneMatch(req.headers["if-none-match"], revision)) {
        res.writeHead(304, {
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
            "x-plurnk-revision": revision,
            etag,
            ...locationHeader,
        });
        res.end();
        return;
    }
    res.writeHead(status, {
        "content-type": SCIM_MEDIA_TYPE,
        "content-length": String(bodyBytes.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-plurnk-revision": revision,
        etag,
        ...locationHeader,
    });
    res.end(method === "HEAD" ? undefined : bodyBytes);
};

export interface ScimUsersRouteArgs {
    readonly seam: ApplicationPort;
    readonly actorDirectory: ActorDirectory;
    readonly req: IncomingMessage;
    readonly res: ServerResponse;
    readonly url: URL;
    readonly workspaceId: number;
    readonly wsTarget: WorkspaceScopeTarget;
    readonly rawActorSegment: string | undefined;
    readonly admission: Extract<BearerAdmission, { readonly ok: true }>;
    readonly evaluated: ReturnType<typeof evaluatePrincipalCapabilities>;
    readonly fullAuthority: boolean;
    readonly publicOrigin: string;
    readonly authResourceOrigin: string | undefined;
}

export const handleScimUsersRoute = async (args: ScimUsersRouteArgs): Promise<void> => {
    const {
        seam,
        actorDirectory,
        req,
        res,
        url,
        workspaceId,
        wsTarget,
        rawActorSegment,
        admission,
        evaluated,
        fullAuthority,
        publicOrigin,
        authResourceOrigin,
    } = args;

    const method = req.method ?? "GET";
    const isCollection = rawActorSegment === undefined;
    if (isCollection) {
        if (method !== "GET" && method !== "HEAD" && method !== "POST") {
            writeHttpProblem(
                res,
                httpProblem(
                    "method-not-allowed",
                    405,
                    "The /acp/<workspace>/scim/v2/Users endpoint supports GET, HEAD, POST, and OPTIONS.",
                    { method, stage: "routing", retryable: false },
                ),
                { allow: "GET, HEAD, POST, OPTIONS" },
            );
            return;
        }
    } else if (method !== "GET" && method !== "HEAD" && method !== "PATCH") {
        writeHttpProblem(
            res,
            httpProblem(
                "method-not-allowed",
                405,
                "The /acp/<workspace>/scim/v2/Users/<id> endpoint supports GET, HEAD, PATCH, and OPTIONS.",
                { method, stage: "routing", retryable: false },
            ),
            { allow: "GET, HEAD, PATCH, OPTIONS" },
        );
        return;
    }

    let actorId: string | undefined;
    if (rawActorSegment !== undefined) {
        try {
            actorId = decodeURIComponent(rawActorSegment).trim();
        } catch {
            writeHttpProblem(
                res,
                httpProblem("route-encoding-invalid", 400, "SCIM User identifier contains malformed percent-encoding.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
        if (actorId.length === 0 || actorId === "." || actorId === "..") {
            writeHttpProblem(
                res,
                httpProblem("route-not-found", 404, "The requested HTTP route does not exist.", {
                    stage: "routing",
                    retryable: false,
                }),
            );
            return;
        }
    }

    const rejectScope = (requiredScopes: readonly string[]): void => {
        const refusal = createInsufficientScopeRefusal({
            domain: "acp:http",
            codePrefix: "acp/http",
            resourceOrigin: authResourceOrigin,
            requiredScopes,
        });
        writeHttpProblem(
            res,
            refusal.problem,
            refusal.challenge.length > 0 ? { "www-authenticate": refusal.challenge } : {},
        );
    };

    const isWsFullAuth =
        fullAuthority || (evaluated.ok && isWorkspaceFullAuthority(evaluated.capabilities, wsTarget));
    const isRead = method === "GET" || method === "HEAD";

    if (!isRead) {
        if (!isWsFullAuth) {
            rejectScope([`acp:${workspaceId}`]);
            return;
        }
        for (const key of url.searchParams.keys()) {
            writeHttpProblem(
                res,
                httpProblem("scim-query-invalid", 400, `Unsupported query parameter '${key}' on SCIM ${method}.`, {
                    parameter: key,
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        const ctCheck = validateScimRequestContentType(req);
        if (!ctCheck.ok) {
            writeHttpProblem(res, ctCheck.problem);
            return;
        }
        const rawBodyText = (await readIncomingMessageBody(req)).toString("utf8");
        let parsedBody: unknown;
        try {
            parsedBody = JSON.parse(rawBodyText);
        } catch {
            writeHttpProblem(
                res,
                httpProblem("invalid-json", 400, "SCIM request body is not valid JSON.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        if (!isRecord(parsedBody)) {
            writeHttpProblem(
                res,
                httpProblem("actor-invalid", 400, "SCIM request body must be a JSON object.", {
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }

        if (method === "POST") {
            const inferredId =
                typeof parsedBody.id === "string" && parsedBody.id.trim().length > 0
                    ? parsedBody.id.trim()
                    : typeof parsedBody.externalId === "string" && parsedBody.externalId.trim().length > 0
                      ? parsedBody.externalId.trim()
                      : typeof parsedBody.userName === "string" && parsedBody.userName.trim().length > 0
                        ? parsedBody.userName.trim()
                        : undefined;
            if (inferredId !== undefined && !isDefaultExteriorActor(inferredId)) {
                const { actor: existing } = await actorDirectory.inspectActor(workspaceId, inferredId);
                if (existing !== undefined) {
                    writeHttpProblem(
                        res,
                        Problems.create(
                            "acp",
                            "actor-conflict",
                            409,
                            `Actor 'acp://${inferredId}' already exists in this workspace.`,
                            { code: "acp/actor-conflict", scimType: "uniqueness", retryable: false },
                        ),
                    );
                    return;
                }
            }
            const payload =
                parsedBody.id !== undefined || inferredId === undefined
                    ? parsedBody
                    : { ...parsedBody, id: inferredId };
            try {
                const created = await actorDirectory.setActor(workspaceId, payload, { merge: false });
                writeScimUserResponse(req, res, 201, withScimLocation(created, publicOrigin, workspaceId), method);
            } catch (cause) {
                const problem =
                    Problems.fromError(cause) ??
                    httpProblem("actor-invalid", 400, cause instanceof Error ? cause.message : "Invalid SCIM User.");
                writeHttpProblem(res, problem);
            }
            return;
        }

        // PATCH /acp/<workspace>/scim/v2/Users/<id>
        const targetId = actorId!;
        if (isDefaultExteriorActor(targetId)) {
            writeHttpProblem(
                res,
                Problems.create(
                    "acp",
                    "actor-invalid",
                    400,
                    "Actor 'id' must be a valid non-default exterior actor identifier.",
                    { retryable: false },
                ),
            );
            return;
        }
        const { actor: existing } = await actorDirectory.inspectActor(workspaceId, targetId);
        if (existing === undefined) {
            writeHttpProblem(
                res,
                Problems.create(
                    "scheme:acp",
                    "actor-not-found",
                    404,
                    `Actor 'acp://${targetId}' does not exist in this workspace.`,
                    { retryable: false },
                ),
            );
            return;
        }
        if (parsedBody.id !== undefined && (typeof parsedBody.id !== "string" || parsedBody.id.trim() !== targetId)) {
            writeHttpProblem(
                res,
                Problems.create(
                    "acp",
                    "actor-invalid",
                    400,
                    `SCIM User 'id' in body must match route identifier '${targetId}'.`,
                    { retryable: false },
                ),
            );
            return;
        }

        const isPatchOp =
            Array.isArray(parsedBody.Operations) ||
            (Array.isArray(parsedBody.schemas) &&
                parsedBody.schemas.some(
                    (s) => typeof s === "string" && s.toLowerCase() === SCIM_PATCH_OP_SCHEMA.toLowerCase(),
                ));

        try {
            let updated: ScimUser;
            if (isPatchOp) {
                const patched = applyScimPatchOperations(existing, targetId, parsedBody);
                if (!patched.ok) {
                    writeHttpProblem(
                        res,
                        Problems.create("acp", "actor-invalid", 400, patched.detail, { retryable: false }),
                    );
                    return;
                }
                updated = await actorDirectory.setActor(workspaceId, patched.candidate, { merge: false });
            } else {
                updated = await actorDirectory.patchActor(workspaceId, { ...parsedBody, id: targetId });
            }
            writeScimUserResponse(req, res, 200, withScimLocation(updated, publicOrigin, workspaceId), method);
        } catch (cause) {
            const problem =
                Problems.fromError(cause) ??
                httpProblem("actor-invalid", 400, cause instanceof Error ? cause.message : "Invalid SCIM PATCH.");
            writeHttpProblem(res, problem);
        }
        return;
    }

    // GET / HEAD authorization: workspace participant required
    if (!isWsFullAuth && (!evaluated.ok || !hasWorkspaceParticipantAccess(evaluated.capabilities, wsTarget))) {
        rejectScope([`acp:${workspaceId}`, `session:${workspaceId}`, `actor:${workspaceId}`]);
        return;
    }
    if (
        !isWsFullAuth &&
        evaluated.ok &&
        isWorkspaceActorOnlyPrincipal(evaluated.capabilities, wsTarget) &&
        (admission.subject === null || isDefaultExteriorActor(admission.subject.trim()))
    ) {
        writeHttpProblem(
            res,
            httpProblem(
                "actor-not-authorized",
                403,
                "Actor participant tokens require a non-default verified subject.",
                { stage: "authorization", retryable: false },
            ),
        );
        return;
    }

    let callerActorId: string;
    try {
        const caller = resolveCallerIdentity(seam, {
            subject: admission.subject,
            handle: admission.handle,
            name: admission.name,
            picture: admission.picture,
            locale: admission.locale,
            zoneinfo: admission.zoneinfo,
            canDelegateActor: admission.canDelegateActor,
            scopes: admission.scopes,
            wsTarget,
        });
        await actorDirectory.assertActorRosterAdmitted({
            workspaceId,
            actorId: caller.principalId,
            isFullWorkspaceAuthority: isWsFullAuth,
            isDelegatedExteriorActor: caller.isDelegatedExteriorActor,
        });
        callerActorId = caller.principalId;
    } catch (cause) {
        const problem =
            Problems.fromError(cause) ??
            httpProblem(
                "actor-not-authorized",
                403,
                cause instanceof Error ? cause.message : "Forbidden.",
                { stage: "authorization", retryable: false },
            );
        writeHttpProblem(res, problem);
        return;
    }

    if (!isCollection) {
        for (const key of url.searchParams.keys()) {
            if (key !== "access_token" && key !== "assume_scope") {
                writeHttpProblem(
                    res,
                    httpProblem("scim-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                        parameter: key,
                        stage: "validation",
                        retryable: false,
                    }),
                );
                return;
            }
        }
        const targetId = actorId!;
        const rawUser = isDefaultExteriorActor(targetId)
            ? undefined
            : (await actorDirectory.inspectActor(workspaceId, targetId)).actor;
        const projected =
            rawUser !== undefined
                ? actorDirectory.projectActorForViewer(rawUser, {
                      isSteward: isWsFullAuth,
                      callerActorId,
                  })
                : undefined;
        if (projected === undefined) {
            writeHttpProblem(
                res,
                Problems.create(
                    "scheme:acp",
                    "actor-not-found",
                    404,
                    `Actor 'acp://${targetId}' does not exist in this workspace.`,
                    { retryable: false },
                ),
            );
            return;
        }
        writeScimUserResponse(req, res, 200, withScimLocation(projected, publicOrigin, workspaceId), method);
        return;
    }

    // Collection GET / HEAD /acp/<workspace>/scim/v2/Users
    for (const key of url.searchParams.keys()) {
        if (
            key !== "startIndex" &&
            key !== "count" &&
            key !== "includeInactive" &&
            key !== "access_token" &&
            key !== "assume_scope"
        ) {
            writeHttpProblem(
                res,
                httpProblem("scim-query-invalid", 400, `Unsupported query parameter '${key}'.`, {
                    parameter: key,
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
    }

    const startValues = url.searchParams.getAll("startIndex");
    const countValues = url.searchParams.getAll("count");
    const inactiveValues = url.searchParams.getAll("includeInactive");
    if (startValues.length > 1 || countValues.length > 1 || inactiveValues.length > 1) {
        writeHttpProblem(
            res,
            httpProblem("scim-query-invalid", 400, "SCIM pagination parameters must not be repeated.", {
                stage: "validation",
                retryable: false,
            }),
        );
        return;
    }

    let startIndex = 1;
    if (startValues.length === 1) {
        const rawStart = (startValues[0] ?? "").trim();
        if (!/^-?\d+$/u.test(rawStart) || !Number.isSafeInteger(Number(rawStart))) {
            writeHttpProblem(
                res,
                httpProblem("scim-query-invalid", 400, "Query parameter 'startIndex' must be an integer.", {
                    parameter: "startIndex",
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        startIndex = Math.max(1, Number(rawStart));
    }

    let count: number | undefined;
    if (countValues.length === 1) {
        const rawCount = (countValues[0] ?? "").trim();
        if (!/^-?\d+$/u.test(rawCount) || !Number.isSafeInteger(Number(rawCount))) {
            writeHttpProblem(
                res,
                httpProblem("scim-query-invalid", 400, "Query parameter 'count' must be an integer.", {
                    parameter: "count",
                    stage: "validation",
                    retryable: false,
                }),
            );
            return;
        }
        count = Math.max(0, Number(rawCount));
    }

    let includeInactive = isWsFullAuth;
    if (inactiveValues.length === 1) {
        const rawInactive = (inactiveValues[0] ?? "").trim();
        if (rawInactive === "1" || rawInactive === "true") {
            includeInactive = true;
        } else if (rawInactive === "0" || rawInactive === "false") {
            includeInactive = false;
        } else {
            writeHttpProblem(
                res,
                httpProblem(
                    "scim-query-invalid",
                    400,
                    "Query parameter 'includeInactive' must be '0', '1', 'true', or 'false'.",
                    { parameter: "includeInactive", stage: "validation", retryable: false },
                ),
            );
            return;
        }
    }

    const { actors } = await actorDirectory.listActorsForViewer(
        workspaceId,
        { isSteward: isWsFullAuth, callerActorId },
        { includeInactive },
    );
    const allResources = actors.map((user) => withScimLocation(user, publicOrigin, workspaceId));
    const offset = startIndex - 1;
    const page =
        count === undefined ? allResources.slice(offset) : count === 0 ? [] : allResources.slice(offset, offset + count);

    const listBody = JSON.stringify(
        {
            schemas: [SCIM_LIST_RESPONSE_SCHEMA],
            totalResults: allResources.length,
            startIndex,
            itemsPerPage: page.length,
            Resources: page,
        },
        null,
        2,
    );
    const bodyBytes = Buffer.from(`${listBody}\n`, "utf8");
    res.writeHead(200, {
        "content-type": SCIM_MEDIA_TYPE,
        "content-length": String(bodyBytes.byteLength),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
    });
    res.end(method === "HEAD" ? undefined : bodyBytes);
};
