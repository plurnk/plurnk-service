// {§mcp-http-server} — SEP-2640 (`io.modelcontextprotocol/skills`) workspace `skill://` catalog projection on `/mcp`.

import { createHash } from "node:crypto";
import {
    ProtocolError,
    ProtocolErrorCode,
    ResourceNotFoundError,
    type McpServer,
    type Resource,
} from "@modelcontextprotocol/server";
import {
    DIRECTORY_MIME_TYPE,
    SkillsExtension,
    skillEntry,
    type Skill,
    type SkillReadResult,
    type SkillSource,
} from "@modelcontextprotocol/server/ext/skills";
import type { ApplicationPort } from "@plurnk/plurnk-contracts/port";
import type { McpRouteTarget } from "./EventBus.ts";

const CURSOR_PREFIX = "after:";
const UTF8_ENCODER = new TextEncoder();

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
    md: "text/markdown",
    markdown: "text/markdown",
    txt: "text/plain",
    conf: "text/plain",
    service: "text/plain",
    socket: "text/plain",
    defaults: "text/plain",
    json: "application/json",
    yaml: "application/yaml",
    yml: "application/yaml",
    py: "text/x-python",
    sh: "application/x-sh",
    bash: "application/x-sh",
    js: "text/javascript",
    mjs: "text/javascript",
    ts: "text/typescript",
    html: "text/html",
    css: "text/css",
    csv: "text/csv",
    xml: "application/xml",
    plist: "application/xml",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf",
};

interface SkillCatalogFileMeta {
    readonly uri: string;
    readonly alias: string;
    readonly relPath: string;
    readonly size: number;
    readonly digest: string;
    readonly mimeType: string;
    readonly immutableBytes?: Uint8Array;
}

interface BuiltSkillItem {
    readonly alias: string;
    readonly skill: Skill;
    readonly files: readonly SkillCatalogFileMeta[];
    readonly manifestSize: number;
}

interface WorkspaceSkillSnapshot {
    readonly orderedSkills: readonly Skill[];
    readonly skillsByUri: ReadonlyMap<string, Skill>;
    readonly filesByUri: ReadonlyMap<string, SkillCatalogFileMeta>;
    readonly dirsByUri: ReadonlyMap<string, readonly Resource[]>;
    readonly listedResources: readonly Resource[];
}

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const sha256Digest = (bytes: Uint8Array): string =>
    `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const decodeUtf8Lossless = (bytes: Uint8Array): string | undefined => {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return undefined;
    }
};

const mimeTypeForPath = (relPath: string): string => {
    const base = relPath.slice(relPath.lastIndexOf("/") + 1);
    const dot = base.lastIndexOf(".");
    if (dot < 0) return "application/octet-stream";
    const ext = base.slice(dot + 1).toLowerCase();
    return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
};

const encodeSkillUri = (alias: string, relPath?: string): string => {
    const host = alias.toLowerCase();
    if (relPath === undefined || relPath.length === 0) {
        return `skill://${host}`;
    }
    const encodedSegments = relPath
        .split("/")
        .filter((s) => s.length > 0)
        .map((seg) => encodeURIComponent(seg));
    return `skill://${host}/${encodedSegments.join("/")}`;
};

const normalizeLookupUri = (rawUri: string): string | null => {
    let parsed: URL;
    try {
        parsed = new URL(rawUri);
    } catch {
        return null;
    }
    if (
        parsed.protocol !== "skill:" ||
        parsed.hostname.length === 0 ||
        parsed.username.length > 0 ||
        parsed.password.length > 0 ||
        parsed.port.length > 0 ||
        parsed.search.length > 0 ||
        parsed.hash.length > 0
    ) {
        return null;
    }
    const trimmedPath = parsed.pathname.replace(/\/+$/u, "");
    if (trimmedPath.length === 0) {
        return `skill://${parsed.hostname.toLowerCase()}`;
    }
    const segments = trimmedPath.slice(1).split("/");
    const normalizedSegments: string[] = [];
    for (const seg of segments) {
        if (seg.length === 0 || seg === "." || seg === "..") return null;
        try {
            const decoded = decodeURIComponent(seg);
            if (decoded.length === 0 || decoded === "." || decoded === ".." || decoded.includes("/")) {
                return null;
            }
            normalizedSegments.push(encodeURIComponent(decoded));
        } catch {
            return null;
        }
    }
    return `skill://${parsed.hostname.toLowerCase()}/${normalizedSegments.join("/")}`;
};

const decodeCursor = (cursor: string): string | null => {
    try {
        const text = Buffer.from(cursor, "base64url").toString("utf8");
        return text.startsWith(CURSOR_PREFIX) ? text.slice(CURSOR_PREFIX.length) : null;
    } catch {
        return null;
    }
};

const sliceAfterCursor = <T>(
    items: readonly T[],
    cursor: string | undefined,
    keyOf: (item: T) => string,
): T[] => {
    if (cursor === undefined) {
        return [...items];
    }
    const after = decodeCursor(cursor);
    if (after === null) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid cursor");
    }
    const idx = items.findIndex((item) => compareStrings(keyOf(item), after) > 0);
    return idx === -1 ? [] : items.slice(idx);
};

const assembleWorkspaceSnapshot = (builtItems: readonly BuiltSkillItem[]): WorkspaceSkillSnapshot => {
    const orderedItems = [...builtItems].toSorted((a, b) => compareStrings(a.skill.uri, b.skill.uri));
    const orderedSkills = orderedItems.map((item) => item.skill);
    const skillsByUri = new Map<string, Skill>(orderedSkills.map((skill) => [skill.uri, skill]));
    const filesByUri = new Map<string, SkillCatalogFileMeta>();
    const dirsMap = new Map<string, Map<string, Resource>>();

    const ensureDir = (dirUri: string): Map<string, Resource> => {
        let existing = dirsMap.get(dirUri);
        if (existing === undefined) {
            existing = new Map<string, Resource>();
            dirsMap.set(dirUri, existing);
        }
        return existing;
    };

    for (const item of orderedItems) {
        const rootDirUri = encodeSkillUri(item.alias);
        ensureDir(rootDirUri);
        for (const file of item.files) {
            filesByUri.set(file.uri, file);
            const parts = file.relPath.split("/").filter((s) => s.length > 0);
            let parentUri = rootDirUri;
            for (let i = 0; i < parts.length - 1; i += 1) {
                const folderName = parts[i];
                if (folderName === undefined) continue;
                const folderRel = parts.slice(0, i + 1).join("/");
                const folderUri = encodeSkillUri(item.alias, folderRel);
                ensureDir(parentUri).set(folderUri, {
                    uri: folderUri,
                    name: folderName,
                    mimeType: DIRECTORY_MIME_TYPE,
                });
                ensureDir(folderUri);
                parentUri = folderUri;
            }
            const fileName = parts.at(-1) ?? file.relPath;
            ensureDir(parentUri).set(file.uri, {
                uri: file.uri,
                name: fileName,
                mimeType: file.mimeType,
                size: file.size,
            });
        }
    }

    const dirsByUri = new Map<string, readonly Resource[]>();
    for (const [dirUri, children] of dirsMap) {
        dirsByUri.set(
            dirUri,
            [...children.values()].toSorted((a, b) => compareStrings(a.uri, b.uri)),
        );
    }

    const listedResources: Resource[] = orderedItems.map((item) => ({
        uri: item.skill.uri,
        name: item.skill.frontmatter.name,
        description: item.skill.frontmatter.description,
        mimeType: "text/markdown",
        size: item.manifestSize,
    }));

    return {
        orderedSkills,
        skillsByUri,
        filesByUri,
        dirsByUri,
        listedResources,
    };
};

export class CatalogSkillCache {
    readonly #snapshots = new Map<number, Promise<WorkspaceSkillSnapshot>>();
    #hostPlurnkSkill: Promise<BuiltSkillItem | null> | null = null;

    clear(): void {
        this.#snapshots.clear();
        this.#hostPlurnkSkill = null;
    }

    invalidate(workspaceId: number): void {
        this.#snapshots.delete(workspaceId);
    }

    attachServerSkills(args: {
        readonly seam: ApplicationPort;
        readonly server: McpServer;
        readonly getTarget: () => McpRouteTarget;
    }): void {
        const { seam, server, getTarget } = args;
        const source: SkillSource = {
            list: async ({ cursor }) => {
                const snapshot = await this.#readSnapshot(seam, getTarget().workspaceId);
                return { skills: sliceAfterCursor(snapshot.orderedSkills, cursor, (skill) => skill.uri) };
            },
            get: async (uri) => {
                const normalized = normalizeLookupUri(uri);
                if (normalized === null) return undefined;
                const snapshot = await this.#readSnapshot(seam, getTarget().workspaceId);
                return snapshot.skillsByUri.get(normalized);
            },
            read: async (uri) => this.#readSkillResource(seam, getTarget(), uri),
            readDirectory: async (uri, { cursor }) => {
                const normalized = normalizeLookupUri(uri);
                if (normalized === null) return undefined;
                const snapshot = await this.#readSnapshot(seam, getTarget().workspaceId);
                const children = snapshot.dirsByUri.get(normalized);
                if (children === undefined) return undefined;
                return { resources: sliceAfterCursor(children, cursor, (res) => res.uri) };
            },
            listResources: async () => {
                const snapshot = await this.#readSnapshot(seam, getTarget().workspaceId);
                return [...snapshot.listedResources];
            },
        };
        const ext = new SkillsExtension({
            source,
            baseUri: "skill://",
            onWarning: () => {},
        });
        ext.attach(server);
    }

    #readSnapshot(seam: ApplicationPort, workspaceId: number | null): Promise<WorkspaceSkillSnapshot> {
        if (workspaceId === null) {
            return Promise.resolve(assembleWorkspaceSnapshot([]));
        }
        const existing = this.#snapshots.get(workspaceId);
        if (existing !== undefined) return existing;
        const pending = this.#buildWorkspaceSnapshot(seam, workspaceId).catch((error: unknown) => {
            if (this.#snapshots.get(workspaceId) === pending) {
                this.#snapshots.delete(workspaceId);
            }
            throw error;
        });
        this.#snapshots.set(workspaceId, pending);
        return pending;
    }

    async #buildWorkspaceSnapshot(
        seam: ApplicationPort,
        workspaceId: number,
    ): Promise<WorkspaceSkillSnapshot> {
        if (seam.readSkillTrees === undefined || seam.readSkillFileBytes === undefined) {
            return assembleWorkspaceSnapshot([]);
        }
        const trees = await seam.readSkillTrees({ workspaceId });
        const builtItems: BuiltSkillItem[] = [];
        for (const { alias, paths } of trees) {
            if (alias === "plurnk") {
                const hostBuilt = await this.#ensureHostPlurnkSkill(seam, workspaceId, paths);
                if (hostBuilt !== null) builtItems.push(hostBuilt);
                continue;
            }
            const built = await this.#buildSingleSkill(seam, workspaceId, alias, paths, false);
            if (built !== null) builtItems.push(built);
        }
        return assembleWorkspaceSnapshot(builtItems);
    }

    #ensureHostPlurnkSkill(
        seam: ApplicationPort,
        workspaceId: number,
        paths: readonly string[],
    ): Promise<BuiltSkillItem | null> {
        if (this.#hostPlurnkSkill !== null) return this.#hostPlurnkSkill;
        const pending = this.#buildSingleSkill(seam, workspaceId, "plurnk", paths, true).catch((error: unknown) => {
            if (this.#hostPlurnkSkill === pending) this.#hostPlurnkSkill = null;
            throw error;
        });
        this.#hostPlurnkSkill = pending;
        return pending;
    }

    async #buildSingleSkill(
        seam: ApplicationPort,
        workspaceId: number,
        alias: string,
        paths: readonly string[],
        retainImmutableBytes: boolean,
    ): Promise<BuiltSkillItem | null> {
        if (seam.readSkillFileBytes === undefined) return null;
        const cleanPaths = paths
            .map((p) => p.replace(/^\/+/u, ""))
            .filter(
                (p) =>
                    p.length > 0 &&
                    !p.split("/").some((seg) => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith(".")) ||
                    p === "configuration/.env.defaults",
            );
        if (!cleanPaths.includes("SKILL.md")) return null;

        const filesRecord: Record<string, Uint8Array> = {};
        const fileMetas: SkillCatalogFileMeta[] = [];
        let manifestSize = 0;

        const loaded = await Promise.all(
            cleanPaths.map(async (relPath) => {
                const bytes = await seam.readSkillFileBytes!({ workspaceId, alias, path: relPath });
                return { relPath, bytes };
            }),
        );

        for (const { relPath, bytes } of loaded) {
            if (bytes === null) continue;
            filesRecord[relPath] = bytes;
            if (relPath === "SKILL.md") manifestSize = bytes.byteLength;
            fileMetas.push({
                uri: encodeSkillUri(alias, relPath),
                alias,
                relPath,
                size: bytes.byteLength,
                digest: sha256Digest(bytes),
                mimeType: mimeTypeForPath(relPath),
                ...(retainImmutableBytes ? { immutableBytes: bytes } : {}),
            });
        }

        if (!Object.hasOwn(filesRecord, "SKILL.md")) return null;

        try {
            const skill = await skillEntry(alias, filesRecord, { baseUri: "skill://" });
            return {
                alias,
                skill,
                files: fileMetas,
                manifestSize,
            };
        } catch {
            return null;
        }
    }

    async #readSkillResource(
        seam: ApplicationPort,
        target: McpRouteTarget,
        rawUri: string,
    ): Promise<SkillReadResult | undefined> {
        const normalized = normalizeLookupUri(rawUri);
        if (normalized === null) return undefined;
        if (target.workspaceId === null) return undefined;
        const workspaceId = target.workspaceId;
        const snapshot = await this.#readSnapshot(seam, workspaceId);
        if (snapshot.dirsByUri.has(normalized)) {
            throw new ResourceNotFoundError(rawUri, `${rawUri} is a directory; use resources/directory/read`);
        }
        const meta = snapshot.filesByUri.get(normalized);
        if (meta === undefined) {
            // Fallback for direct `seam.readEntry` harnesses that do not implement `readSkillTrees`.
            if (seam.readSkillTrees === undefined) {
                const entryRead = await seam.readEntry({
                    workspaceId,
                    ...(target.sessionId !== null ? { sessionId: target.sessionId } : {}),
                    target: normalized,
                });
                const ch =
                    entryRead.entry !== null
                        ? (entryRead.entry.channels.body ?? Object.values(entryRead.entry.channels)[0])
                        : undefined;
                if (ch === undefined) return undefined;
                const bytes = UTF8_ENCODER.encode(ch.content);
                const text = decodeUtf8Lossless(bytes);
                const mimeType = ch.mimetype.length > 0 ? ch.mimetype : "text/plain";
                return text !== undefined ? { text, mimeType } : { bytes, mimeType };
            }
            return undefined;
        }

        const bytes =
            meta.immutableBytes ??
            (await seam.readSkillFileBytes?.({
                workspaceId,
                alias: meta.alias,
                path: meta.relPath,
            })) ??
            null;
        if (bytes === null) {
            this.invalidate(workspaceId);
            return undefined;
        }
        if (bytes.byteLength !== meta.size || sha256Digest(bytes) !== meta.digest) {
            this.invalidate(workspaceId);
            throw new ProtocolError(
                ProtocolErrorCode.InternalError,
                `${rawUri} changed since the skills catalog was loaded`,
            );
        }
        const text = decodeUtf8Lossless(bytes);
        if (text !== undefined) {
            const mimeType = meta.mimeType === "application/octet-stream" ? "text/plain" : meta.mimeType;
            return { text, mimeType };
        }
        return { bytes, mimeType: meta.mimeType };
    }
}
