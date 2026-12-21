// {§mcp-skills} SEP-2640 Skills over MCP: manifest digest computation and verified file materialization.

import { createHash } from "node:crypto";
import { ProtocolError } from "@modelcontextprotocol/client";
import { SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";
import { DIRECTORY_MIME_TYPE, type Skill } from "@modelcontextprotocol/core/ext/skills";
import type ServerConnection from "./client.ts";

interface VerifiedSkillFile {
    readonly path: string;
    readonly base64: string;
}

interface SkillManifestResource {
    readonly path: string;
    readonly uri?: string;
    readonly size?: number;
    readonly mimeType?: string;
}

export const computeSkillCommit = (skill: Skill, skillMdBytes?: Uint8Array): string => {
    const hash = createHash("sha256");
    if (Array.isArray(skill.resources)) {
        hash.update(
            JSON.stringify({
                uri: skill.uri,
                frontmatter: skill.frontmatter,
                resources: [...skill.resources]
                    .map((r) => ({ uri: r.uri, digest: r.digest, size: r.size }))
                    .toSorted((a, b) => a.uri.localeCompare(b.uri)),
            }),
        );
    } else {
        hash.update(
            JSON.stringify({
                uri: skill.uri,
                frontmatter: skill.frontmatter,
                skillMdSha256:
                    skillMdBytes !== undefined
                        ? createHash("sha256").update(skillMdBytes).digest("hex")
                        : null,
            }),
        );
    }
    return hash.digest("hex");
};

const isSafeRelativeSkillPath = (relPath: string): boolean => {
    if (relPath.length === 0 || relPath.startsWith("/") || relPath.endsWith("/")) return false;
    const segments = relPath.split("/");
    return segments.length > 0 && !segments.some((seg) => seg.length === 0 || seg === "." || seg === "..");
};

const relativePathFromSkillUri = (skillUri: string, resourceUri: string): string => {
    const rootPrefix = skillUri.endsWith("/SKILL.md")
        ? skillUri.slice(0, skillUri.length - "SKILL.md".length)
        : skillUri;
    if (!resourceUri.startsWith(rootPrefix)) {
        throw new Error(`Skill resource '${resourceUri}' is outside skill root '${rootPrefix}'.`);
    }
    const rawRel = resourceUri.slice(rootPrefix.length);
    const segments = rawRel.split("/").map((seg) => decodeURIComponent(seg));
    if (segments.length === 0 || segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
        throw new Error(`Invalid relative skill resource path '${rawRel}'.`);
    }
    return segments.join("/");
};

const collectDynamicManifestResources = async (
    connection: ServerConnection,
    skill: Skill,
    signal?: AbortSignal,
): Promise<SkillManifestResource[]> => {
    const rootDirUri = skill.uri.endsWith("/SKILL.md")
        ? skill.uri.slice(0, skill.uri.length - "/SKILL.md".length)
        : skill.uri;
    const visitedDirs = new Set<string>();
    const out: SkillManifestResource[] = [];
    const walkDir = async (dirUri: string, prefix: string): Promise<void> => {
        if (visitedDirs.has(dirUri)) return;
        visitedDirs.add(dirUri);
        const { directoryRead, resources } = await connection.readSkillDirectory(dirUri, signal);
        if (!directoryRead) return;
        for (const res of resources) {
            if (res.uri === skill.uri || (prefix === "" && res.name === "SKILL.md")) continue;
            if (res.name.length === 0 || res.name === "." || res.name === ".." || res.name.includes("/")) {
                throw new Error(`Invalid directory child name '${res.name}' in '${dirUri}'.`);
            }
            if (res.mimeType === DIRECTORY_MIME_TYPE) {
                await walkDir(res.uri, `${prefix}${res.name}/`);
            } else {
                out.push({
                    path: `${prefix}${res.name}`,
                    uri: res.uri,
                    ...(typeof res.mimeType === "string" && res.mimeType.length > 0 ? { mimeType: res.mimeType } : {}),
                });
            }
        }
    };
    await walkDir(rootDirUri, "");
    return out;
};

export const fetchVerifiedSkillManifest = async (
    connection: ServerConnection,
    skill: Skill,
    signal?: AbortSignal,
): Promise<{
    readonly commit: string;
    readonly skillMdBase64: string;
    readonly resources: readonly SkillManifestResource[];
}> => {
    const mainFile = await connection.readSkill(skill, undefined, signal);
    const commit = computeSkillCommit(skill, mainFile.bytes);
    const skillMdBase64 = Buffer.from(mainFile.bytes).toString("base64");
    const resources: SkillManifestResource[] = [];
    if (Array.isArray(skill.resources)) {
        for (const entry of skill.resources) {
            if (entry.uri === skill.uri) continue;
            const relPath = relativePathFromSkillUri(skill.uri, entry.uri);
            if (relPath === "SKILL.md") continue;
            resources.push({
                path: relPath,
                uri: entry.uri,
                ...(typeof entry.size === "number" ? { size: entry.size } : {}),
                ...(typeof entry.mimeType === "string" && entry.mimeType.length > 0 ? { mimeType: entry.mimeType } : {}),
            });
        }
    } else {
        resources.push(...(await collectDynamicManifestResources(connection, skill, signal)));
    }
    resources.sort((a, b) => a.path.localeCompare(b.path));
    return { commit, skillMdBase64, resources };
};

export const fetchVerifiedSkillAsset = async (
    connection: ServerConnection,
    skill: Skill,
    relPath: string,
    signal?: AbortSignal,
): Promise<
    | {
          readonly found: true;
          readonly file: {
              readonly path: string;
              readonly base64: string;
              readonly mimeType?: string;
          };
      }
    | { readonly found: false }
> => {
    if (!isSafeRelativeSkillPath(relPath)) {
        return { found: false };
    }
    if (relPath === "SKILL.md") {
        const mainFile = await connection.readSkill(skill, undefined, signal);
        return {
            found: true,
            file: {
                path: "SKILL.md",
                base64: Buffer.from(mainFile.bytes).toString("base64"),
                ...(typeof mainFile.mimeType === "string" && mainFile.mimeType.length > 0
                    ? { mimeType: mainFile.mimeType }
                    : {}),
            },
        };
    }
    if (Array.isArray(skill.resources)) {
        const matchedEntry = skill.resources.find(
            (entry) => entry.uri !== skill.uri && relativePathFromSkillUri(skill.uri, entry.uri) === relPath,
        );
        if (matchedEntry === undefined) {
            return { found: false };
        }
        const file = await connection.readSkill(skill, matchedEntry.uri, signal);
        const mimeType = file.mimeType ?? matchedEntry.mimeType;
        return {
            found: true,
            file: {
                path: relPath,
                base64: Buffer.from(file.bytes).toString("base64"),
                ...(typeof mimeType === "string" && mimeType.length > 0 ? { mimeType } : {}),
            },
        };
    }
    try {
        const file = await connection.readSkill(skill, relPath, signal);
        return {
            found: true,
            file: {
                path: relPath,
                base64: Buffer.from(file.bytes).toString("base64"),
                ...(typeof file.mimeType === "string" && file.mimeType.length > 0
                    ? { mimeType: file.mimeType }
                    : {}),
            },
        };
    } catch (cause) {
        if (cause instanceof SkillVerificationError) throw cause;
        if (
            (cause instanceof ProtocolError && cause.code === -32002) ||
            (cause instanceof Error && /(?:resource .* not found|unknown skill resource)/iu.test(cause.message))
        ) {
            return { found: false };
        }
        throw cause;
    }
};

export const fetchVerifiedSkillFiles = async (
    connection: ServerConnection,
    skill: Skill,
    signal?: AbortSignal,
): Promise<{
    readonly commit: string;
    readonly files: ReadonlyArray<{ readonly path: string; readonly base64: string }>;
}> => {
    const manifest = await fetchVerifiedSkillManifest(connection, skill, signal);
    const files: VerifiedSkillFile[] = [
        {
            path: "SKILL.md",
            base64: manifest.skillMdBase64,
        },
    ];
    for (const entry of manifest.resources) {
        signal?.throwIfAborted();
        const ref = Array.isArray(skill.resources) ? (entry.uri ?? entry.path) : entry.path;
        const file = await connection.readSkill(skill, ref, signal);
        files.push({
            path: entry.path,
            base64: Buffer.from(file.bytes).toString("base64"),
        });
    }
    return { commit: manifest.commit, files };
};
