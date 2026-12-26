// {§contract-representations} {§client-session-status} Runtime-neutral exterior actor parsing, normalization, attribution extraction, and SCIM 2.0 Core User actor records.

import { isLoopbackHost } from "./guards.ts";
import type {
    ScimAddress,
    ScimGroupRef,
    ScimMeta,
    ScimMultiValuedAttribute,
    ScimName,
    ScimPhoto,
    ScimUser,
} from "./types.generated.ts";

export type {
    ScimAddress,
    ScimGroupRef,
    ScimMeta,
    ScimMultiValuedAttribute,
    ScimName,
    ScimPhoto,
    ScimUser,
};

export const SCIM_CORE_USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User" as const;

export type ExteriorActorScheme = "acp" | "mcp";

export interface ExteriorActorProfile {
    readonly id: string;
    readonly handle: string;
    readonly name?: string;
}

export interface ExteriorActorObject {
    readonly id: string;
    readonly handle?: string | null;
    readonly name?: string | null;
}

export type ExteriorActorInput = string | ExteriorActorObject;

export interface ExteriorActor {
    readonly id: string;
    readonly handle: string;
    readonly name?: string;
    readonly scheme: ExteriorActorScheme;
    readonly uri: string;
}

const UNNAMED_EXTERIOR_ACTORS: ReadonlySet<string> = new Set([
    "",
    "operator",
    "anonymous",
    "client",
    "owner",
]);

const RESERVED_ACTOR_NAMES: ReadonlySet<string> = new Set([
    "_plurnk",
    ".",
    "..",
]);

const EXTERIOR_ACTOR_SCHEMES: ReadonlySet<string> = new Set(["acp", "mcp"]);
const ALLOWED_ACTOR_OBJECT_KEYS: ReadonlySet<string> = new Set(["id", "handle", "name"]);

// Bare exterior actor handles (used in `message://<session>/<handle>_<seq>`) forbid `/`, whitespace, ASCII control chars, and URI structural delimiters.
const isValidActorHandle = (value: string): boolean => {
    if (value.length === 0 || value.length > 256) return false;
    if (value === "_plurnk" || value === "." || value === "..") return false;
    if (!value.isWellFormed()) return false;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) return false;
    }
    return !/[/?#\\]/u.test(value);
};

// Durable exterior actor identifiers admit hierarchical `/` segments (such as WAG `agent/<id>` subjects)
// while forbidding scheme markers (`://`), empty or dot segments, whitespace, ASCII control chars, and `[?#\\]`.
const isValidActorId = (value: string): boolean => {
    if (value.length === 0 || value.length > 256) return false;
    if (value === "_plurnk" || value === "." || value === "..") return false;
    if (!value.isWellFormed() || value.includes("://")) return false;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) return false;
    }
    if (/[?#\\]/u.test(value)) return false;
    if (!value.includes("/")) return true;
    const segments = value.split("/");
    return segments.every(
        (segment) =>
            segment.length > 0 &&
            segment !== "." &&
            segment !== ".." &&
            segment !== "_plurnk",
    );
};

const isValidDisplayName = (value: string): boolean => {
    if (value.length === 0 || value.length > 256) return false;
    if (!value.isWellFormed()) return false;
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return false;
    }
    return true;
};

export const isDefaultExteriorActor = (id: string | null | undefined): boolean => {
    if (typeof id !== "string") return true;
    return UNNAMED_EXTERIOR_ACTORS.has(id.trim());
};

export const formatExteriorActorInput = (raw: unknown): string =>
    typeof raw === "string" ? raw : JSON.stringify(raw);

const replaceAsciiControls = (raw: string): string => {
    let out = "";
    for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        out += code <= 0x1f || code === 0x7f ? " " : raw[i];
    }
    return out;
};

const sliceCodePoints = (value: string, maxCodePoints: number): string => {
    let count = 0;
    let index = 0;
    while (index < value.length && count < maxCodePoints) {
        const cp = value.codePointAt(index);
        index += cp !== undefined && cp > 0xffff ? 2 : 1;
        count += 1;
    }
    return value.slice(0, index);
};

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Derive a clean human handle suitable for `message://<session>/<handle>_<seq>` keys from
 * OIDC profile claims (`preferred_username`, `nickname`, `name`, or verified `email` local-part).
 */
export const sanitizeActorHandle = (
    raw: string | null | undefined,
    options?: { readonly lowercase?: boolean },
): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const withoutControls = replaceAsciiControls(raw).trim().replace(/^@+/u, "");
    if (withoutControls.length === 0) return undefined;
    const collapsed = withoutControls
        .replace(/[\s/?#\\@:]+/gu, "_")
        .replace(/_+/gu, "_")
        .replace(/^_+|_+$/gu, "");
    const cased = options?.lowercase === true ? collapsed.toLowerCase() : collapsed;
    const bounded = sliceCodePoints(cased, 64);
    if (
        bounded.length === 0 ||
        !bounded.isWellFormed() ||
        UNNAMED_EXTERIOR_ACTORS.has(bounded) ||
        RESERVED_ACTOR_NAMES.has(bounded) ||
        !isValidActorHandle(bounded)
    ) {
        return undefined;
    }
    return bounded;
};

/**
 * Normalize an optional human display name (such as OIDC `name`), stripping ASCII control characters.
 */
export const sanitizeActorDisplayName = (raw: string | null | undefined): string | undefined => {
    if (typeof raw !== "string") return undefined;
    const cleaned = replaceAsciiControls(raw).replace(/\s+/gu, " ").trim();
    const bounded = sliceCodePoints(cleaned, 256);
    return isValidDisplayName(bounded) ? bounded : undefined;
};

const parseActorIdAndScheme = (
    raw: string,
    defaultScheme: ExteriorActorScheme,
): { readonly id: string; readonly scheme: ExteriorActorScheme } | null => {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || RESERVED_ACTOR_NAMES.has(trimmed)) return null;

    const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(trimmed);
    if (schemeMatch !== null) {
        const scheme = (schemeMatch[1] ?? "").toLowerCase();
        if (!EXTERIOR_ACTOR_SCHEMES.has(scheme)) return null;
        const rest = trimmed.slice(schemeMatch[0].length);
        const authority = rest.endsWith("/") ? rest.slice(0, -1) : rest;
        if (
            authority.length === 0 ||
            authority.includes("/") ||
            authority.includes("?") ||
            authority.includes("#") ||
            authority.includes("@") ||
            authority.includes(":")
        ) {
            return null;
        }
        let decoded: string;
        try {
            decoded = decodeURIComponent(authority);
        } catch {
            return null;
        }
        if (!isValidActorId(decoded)) return null;
        return {
            id: decoded,
            scheme: scheme === "mcp" ? "mcp" : "acp",
        };
    }

    if (trimmed.includes("://")) return null;
    if (!isValidActorId(trimmed)) return null;
    return {
        id: trimmed,
        scheme: defaultScheme,
    };
};

/**
 * Parse and normalize an exterior actor input: either a bare ID / authority-only exterior URI
 * (`"hazool17"`, `"acp://hazool17"`, `"mcp://bridge"`) or a structured `{ id, handle?, name? }` object.
 * Rejects internal schemes (`session://`, `message://`, `log://`, etc.), `_plurnk`, unknown fields,
 * path/query/fragment/userinfo/port components, whitespace in IDs/handles, and malformed encodings.
 */
export const parseExteriorActor = (
    raw: unknown,
    defaultScheme: ExteriorActorScheme = "acp",
): ExteriorActor | null => {
    if (typeof raw === "string") {
        const parsed = parseActorIdAndScheme(raw, defaultScheme);
        if (parsed === null) return null;
        const handle = isValidActorHandle(parsed.id)
            ? parsed.id
            : sanitizeActorHandle(parsed.id);
        if (handle === undefined) return null;
        return {
            id: parsed.id,
            handle,
            scheme: parsed.scheme,
            uri: `${parsed.scheme}://${encodeURIComponent(parsed.id)}`,
        };
    }

    if (!isPlainRecord(raw)) return null;
    const obj = raw;
    for (const key of Object.keys(obj)) {
        if (!ALLOWED_ACTOR_OBJECT_KEYS.has(key)) return null;
    }
    if (typeof obj.id !== "string") return null;
    const parsed = parseActorIdAndScheme(obj.id, defaultScheme);
    if (parsed === null) return null;

    let explicitHandle: string | undefined;
    if (obj.handle !== undefined && obj.handle !== null) {
        if (typeof obj.handle !== "string") return null;
        const trimmedHandle = obj.handle.trim();
        if (!isValidActorHandle(trimmedHandle) || isDefaultExteriorActor(trimmedHandle)) return null;
        explicitHandle = trimmedHandle;
    }

    let explicitName: string | undefined;
    if (obj.name !== undefined && obj.name !== null) {
        if (typeof obj.name !== "string") return null;
        const trimmedName = obj.name.trim();
        if (!isValidDisplayName(trimmedName)) return null;
        explicitName = trimmedName;
    }

    const handle =
        explicitHandle ??
        (explicitName !== undefined ? sanitizeActorHandle(explicitName, { lowercase: true }) : undefined) ??
        (isValidActorHandle(parsed.id) ? parsed.id : sanitizeActorHandle(parsed.id));
    if (handle === undefined) return null;

    return {
        id: parsed.id,
        handle,
        ...(explicitName !== undefined ? { name: explicitName } : {}),
        scheme: parsed.scheme,
        uri: `${parsed.scheme}://${encodeURIComponent(parsed.id)}`,
    };
};

/**
 * Compare a caller-requested actor (bare string, exterior URI, or `{ id, handle?, name? }`)
 * against an authenticated credential subject (`admission.subject`).
 */
export const actorsMatch = (requested: unknown, authenticatedSubject: string): boolean => {
    if (typeof authenticatedSubject !== "string") return false;
    const subTrimmed = authenticatedSubject.trim();
    if (subTrimmed.length === 0) return false;
    const reqParsed = parseExteriorActor(requested);
    if (reqParsed === null) return false;
    const subParsed = parseExteriorActor(subTrimmed);
    const subId = subParsed?.id ?? subTrimmed;
    return reqParsed.id === subId;
};

/**
 * Extract the non-default causal actor handle/name from structured actor metadata or a Plurnk message
 * source/address URI (`acp://<actor>[/...]`, `mcp://<actor>[/...]`, `session://<worker>[/...]`,
 * `message://<session>/<actor>_<seq>`, or `schedule:///[rules/]<alias>`).
 * Returns `undefined` for unnamed default exterior actors (`operator`, `anonymous`, `client`, `owner`) or `_plurnk`.
 */
export const extractActor = (
    sourceOrAddress: string | null | undefined,
    actorProfile?: { readonly id?: string | null; readonly handle?: string | null } | null,
): string | undefined => {
    if (actorProfile !== null && actorProfile !== undefined && typeof actorProfile === "object") {
        const id = typeof actorProfile.id === "string" ? actorProfile.id.trim() : "";
        const handle = typeof actorProfile.handle === "string" ? actorProfile.handle.trim() : "";
        if (id.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(id) && id !== "_plurnk") {
            return handle.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(handle) && handle !== "_plurnk"
                ? handle
                : id;
        }
    }
    if (typeof sourceOrAddress !== "string" || sourceOrAddress.length === 0) return undefined;

    const acpMatch = /^acp:\/\/([^/?#]+)/u.exec(sourceOrAddress);
    if (acpMatch !== null) {
        try {
            const principal = decodeURIComponent(acpMatch[1] ?? "");
            if (principal.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(principal) && principal !== "_plurnk") {
                return principal;
            }
        } catch {
            // fall through
        }
        return undefined;
    }

    const mcpMatch = /^mcp:\/\/([^/?#]+)/u.exec(sourceOrAddress);
    if (mcpMatch !== null) {
        try {
            const principal = decodeURIComponent(mcpMatch[1] ?? "");
            if (principal.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(principal) && principal !== "_plurnk") {
                return principal;
            }
        } catch {
            // fall through
        }
        return undefined;
    }

    const sessionMatch = /^session:\/\/([^/?#]+)/u.exec(sourceOrAddress);
    if (sessionMatch !== null) {
        try {
            const worker = decodeURIComponent(sessionMatch[1] ?? "");
            if (worker.length > 0 && worker !== "_plurnk") return worker;
        } catch {
            // fall through
        }
        return undefined;
    }

    const messageMatch = /^message:\/\/[^/?#]+\/([^/?#]+)_([0-9a-zA-Z]{2,5})$/u.exec(sourceOrAddress);
    if (messageMatch !== null) {
        try {
            const principal = decodeURIComponent(messageMatch[1] ?? "");
            if (principal.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(principal) && principal !== "_plurnk") {
                return principal;
            }
        } catch {
            // fall through
        }
        return undefined;
    }

    const schedulePathMatch = /^schedule:\/\/\/([^?#]+)$/u.exec(sourceOrAddress.split(/[?#]/u, 1)[0] ?? "");
    if (schedulePathMatch !== null) {
        const segments = (schedulePathMatch[1] ?? "").split("/").filter((s) => s.length > 0);
        const rawAlias = segments[0] === "rules" ? segments[1] : segments[0];
        if (rawAlias !== undefined && rawAlias.length > 0) {
            try {
                const alias = decodeURIComponent(rawAlias);
                if (alias.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(alias) && alias !== "_plurnk") {
                    return alias;
                }
            } catch {
                // fall through
            }
        }
    }

    return undefined;
};

/**
 * Extract the non-default durable exterior actor `id` from an `acp://<encoded-id>[/...]` or
 * `mcp://<encoded-id>[/...]` URI. Returns `undefined` for internal schemes (`session://`, `message://`,
 * `schedule://`), `_plurnk`, or unnamed default exterior principals (`operator`, `anonymous`, `client`, `owner`).
 */
export const extractExteriorActorId = (sourceOrAddress: string | null | undefined): string | undefined => {
    if (typeof sourceOrAddress !== "string" || sourceOrAddress.length === 0) return undefined;
    const match = /^(?:acp|mcp):\/\/([^/?#]+)/u.exec(sourceOrAddress);
    if (match === null) return undefined;
    try {
        const id = decodeURIComponent(match[1] ?? "").trim();
        if (id.length > 0 && !UNNAMED_EXTERIOR_ACTORS.has(id) && id !== "_plurnk") {
            return id;
        }
    } catch {
        return undefined;
    }
    return undefined;
};

/**
 * Validate and deduplicate an ordered list of `ExteriorActorProfile` records by durable `id`,
 * omitting malformed, `_plurnk`, or unnamed default exterior entries.
 */
export const projectExteriorActorProfile = (raw: unknown): ExteriorActorProfile | undefined => {
    if (!isPlainRecord(raw) || typeof raw.id !== "string" || typeof raw.handle !== "string") {
        return undefined;
    }
    return {
        id: raw.id,
        handle: raw.handle,
        ...(typeof raw.name === "string" && raw.name.length > 0 ? { name: raw.name } : {}),
    };
};

export const normalizeExteriorActorProfiles = (raw: unknown): ExteriorActorProfile[] => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const profiles: ExteriorActorProfile[] = [];
    for (const item of raw) {
        if (!isPlainRecord(item)) continue;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const rawHandle = typeof item.handle === "string" ? item.handle.trim() : "";
        const handle = isValidActorHandle(rawHandle) ? rawHandle : (sanitizeActorHandle(rawHandle) ?? "");
        if (id.length === 0 || !isValidActorId(id) || handle.length === 0 || isDefaultExteriorActor(id) || id === "_plurnk") continue;
        if (seen.has(id)) continue;
        seen.add(id);
        const name = typeof item.name === "string" ? item.name.trim() : "";
        profiles.push({
            id,
            handle,
            ...(name.length > 0 ? { name } : {}),
        });
    }
    return profiles;
};

const SCIM_CORE_SCHEMA_PREFIX = "urn:ietf:params:scim:schemas:core:2.0:";
const SCIM_URI_EXTENSION_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/u;

const SCIM_CORE_USER_KEYS: ReadonlySet<string> = new Set([
    "schemas",
    "id",
    "externalId",
    "userName",
    "name",
    "displayName",
    "nickName",
    "profileUrl",
    "title",
    "userType",
    "preferredLanguage",
    "locale",
    "timezone",
    "active",
    "emails",
    "phoneNumbers",
    "ims",
    "photos",
    "addresses",
    "groups",
    "entitlements",
    "roles",
    "x509Certificates",
    "meta",
]);

const SCIM_ERGONOMIC_SHORTHAND_KEYS: ReadonlySet<string> = new Set([
    "handle",
    "picture",
    "avatarUrl",
    "zoneinfo",
]);

const SCIM_NAME_KEYS: ReadonlySet<string> = new Set([
    "formatted",
    "familyName",
    "givenName",
    "middleName",
    "honorificPrefix",
    "honorificSuffix",
]);

const SCIM_MULTI_VALUED_KEYS: ReadonlySet<string> = new Set([
    "value",
    "display",
    "type",
    "primary",
]);

const SCIM_GROUP_REF_KEYS: ReadonlySet<string> = new Set([
    "value",
    "$ref",
    "display",
    "type",
]);

const SCIM_ADDRESS_KEYS: ReadonlySet<string> = new Set([
    "formatted",
    "streetAddress",
    "locality",
    "region",
    "postalCode",
    "country",
    "type",
    "primary",
]);

const SCIM_META_KEYS: ReadonlySet<string> = new Set([
    "resourceType",
    "created",
    "lastModified",
    "location",
    "version",
]);

const isPlainJsonObject = (value: unknown): value is Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const proto: unknown = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
};

const validatePureJsonTree = (value: unknown, path: string, active: Set<object>): string | null => {
    if (value === null || typeof value === "boolean") return null;
    if (typeof value === "string") {
        return value.isWellFormed() ? null : `${path} is not well-formed Unicode.`;
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? null : `${path} contains a non-finite number.`;
    }
    if (Array.isArray(value)) {
        if (active.has(value)) return `${path} contains a circular reference.`;
        active.add(value);
        for (let i = 0; i < value.length; i += 1) {
            const err = validatePureJsonTree(value[i], `${path}/${i}`, active);
            if (err !== null) {
                active.delete(value);
                return err;
            }
        }
        active.delete(value);
        return null;
    }
    if (!isPlainJsonObject(value)) {
        return `${path} must be a plain JSON value.`;
    }
    if (active.has(value)) return `${path} contains a circular reference.`;
    active.add(value);
    for (const [key, child] of Object.entries(value)) {
        if (!key.isWellFormed()) {
            active.delete(value);
            return `${path} contains an ill-formed Unicode property key.`;
        }
        const err = validatePureJsonTree(child, `${path}/${key}`, active);
        if (err !== null) {
            active.delete(value);
            return err;
        }
    }
    active.delete(value);
    return null;
};

export const hasAsciiControl = (value: string): boolean => {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code === 0x7f) return true;
    }
    return false;
};

const isCleanBoundedString = (value: unknown, maxLength: number): value is string =>
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value.isWellFormed() &&
    !hasAsciiControl(value);

const isScimCoreSchemaUri = (key: string): boolean => {
    const lower = key.toLowerCase();
    return lower === SCIM_CORE_USER_SCHEMA.toLowerCase() || lower.startsWith(SCIM_CORE_SCHEMA_PREFIX);
};

const isScimExtensionUri = (key: string): boolean =>
    key.length >= 3 &&
    key.length <= 512 &&
    key.isWellFormed() &&
    !hasAsciiControl(key) &&
    SCIM_URI_EXTENSION_PATTERN.test(key) &&
    !isScimCoreSchemaUri(key);

const isValidIanaTimeZone = (value: string): boolean => {
    if (value.length === 0 || value.length > 128 || !value.isWellFormed()) {
        return false;
    }
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) return false;
    }
    try {
        new Intl.DateTimeFormat(undefined, { timeZone: value });
        return true;
    } catch {
        return false;
    }
};

/**
 * {§contract-representations} Validates an actor avatar or profile URL:
 * `<= 2048` well-formed chars with zero whitespace, ASCII controls, or backslashes, admitting only
 * `https://<host>...`, loopback `http://127.0.0.1...` / `http://localhost...` / `http://[::1]...`,
 * or single-slash root-relative `/<non-slash>...` (rejecting `//...`, `javascript:`, `data:`, `vbscript:`).
 */
export const isValidActorPhotoUrl = (value: unknown): value is string => {
    if (typeof value !== "string" || value.length < 2 || value.length > 2048 || !value.isWellFormed()) {
        return false;
    }
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f || code === 0x5c) return false;
    }
    if (value.startsWith("/")) {
        return value[1] !== "/";
    }
    try {
        const parsed = new URL(value);
        if (parsed.username !== "" || parsed.password !== "" || parsed.hostname.length === 0) {
            return false;
        }
        if (parsed.protocol === "https:") return true;
        if (parsed.protocol === "http:") return isLoopbackHost(parsed.hostname);
        return false;
    } catch {
        return false;
    }
};

export const scimUserToActorProfile = (user: ScimUser): ExteriorActorProfile => {
    const displayName = sanitizeActorDisplayName(user.displayName);
    return {
        id: user.id,
        handle: user.userName,
        ...(displayName !== undefined ? { name: displayName } : {}),
    };
};

export const primaryScimPhotoUrl = (user: ScimUser): string | undefined => {
    if (!Array.isArray(user.photos) || user.photos.length === 0) return undefined;
    const primary = user.photos.find((item) => item.primary === true && isValidActorPhotoUrl(item.value));
    if (primary !== undefined) return primary.value;
    const first = user.photos.find((item) => isValidActorPhotoUrl(item.value));
    return first?.value;
};

export interface ScimSemanticValidationIssue {
    readonly path: string;
    readonly message: string;
}

export const validateScimUserSemantics = (user: ScimUser): ScimSemanticValidationIssue | null => {
    if (!isValidActorId(user.id) || isDefaultExteriorActor(user.id)) {
        return { path: "#/id", message: "SCIM User id must be a valid non-default exterior actor identifier." };
    }
    if (!isValidActorHandle(user.userName) || isDefaultExteriorActor(user.userName)) {
        return { path: "#/userName", message: "SCIM User userName must be a valid non-default exterior actor handle." };
    }
    if (user.profileUrl !== undefined && !isValidActorPhotoUrl(user.profileUrl)) {
        return {
            path: "#/profileUrl",
            message: "SCIM User profileUrl must be an https://, loopback http://, or single-slash root-relative URL.",
        };
    }
    if (user.photos !== undefined) {
        let primaryCount = 0;
        for (let i = 0; i < user.photos.length; i += 1) {
            const photo = user.photos[i];
            if (photo === undefined || !isValidActorPhotoUrl(photo.value)) {
                return {
                    path: `#/photos/${i}/value`,
                    message: "SCIM photo value must be an https://, loopback http://, or single-slash root-relative URL.",
                };
            }
            if (photo.primary === true) primaryCount += 1;
        }
        if (primaryCount > 1) {
            return { path: "#/photos", message: "SCIM photos must not mark more than one item as primary." };
        }
    }
    for (const field of [
        "emails",
        "phoneNumbers",
        "ims",
        "addresses",
        "entitlements",
        "roles",
        "x509Certificates",
    ] as const) {
        const list = user[field];
        if (!Array.isArray(list)) continue;
        let primaryCount = 0;
        for (const item of list) {
            if (isPlainRecord(item) && item.primary === true) primaryCount += 1;
        }
        if (primaryCount > 1) {
            return { path: `#/${field}`, message: `SCIM ${field} must not mark more than one item as primary.` };
        }
    }
    if (user.timezone !== undefined && !isValidIanaTimeZone(user.timezone)) {
        return { path: "#/timezone", message: `SCIM User timezone '${user.timezone}' is not a valid IANA time zone.` };
    }
    if (user.meta !== undefined) {
        if (user.meta.created !== undefined && Number.isNaN(Date.parse(user.meta.created))) {
            return { path: "#/meta/created", message: "SCIM meta.created must be a valid RFC 3339 timestamp." };
        }
        if (user.meta.lastModified !== undefined && Number.isNaN(Date.parse(user.meta.lastModified))) {
            return { path: "#/meta/lastModified", message: "SCIM meta.lastModified must be a valid RFC 3339 timestamp." };
        }
    }
    const firstSchema: string | undefined = user.schemas[0];
    if (firstSchema !== SCIM_CORE_USER_SCHEMA) {
        return { path: "#/schemas/0", message: `SCIM User schemas[0] must equal '${SCIM_CORE_USER_SCHEMA}'.` };
    }
    const declaredExtensions = new Set<string>();
    for (let i = 1; i < user.schemas.length; i += 1) {
        const uri = user.schemas[i];
        if (uri === undefined || !isScimExtensionUri(uri)) {
            return {
                path: `#/schemas/${i}`,
                message: "SCIM User extension schema URI must be a non-core URI.",
            };
        }
        declaredExtensions.add(uri);
    }
    for (const key of Object.keys(user)) {
        if (SCIM_CORE_USER_KEYS.has(key)) continue;
        if (!isScimExtensionUri(key)) {
            return { path: `#/${key}`, message: `Unknown unnamespaced SCIM User property '${key}'.` };
        }
        if (!isPlainJsonObject(user[key])) {
            return { path: `#/${key}`, message: `SCIM extension '${key}' must be a plain JSON object.` };
        }
        if (!declaredExtensions.has(key)) {
            return {
                path: "#/schemas",
                message: `SCIM User schemas must list present extension namespace '${key}'.`,
            };
        }
    }
    return null;
};

export interface NormalizeScimUserOptions {
    readonly existing?: ScimUser;
    readonly now?: string;
    readonly mode?: "replace" | "merge" | "upsertClaims";
}

export type ScimUserNormalizationResult =
    | { readonly ok: true; readonly user: ScimUser }
    | { readonly ok: false; readonly detail: string };

const normalizeOptionalCleanString = (
    raw: unknown,
    field: string,
    maxLength: number,
): { readonly ok: true; readonly value: string | undefined } | { readonly ok: false; readonly detail: string } => {
    if (raw === undefined || raw === null) return { ok: true, value: undefined };
    if (typeof raw !== "string") {
        return { ok: false, detail: `SCIM User '${field}' must be a string.` };
    }
    if (hasAsciiControl(raw) || !raw.isWellFormed()) {
        return { ok: false, detail: `SCIM User '${field}' must be well-formed Unicode without ASCII control characters.` };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: true, value: undefined };
    if (trimmed.length > maxLength) {
        return { ok: false, detail: `SCIM User '${field}' exceeds maximum length of ${maxLength} characters.` };
    }
    return { ok: true, value: trimmed };
};

const normalizeMultiValuedList = (
    raw: unknown,
    field: string,
    options?: { readonly photoUrl?: boolean },
):
    | { readonly ok: true; readonly value: ScimMultiValuedAttribute[] | undefined }
    | { readonly ok: false; readonly detail: string } => {
    if (raw === undefined || raw === null) return { ok: true, value: undefined };
    if (!Array.isArray(raw)) {
        return { ok: false, detail: `SCIM User '${field}' must be an array.` };
    }
    const out: ScimMultiValuedAttribute[] = [];
    let primaryCount = 0;
    for (let i = 0; i < raw.length; i += 1) {
        const item = raw[i];
        if (!isPlainJsonObject(item)) {
            return { ok: false, detail: `SCIM User '${field}[${i}]' must be an object.` };
        }
        for (const key of Object.keys(item)) {
            if (!SCIM_MULTI_VALUED_KEYS.has(key)) {
                return { ok: false, detail: `SCIM User '${field}[${i}]' contains unknown property '${key}'.` };
            }
        }
        if (typeof item.value !== "string") {
            return { ok: false, detail: `SCIM User '${field}[${i}].value' must be a non-empty string.` };
        }
        const val = item.value.trim();
        if (options?.photoUrl === true) {
            if (!isValidActorPhotoUrl(val)) {
                return {
                    ok: false,
                    detail: `SCIM User '${field}[${i}].value' must be an https://, loopback http://, or single-slash root-relative URL.`,
                };
            }
        } else if (!isCleanBoundedString(val, 512)) {
            return { ok: false, detail: `SCIM User '${field}[${i}].value' is invalid.` };
        }
        const display = normalizeOptionalCleanString(item.display, `${field}[${i}].display`, 256);
        if (!display.ok) return display;
        const type = normalizeOptionalCleanString(item.type, `${field}[${i}].type`, 64);
        if (!type.ok) return type;
        if (item.primary !== undefined && typeof item.primary !== "boolean") {
            return { ok: false, detail: `SCIM User '${field}[${i}].primary' must be a boolean.` };
        }
        if (item.primary === true) primaryCount += 1;
        out.push({
            value: val,
            ...(display.value !== undefined ? { display: display.value } : {}),
            ...(type.value !== undefined ? { type: type.value } : {}),
            ...(item.primary !== undefined ? { primary: item.primary } : {}),
        });
    }
    if (primaryCount > 1) {
        return { ok: false, detail: `SCIM User '${field}' must not mark more than one item as primary.` };
    }
    return { ok: true, value: out };
};

const normalizeGroupsList = (
    raw: unknown,
): { readonly ok: true; readonly value: ScimGroupRef[] | undefined } | { readonly ok: false; readonly detail: string } => {
    if (raw === undefined || raw === null) return { ok: true, value: undefined };
    if (!Array.isArray(raw)) {
        return { ok: false, detail: "SCIM User 'groups' must be an array." };
    }
    const out: ScimGroupRef[] = [];
    for (let i = 0; i < raw.length; i += 1) {
        const item = raw[i];
        if (!isPlainJsonObject(item)) {
            return { ok: false, detail: `SCIM User 'groups[${i}]' must be an object.` };
        }
        for (const key of Object.keys(item)) {
            if (!SCIM_GROUP_REF_KEYS.has(key)) {
                return { ok: false, detail: `SCIM User 'groups[${i}]' contains unknown property '${key}'.` };
            }
        }
        const val = normalizeOptionalCleanString(item.value, `groups[${i}].value`, 256);
        if (!val.ok || val.value === undefined) {
            return { ok: false, detail: !val.ok ? val.detail : `SCIM User 'groups[${i}].value' must be non-empty.` };
        }
        const ref = normalizeOptionalCleanString(item.$ref, `groups[${i}].$ref`, 2048);
        if (!ref.ok) return ref;
        if (ref.value !== undefined && /\s/u.test(ref.value)) {
            return { ok: false, detail: `SCIM User 'groups[${i}].$ref' must not contain whitespace.` };
        }
        const display = normalizeOptionalCleanString(item.display, `groups[${i}].display`, 256);
        if (!display.ok) return display;
        const type = normalizeOptionalCleanString(item.type, `groups[${i}].type`, 64);
        if (!type.ok) return type;
        out.push({
            value: val.value,
            ...(ref.value !== undefined ? { $ref: ref.value } : {}),
            ...(display.value !== undefined ? { display: display.value } : {}),
            ...(type.value !== undefined ? { type: type.value } : {}),
        });
    }
    return { ok: true, value: out };
};

const normalizeAddressesList = (
    raw: unknown,
): { readonly ok: true; readonly value: ScimAddress[] | undefined } | { readonly ok: false; readonly detail: string } => {
    if (raw === undefined || raw === null) return { ok: true, value: undefined };
    if (!Array.isArray(raw)) {
        return { ok: false, detail: "SCIM User 'addresses' must be an array." };
    }
    const out: ScimAddress[] = [];
    let primaryCount = 0;
    for (let i = 0; i < raw.length; i += 1) {
        const item = raw[i];
        if (!isPlainJsonObject(item)) {
            return { ok: false, detail: `SCIM User 'addresses[${i}]' must be an object.` };
        }
        for (const key of Object.keys(item)) {
            if (!SCIM_ADDRESS_KEYS.has(key)) {
                return { ok: false, detail: `SCIM User 'addresses[${i}]' contains unknown property '${key}'.` };
            }
        }
        const formatted = normalizeOptionalCleanString(item.formatted, `addresses[${i}].formatted`, 512);
        if (!formatted.ok) return formatted;
        const streetAddress = normalizeOptionalCleanString(item.streetAddress, `addresses[${i}].streetAddress`, 256);
        if (!streetAddress.ok) return streetAddress;
        const locality = normalizeOptionalCleanString(item.locality, `addresses[${i}].locality`, 128);
        if (!locality.ok) return locality;
        const region = normalizeOptionalCleanString(item.region, `addresses[${i}].region`, 128);
        if (!region.ok) return region;
        const postalCode = normalizeOptionalCleanString(item.postalCode, `addresses[${i}].postalCode`, 64);
        if (!postalCode.ok) return postalCode;
        const country = normalizeOptionalCleanString(item.country, `addresses[${i}].country`, 64);
        if (!country.ok) return country;
        const type = normalizeOptionalCleanString(item.type, `addresses[${i}].type`, 64);
        if (!type.ok) return type;
        if (item.primary !== undefined && typeof item.primary !== "boolean") {
            return { ok: false, detail: `SCIM User 'addresses[${i}].primary' must be a boolean.` };
        }
        if (item.primary === true) primaryCount += 1;
        out.push({
            ...(formatted.value !== undefined ? { formatted: formatted.value } : {}),
            ...(streetAddress.value !== undefined ? { streetAddress: streetAddress.value } : {}),
            ...(locality.value !== undefined ? { locality: locality.value } : {}),
            ...(region.value !== undefined ? { region: region.value } : {}),
            ...(postalCode.value !== undefined ? { postalCode: postalCode.value } : {}),
            ...(country.value !== undefined ? { country: country.value } : {}),
            ...(type.value !== undefined ? { type: type.value } : {}),
            ...(item.primary !== undefined ? { primary: item.primary } : {}),
        });
    }
    if (primaryCount > 1) {
        return { ok: false, detail: "SCIM User 'addresses' must not mark more than one item as primary." };
    }
    return { ok: true, value: out };
};

const normalizeScimNameObject = (
    raw: Record<string, unknown>,
): { readonly ok: true; readonly value: ScimName | undefined } | { readonly ok: false; readonly detail: string } => {
    for (const key of Object.keys(raw)) {
        if (!SCIM_NAME_KEYS.has(key)) {
            return { ok: false, detail: `SCIM User 'name' contains unknown property '${key}'.` };
        }
    }
    const formatted = normalizeOptionalCleanString(raw.formatted, "name.formatted", 256);
    if (!formatted.ok) return formatted;
    const familyName = normalizeOptionalCleanString(raw.familyName, "name.familyName", 256);
    if (!familyName.ok) return familyName;
    const givenName = normalizeOptionalCleanString(raw.givenName, "name.givenName", 256);
    if (!givenName.ok) return givenName;
    const middleName = normalizeOptionalCleanString(raw.middleName, "name.middleName", 256);
    if (!middleName.ok) return middleName;
    const honorificPrefix = normalizeOptionalCleanString(raw.honorificPrefix, "name.honorificPrefix", 256);
    if (!honorificPrefix.ok) return honorificPrefix;
    const honorificSuffix = normalizeOptionalCleanString(raw.honorificSuffix, "name.honorificSuffix", 256);
    if (!honorificSuffix.ok) return honorificSuffix;

    const out: ScimName = {
        ...(formatted.value !== undefined ? { formatted: formatted.value } : {}),
        ...(familyName.value !== undefined ? { familyName: familyName.value } : {}),
        ...(givenName.value !== undefined ? { givenName: givenName.value } : {}),
        ...(middleName.value !== undefined ? { middleName: middleName.value } : {}),
        ...(honorificPrefix.value !== undefined ? { honorificPrefix: honorificPrefix.value } : {}),
        ...(honorificSuffix.value !== undefined ? { honorificSuffix: honorificSuffix.value } : {}),
    };
    return { ok: true, value: Object.keys(out).length > 0 ? out : undefined };
};

/**
 * {§contract-representations} Validates and normalizes an inbound SCIM 2.0 Core `User` payload (or
 * ergonomic actor/claims input) into a canonical `ScimUser` record.
 */
export const normalizeScimUserInput = (
    raw: unknown,
    options?: NormalizeScimUserOptions,
): ScimUserNormalizationResult => {
    if (!isPlainJsonObject(raw)) {
        return { ok: false, detail: "SCIM User input must be a plain JSON object." };
    }
    const jsonTreeError = validatePureJsonTree(raw, "#", new Set());
    if (jsonTreeError !== null) {
        return { ok: false, detail: jsonTreeError };
    }

    const mode = options?.mode ?? "replace";
    const existing = options?.existing;
    const now = options?.now ?? new Date().toISOString();
    if (Number.isNaN(Date.parse(now))) {
        return { ok: false, detail: "SCIM User timestamp 'now' must be a valid RFC 3339 string." };
    }
    const hasOwn = (key: string): boolean => Object.hasOwn(raw, key) && raw[key] !== undefined;

    const incomingExtensions: Record<string, Record<string, unknown>> = {};
    const clearedExtensions = new Set<string>();
    for (const key of Object.keys(raw)) {
        if (SCIM_CORE_USER_KEYS.has(key) || SCIM_ERGONOMIC_SHORTHAND_KEYS.has(key)) {
            continue;
        }
        if (isScimCoreSchemaUri(key)) {
            return {
                ok: false,
                detail: `SCIM core schema URI '${key}' cannot be used as an extension property namespace.`,
            };
        }
        if (!isScimExtensionUri(key)) {
            return {
                ok: false,
                detail: `Unknown unnamespaced SCIM User property '${key}'; custom attributes must use a URI-namespaced extension object.`,
            };
        }
        const extVal = raw[key];
        if (mode === "merge" && extVal === null) {
            clearedExtensions.add(key);
            continue;
        }
        if (!isPlainJsonObject(extVal)) {
            return { ok: false, detail: `SCIM extension '${key}' must be a plain JSON object.` };
        }
        incomingExtensions[key] = structuredClone(extVal);
    }

    if (raw.schemas !== undefined) {
        if (!Array.isArray(raw.schemas) || raw.schemas.length === 0) {
            return { ok: false, detail: "SCIM User 'schemas' must be a non-empty array of schema URIs." };
        }
        for (let i = 0; i < raw.schemas.length; i += 1) {
            const uri = raw.schemas[i];
            if (typeof uri !== "string" || (uri !== SCIM_CORE_USER_SCHEMA && !isScimExtensionUri(uri))) {
                return {
                    ok: false,
                    detail: `SCIM User 'schemas[${i}]' must be '${SCIM_CORE_USER_SCHEMA}' or a valid non-core extension URI.`,
                };
            }
        }
    }

    if (typeof raw.id !== "string") {
        return { ok: false, detail: "SCIM User 'id' must be a non-empty exterior actor identifier." };
    }
    const id = raw.id.trim();
    if (!isValidActorId(id) || isDefaultExteriorActor(id)) {
        return { ok: false, detail: "SCIM User 'id' must be a valid non-default exterior actor identifier." };
    }
    if (existing !== undefined && existing.id !== id) {
        return { ok: false, detail: "SCIM User 'id' cannot differ from existing actor record id." };
    }

    let userName: string | undefined;
    if (raw.userName !== undefined && raw.userName !== null) {
        if (typeof raw.userName !== "string") {
            return { ok: false, detail: "SCIM User 'userName' must be a string." };
        }
        const trimmed = raw.userName.trim();
        if (!isValidActorHandle(trimmed) || isDefaultExteriorActor(trimmed)) {
            return { ok: false, detail: "SCIM User 'userName' must be a valid non-default exterior actor handle." };
        }
        userName = trimmed;
    } else if (raw.handle !== undefined && raw.handle !== null) {
        if (typeof raw.handle !== "string") {
            return { ok: false, detail: "SCIM User 'handle' must be a string." };
        }
        const trimmed = raw.handle.trim();
        if (mode === "upsertClaims") {
            userName = sanitizeActorHandle(raw.handle) ?? existing?.userName ?? sanitizeActorHandle(id);
        } else if (isValidActorHandle(trimmed) && !isDefaultExteriorActor(trimmed)) {
            userName = trimmed;
        } else {
            return { ok: false, detail: "SCIM User 'handle' must be a valid non-default exterior actor handle." };
        }
    } else {
        userName = existing?.userName ?? sanitizeActorHandle(id);
    }

    if (userName === undefined || !isValidActorHandle(userName) || isDefaultExteriorActor(userName)) {
        return { ok: false, detail: "SCIM User 'userName' could not be resolved to a valid non-default actor handle." };
    }

    let scimName: ScimName | undefined;
    let shorthandNameDisplay: string | undefined;
    const explicitScimNameClear =
        mode === "merge" &&
        hasOwn("name") &&
        (raw.name === null || (isPlainJsonObject(raw.name) && Object.keys(raw.name).length === 0));
    if (raw.name !== undefined && raw.name !== null) {
        if (typeof raw.name === "string") {
            shorthandNameDisplay = raw.name;
        } else if (isPlainJsonObject(raw.name)) {
            const parsedName = normalizeScimNameObject(raw.name);
            if (!parsedName.ok) return parsedName;
            scimName = parsedName.value;
        } else {
            return { ok: false, detail: "SCIM User 'name' must be a SCIM Name object or display-name string." };
        }
    }
    if (
        scimName === undefined &&
        !explicitScimNameClear &&
        !(mode === "merge" && isPlainJsonObject(raw.name)) &&
        (mode === "upsertClaims" || mode === "merge") &&
        existing?.name !== undefined
    ) {
        scimName = structuredClone(existing.name);
    }

    let displayName: string | undefined;
    const explicitDisplayClear =
        mode === "merge" &&
        ((hasOwn("displayName") &&
            (raw.displayName === null ||
                (typeof raw.displayName === "string" && raw.displayName.trim().length === 0))) ||
            (hasOwn("name") && typeof raw.name === "string" && raw.name.trim().length === 0));
    const rawDisplayCandidate =
        raw.displayName !== undefined && raw.displayName !== null ? raw.displayName : shorthandNameDisplay;
    if (rawDisplayCandidate !== undefined) {
        if (typeof rawDisplayCandidate !== "string") {
            return { ok: false, detail: "SCIM User 'displayName' must be a string." };
        }
        if (hasAsciiControl(rawDisplayCandidate) || !rawDisplayCandidate.isWellFormed()) {
            return {
                ok: false,
                detail: "SCIM User 'displayName' must be well-formed Unicode without ASCII control characters.",
            };
        }
        displayName = sanitizeActorDisplayName(rawDisplayCandidate);
    } else if (!explicitDisplayClear && (mode === "upsertClaims" || mode === "merge")) {
        displayName = existing?.displayName;
    }

    if (raw.active !== undefined && typeof raw.active !== "boolean") {
        return { ok: false, detail: "SCIM User 'active' must be a boolean." };
    }
    const active =
        mode === "upsertClaims" && existing?.active === false
            ? false
            : (raw.active ?? existing?.active ?? true);

    let photos: ScimPhoto[] | undefined;
    const hasPhotoInput = hasOwn("photos") || hasOwn("picture") || hasOwn("avatarUrl");
    const explicitPhotoClear =
        mode === "merge" &&
        ((hasOwn("photos") && (raw.photos === null || (Array.isArray(raw.photos) && raw.photos.length === 0))) ||
            (hasOwn("picture") && (raw.picture === null || raw.picture === "")) ||
            (hasOwn("avatarUrl") && (raw.avatarUrl === null || raw.avatarUrl === "")));
    if (explicitPhotoClear) {
        photos = undefined;
    } else if (raw.photos !== undefined && raw.photos !== null) {
        const parsedPhotos = normalizeMultiValuedList(raw.photos, "photos", { photoUrl: true });
        if (!parsedPhotos.ok) return parsedPhotos;
        photos = parsedPhotos.value;
    } else if (raw.picture !== undefined && raw.picture !== null) {
        if (typeof raw.picture !== "string" || !isValidActorPhotoUrl(raw.picture.trim())) {
            return {
                ok: false,
                detail: "SCIM User 'picture' must be an https://, loopback http://, or single-slash root-relative URL.",
            };
        }
        photos = [{ value: raw.picture.trim(), type: "photo", primary: true }];
    } else if (raw.avatarUrl !== undefined && raw.avatarUrl !== null) {
        if (typeof raw.avatarUrl !== "string" || !isValidActorPhotoUrl(raw.avatarUrl.trim())) {
            return {
                ok: false,
                detail: "SCIM User 'avatarUrl' must be an https://, loopback http://, or single-slash root-relative URL.",
            };
        }
        photos = [{ value: raw.avatarUrl.trim(), type: "photo", primary: true }];
    } else if (!hasPhotoInput && (mode === "upsertClaims" || mode === "merge") && existing?.photos !== undefined) {
        photos = structuredClone(existing.photos);
    }

    let profileUrl: string | undefined;
    const hasProfileUrlInput = hasOwn("profileUrl");
    const explicitProfileUrlClear =
        mode === "merge" && hasProfileUrlInput && (raw.profileUrl === null || raw.profileUrl === "");
    if (!explicitProfileUrlClear && raw.profileUrl !== undefined && raw.profileUrl !== null) {
        if (typeof raw.profileUrl !== "string" || !isValidActorPhotoUrl(raw.profileUrl.trim())) {
            return {
                ok: false,
                detail: "SCIM User 'profileUrl' must be an https://, loopback http://, or single-slash root-relative URL.",
            };
        }
        profileUrl = raw.profileUrl.trim();
    } else if (!hasProfileUrlInput && (mode === "upsertClaims" || mode === "merge")) {
        profileUrl = existing?.profileUrl;
    }

    let timezone: string | undefined;
    const hasTimezoneInput = hasOwn("timezone") || hasOwn("zoneinfo");
    const rawTimezone = raw.timezone !== undefined && raw.timezone !== null ? raw.timezone : raw.zoneinfo;
    if (rawTimezone !== undefined && rawTimezone !== null) {
        if (typeof rawTimezone !== "string") {
            return { ok: false, detail: "SCIM User 'timezone' must be a valid IANA time zone string." };
        }
        const trimmedTz = rawTimezone.trim();
        if (trimmedTz.length > 0) {
            if (!isValidIanaTimeZone(trimmedTz)) {
                return { ok: false, detail: `SCIM User timezone '${trimmedTz}' is not a valid IANA time zone.` };
            }
            timezone = trimmedTz;
        }
    } else if (!hasTimezoneInput && (mode === "upsertClaims" || mode === "merge")) {
        timezone = existing?.timezone;
    }

    const externalId = normalizeOptionalCleanString(raw.externalId, "externalId", 256);
    if (!externalId.ok) return externalId;
    const nickName = normalizeOptionalCleanString(raw.nickName, "nickName", 256);
    if (!nickName.ok) return nickName;
    const title = normalizeOptionalCleanString(raw.title, "title", 256);
    if (!title.ok) return title;
    const userType = normalizeOptionalCleanString(raw.userType, "userType", 256);
    if (!userType.ok) return userType;
    const preferredLanguage = normalizeOptionalCleanString(raw.preferredLanguage, "preferredLanguage", 64);
    if (!preferredLanguage.ok) return preferredLanguage;
    const locale = normalizeOptionalCleanString(raw.locale, "locale", 64);
    if (!locale.ok) return locale;

    const emails = normalizeMultiValuedList(raw.emails, "emails");
    if (!emails.ok) return emails;
    const phoneNumbers = normalizeMultiValuedList(raw.phoneNumbers, "phoneNumbers");
    if (!phoneNumbers.ok) return phoneNumbers;
    const ims = normalizeMultiValuedList(raw.ims, "ims");
    if (!ims.ok) return ims;
    const entitlements = normalizeMultiValuedList(raw.entitlements, "entitlements");
    if (!entitlements.ok) return entitlements;
    const roles = normalizeMultiValuedList(raw.roles, "roles");
    if (!roles.ok) return roles;
    const x509Certificates = normalizeMultiValuedList(raw.x509Certificates, "x509Certificates");
    if (!x509Certificates.ok) return x509Certificates;
    const groups = normalizeGroupsList(raw.groups);
    if (!groups.ok) return groups;
    const addresses = normalizeAddressesList(raw.addresses);
    if (!addresses.ok) return addresses;

    let rawMeta: Record<string, unknown> | undefined;
    if (raw.meta !== undefined && raw.meta !== null) {
        if (!isPlainJsonObject(raw.meta)) {
            return { ok: false, detail: "SCIM User 'meta' must be a SCIM Meta object." };
        }
        for (const key of Object.keys(raw.meta)) {
            if (!SCIM_META_KEYS.has(key)) {
                return { ok: false, detail: `SCIM User 'meta' contains unknown property '${key}'.` };
            }
        }
        if (raw.meta.resourceType !== undefined && raw.meta.resourceType !== "User") {
            return { ok: false, detail: "SCIM User 'meta.resourceType' must equal 'User'." };
        }
        if (raw.meta.created !== undefined) {
            if (typeof raw.meta.created !== "string" || Number.isNaN(Date.parse(raw.meta.created))) {
                return { ok: false, detail: "SCIM User 'meta.created' must be a valid RFC 3339 timestamp." };
            }
        }
        if (raw.meta.lastModified !== undefined) {
            if (typeof raw.meta.lastModified !== "string" || Number.isNaN(Date.parse(raw.meta.lastModified))) {
                return { ok: false, detail: "SCIM User 'meta.lastModified' must be a valid RFC 3339 timestamp." };
            }
        }
        if (raw.meta.location !== undefined && !isCleanBoundedString(raw.meta.location, 2048)) {
            return { ok: false, detail: "SCIM User 'meta.location' must be a non-empty string." };
        }
        if (raw.meta.version !== undefined && !isCleanBoundedString(raw.meta.version, 128)) {
            return { ok: false, detail: "SCIM User 'meta.version' must be a non-empty string." };
        }
        rawMeta = raw.meta;
    }

    const mergedExtensions: Record<string, Record<string, unknown>> = {};
    if ((mode === "upsertClaims" || mode === "merge") && existing !== undefined) {
        for (const key of Object.keys(existing)) {
            if (clearedExtensions.has(key)) continue;
            if (!SCIM_CORE_USER_KEYS.has(key) && isScimExtensionUri(key) && isPlainJsonObject(existing[key])) {
                mergedExtensions[key] = structuredClone(existing[key]);
            }
        }
    }
    for (const [extUri, extObj] of Object.entries(incomingExtensions)) {
        const prev = mergedExtensions[extUri];
        mergedExtensions[extUri] =
            prev !== undefined
                ? (mode === "upsertClaims" ? { ...extObj, ...prev } : { ...prev, ...extObj })
                : extObj;
    }

    const extensionUris = Object.keys(mergedExtensions).toSorted();
    const created =
        existing?.meta?.created ??
        (typeof rawMeta?.created === "string" ? rawMeta.created : now);
    const metaLocation =
        typeof rawMeta?.location === "string"
            ? rawMeta.location
            : mode === "upsertClaims" || (mode === "merge" && rawMeta?.location === undefined)
              ? existing?.meta?.location
              : undefined;
    const metaVersion =
        typeof rawMeta?.version === "string"
            ? rawMeta.version
            : existing?.meta?.version;

    const preserveIfOmitted = (key: string): boolean =>
        mode === "upsertClaims" || (mode === "merge" && !hasOwn(key));
    const resolveListField = <T>(
        key: string,
        incoming: T[] | undefined,
        prev: readonly T[] | undefined,
    ): T[] | undefined => {
        if (mode === "merge" && hasOwn(key)) {
            return incoming !== undefined && incoming.length > 0 ? incoming : undefined;
        }
        if (incoming !== undefined) return incoming;
        if (preserveIfOmitted(key) && prev !== undefined) return structuredClone([...prev]);
        return undefined;
    };

    const resolvedExternalId = externalId.value ?? (preserveIfOmitted("externalId") ? existing?.externalId : undefined);
    const resolvedNickName = nickName.value ?? (preserveIfOmitted("nickName") ? existing?.nickName : undefined);
    const resolvedTitle = title.value ?? (preserveIfOmitted("title") ? existing?.title : undefined);
    const resolvedUserType = userType.value ?? (preserveIfOmitted("userType") ? existing?.userType : undefined);
    const resolvedPreferredLanguage =
        preferredLanguage.value ?? (preserveIfOmitted("preferredLanguage") ? existing?.preferredLanguage : undefined);
    const resolvedLocale = locale.value ?? (preserveIfOmitted("locale") ? existing?.locale : undefined);
    const resolvedEmails = resolveListField("emails", emails.value, existing?.emails);
    const resolvedPhoneNumbers = resolveListField("phoneNumbers", phoneNumbers.value, existing?.phoneNumbers);
    const resolvedIms = resolveListField("ims", ims.value, existing?.ims);
    const resolvedAddresses = resolveListField("addresses", addresses.value, existing?.addresses);
    const resolvedGroups = resolveListField("groups", groups.value, existing?.groups);
    const resolvedRoles =
        mode === "upsertClaims"
            ? (existing?.roles !== undefined ? structuredClone(existing.roles) : roles.value)
            : resolveListField("roles", roles.value, existing?.roles);
    const resolvedEntitlements =
        mode === "upsertClaims"
            ? (existing?.entitlements !== undefined ? structuredClone(existing.entitlements) : entitlements.value)
            : resolveListField("entitlements", entitlements.value, existing?.entitlements);
    const resolvedCerts = resolveListField("x509Certificates", x509Certificates.value, existing?.x509Certificates);

    const user: ScimUser = {
        schemas: [SCIM_CORE_USER_SCHEMA, ...extensionUris],
        id,
        ...(resolvedExternalId !== undefined ? { externalId: resolvedExternalId } : {}),
        userName,
        ...(scimName !== undefined ? { name: scimName } : {}),
        ...(displayName !== undefined ? { displayName } : {}),
        ...(resolvedNickName !== undefined ? { nickName: resolvedNickName } : {}),
        ...(profileUrl !== undefined ? { profileUrl } : {}),
        ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
        ...(resolvedUserType !== undefined ? { userType: resolvedUserType } : {}),
        ...(resolvedPreferredLanguage !== undefined ? { preferredLanguage: resolvedPreferredLanguage } : {}),
        ...(resolvedLocale !== undefined ? { locale: resolvedLocale } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
        active,
        ...(resolvedEmails !== undefined ? { emails: resolvedEmails } : {}),
        ...(resolvedPhoneNumbers !== undefined ? { phoneNumbers: resolvedPhoneNumbers } : {}),
        ...(resolvedIms !== undefined ? { ims: resolvedIms } : {}),
        ...(photos !== undefined ? { photos } : {}),
        ...(resolvedAddresses !== undefined ? { addresses: resolvedAddresses } : {}),
        ...(resolvedGroups !== undefined ? { groups: resolvedGroups } : {}),
        ...(resolvedEntitlements !== undefined ? { entitlements: resolvedEntitlements } : {}),
        ...(resolvedRoles !== undefined ? { roles: resolvedRoles } : {}),
        ...(resolvedCerts !== undefined ? { x509Certificates: resolvedCerts } : {}),
        meta: {
            resourceType: "User",
            created,
            lastModified: now,
            ...(metaLocation !== undefined ? { location: metaLocation } : {}),
            ...(metaVersion !== undefined ? { version: metaVersion } : {}),
        },
        ...Object.fromEntries(extensionUris.map((uri) => [uri, mergedExtensions[uri]])),
    };

    const semanticIssue = validateScimUserSemantics(user);
    if (semanticIssue !== null) {
        return { ok: false, detail: `${semanticIssue.path}: ${semanticIssue.message}` };
    }
    return { ok: true, user };
};

/**
 * {§contract-representations} Projects a stored `ScimUser` workspace actor record to its public
 * participant view (`schemas: [SCIM_CORE_USER_SCHEMA]` + core display/directory attributes),
 * stripping URI-namespaced extension objects and private contact/credential fields (`externalId`,
 * `emails`, `phoneNumbers`, `ims`, `addresses`, `entitlements`, `x509Certificates`).
 */
export const projectPublicScimUser = (user: ScimUser): ScimUser => ({
    schemas: [SCIM_CORE_USER_SCHEMA],
    id: user.id,
    userName: user.userName,
    ...(user.name !== undefined ? { name: structuredClone(user.name) } : {}),
    ...(user.displayName !== undefined ? { displayName: user.displayName } : {}),
    ...(user.nickName !== undefined ? { nickName: user.nickName } : {}),
    ...(user.profileUrl !== undefined ? { profileUrl: user.profileUrl } : {}),
    ...(user.title !== undefined ? { title: user.title } : {}),
    ...(user.userType !== undefined ? { userType: user.userType } : {}),
    ...(user.preferredLanguage !== undefined ? { preferredLanguage: user.preferredLanguage } : {}),
    ...(user.locale !== undefined ? { locale: user.locale } : {}),
    ...(user.timezone !== undefined ? { timezone: user.timezone } : {}),
    ...(user.active !== undefined ? { active: user.active } : {}),
    ...(user.photos !== undefined ? { photos: structuredClone(user.photos) } : {}),
    ...(user.roles !== undefined ? { roles: structuredClone(user.roles) } : {}),
    ...(user.groups !== undefined ? { groups: structuredClone(user.groups) } : {}),
    ...(user.meta !== undefined ? { meta: structuredClone(user.meta) } : {}),
});
