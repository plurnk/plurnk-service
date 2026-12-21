// {§skills-sources} {§mcp-declarative-skills} — SEP-2640 MCP skill tree that eagerly persists
// SKILL.md and the advertised resource manifest at preparation, then lazily fetches, verifies,
// and caches non-SKILL.md resource bytes on demand.
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { SkillDirectory, type SkillDocument, type SkillTree } from "@plurnk/plurnk-agent-skills";
import { isRecord } from "@plurnk/plurnk-contracts";
import type { ByteSource } from "@plurnk/plurnk-schemes";
import { actionError, messageOf } from "./problems.ts";
import { isFile, isInsidePath } from "./SkillSource.ts";

export interface LazyMcpSkillManifestEntry {
    readonly path: string;
    readonly size?: number;
    readonly mimeType?: string;
}

interface LazyMcpSkillManifest {
    readonly commit: string;
    readonly dynamic: boolean;
    readonly resources: readonly LazyMcpSkillManifestEntry[];
}

export type FetchMcpSkillAsset = (
    relPath: string,
) => Promise<
    | { readonly found: true; readonly base64: string; readonly mimeType?: string }
    | { readonly found: false }
>;

const isSafeRelativePath = (directory: string, relPath: string): boolean => {
    if (relPath.length === 0 || relPath.startsWith("/") || relPath.endsWith("/")) return false;
    const segments = relPath.split("/");
    if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) return false;
    return isInsidePath(directory, resolve(directory, relPath));
};

export default class LazyMcpSkillTree implements SkillTree {
    readonly #skillDirectory: SkillDirectory;
    readonly #dynamic: boolean;
    readonly #manifestByPath: ReadonlyMap<string, LazyMcpSkillManifestEntry>;
    readonly #fetchAsset: FetchMcpSkillAsset;
    readonly #inflight = new Map<string, Promise<boolean>>();

    private constructor({
        skillDirectory,
        dynamic,
        manifestByPath,
        fetchAsset,
    }: {
        readonly skillDirectory: SkillDirectory;
        readonly dynamic: boolean;
        readonly manifestByPath: ReadonlyMap<string, LazyMcpSkillManifestEntry>;
        readonly fetchAsset: FetchMcpSkillAsset;
    }) {
        this.#skillDirectory = skillDirectory;
        this.#dynamic = dynamic;
        this.#manifestByPath = manifestByPath;
        this.#fetchAsset = fetchAsset;
    }

    get document(): SkillDocument {
        return this.#skillDirectory.document;
    }

    get directory(): string {
        return this.#skillDirectory.directory;
    }

    static parseManifestEntries(raw: unknown): readonly LazyMcpSkillManifestEntry[] {
        if (!Array.isArray(raw)) return [];
        const entries: LazyMcpSkillManifestEntry[] = [];
        for (const item of raw) {
            if (!isRecord(item) || typeof item.path !== "string") continue;
            entries.push({
                path: item.path,
                ...(typeof item.size === "number" ? { size: item.size } : {}),
                ...(typeof item.mimeType === "string" && item.mimeType.length > 0
                    ? { mimeType: item.mimeType }
                    : {}),
            });
        }
        return entries;
    }

    static async installManifest({
        alias,
        source,
        root,
        commit,
        dynamic,
        skillMdBase64,
        resources,
        signal,
    }: {
        readonly alias: string;
        readonly source: string;
        readonly root: string;
        readonly commit: string;
        readonly dynamic: boolean;
        readonly skillMdBase64: string;
        readonly resources: readonly LazyMcpSkillManifestEntry[];
        readonly signal?: AbortSignal;
    }): Promise<void> {
        signal?.throwIfAborted();
        const targetDir = join(root, alias);
        const targetManifest = join(root, "manifest.json");
        for (const entry of resources) {
            if (entry.path === "SKILL.md") continue;
            if (!isSafeRelativePath(targetDir, entry.path)) {
                throw actionError(
                    "source-unsafe",
                    422,
                    `'${entry.path}' links outside its skill.`,
                    { path: entry.path, retryable: false },
                );
            }
        }
        await mkdir(root, { recursive: true });
        const holding = await mkdtemp(join(root, ".plurnk-install-"));
        try {
            const stagedDir = join(holding, alias);
            await mkdir(stagedDir, { recursive: true });
            await writeFile(join(stagedDir, "SKILL.md"), Buffer.from(skillMdBase64, "base64"));
            signal?.throwIfAborted();
            let loaded: SkillDirectory;
            try {
                loaded = await SkillDirectory.load(stagedDir);
            } catch (cause) {
                throw actionError(
                    "skill-invalid",
                    422,
                    `Agent Skill '${alias}' in '${source}' is not a valid standard skill: ${messageOf(cause)}`,
                    { name: alias, source, retryable: false },
                    cause,
                );
            }
            if (loaded.document.name !== alias) {
                throw actionError(
                    "skill-not-found",
                    404,
                    `'${source}' carries no Agent Skill named '${alias}'.`,
                    { name: alias, source, retryable: false },
                );
            }
            const manifest: LazyMcpSkillManifest = {
                commit,
                dynamic,
                resources: resources.filter((entry) => entry.path !== "SKILL.md"),
            };
            const stagedManifest = join(holding, "manifest.json");
            await writeFile(stagedManifest, JSON.stringify(manifest), "utf8");
            if (!(await isFile(join(targetDir, "SKILL.md")))) {
                try {
                    await rename(stagedDir, targetDir);
                } catch (cause) {
                    if (!(await isFile(join(targetDir, "SKILL.md")))) throw cause;
                }
            }
            await rename(stagedManifest, targetManifest);
        } finally {
            await rm(holding, { recursive: true, force: true });
        }
    }

    static async load({
        alias,
        directory,
        manifestPath,
        fetchAsset,
    }: {
        readonly alias: string;
        readonly directory: string;
        readonly manifestPath: string;
        readonly fetchAsset: FetchMcpSkillAsset;
    }): Promise<LazyMcpSkillTree> {
        let skillDirectory: SkillDirectory;
        try {
            skillDirectory = await SkillDirectory.load(directory);
        } catch (cause) {
            throw actionError(
                "skill-invalid",
                422,
                `Agent Skill '${alias}' is not a valid standard skill: ${messageOf(cause)}`,
                { name: alias, path: join(directory, "SKILL.md"), retryable: false },
                cause,
            );
        }
        const rawText = await readFile(manifestPath, "utf8");
        const parsed: unknown = JSON.parse(rawText);
        const dynamic = isRecord(parsed) && parsed.dynamic === true;
        const entries = isRecord(parsed) ? LazyMcpSkillTree.parseManifestEntries(parsed.resources) : [];
        const manifestByPath = new Map<string, LazyMcpSkillManifestEntry>();
        for (const entry of entries) {
            if (entry.path === "SKILL.md" || !isSafeRelativePath(directory, entry.path)) continue;
            manifestByPath.set(entry.path, entry);
        }
        return new LazyMcpSkillTree({
            skillDirectory,
            dynamic,
            manifestByPath,
            fetchAsset,
        });
    }

    async list(): Promise<string[]> {
        const union = new Set<string>(await this.#skillDirectory.list());
        for (const relPath of this.#manifestByPath.keys()) {
            union.add(relPath);
        }
        return [...union].toSorted((left, right) => left.localeCompare(right));
    }

    async peekUnmaterialized(
        relPath: string,
    ): Promise<{ readonly size?: number; readonly mimeType?: string } | null> {
        if (relPath === "SKILL.md" || !isSafeRelativePath(this.directory, relPath)) {
            return null;
        }
        const entry = this.#manifestByPath.get(relPath);
        if (entry === undefined) return null;
        if (await isFile(join(this.directory, relPath))) return null;
        return {
            ...(entry.size === undefined ? {} : { size: entry.size }),
            ...(entry.mimeType === undefined ? {} : { mimeType: entry.mimeType }),
        };
    }

    resource(relPath: string): ByteSource {
        const localSource = this.#skillDirectory.resource(relPath);
        return {
            size: async () => {
                const existing = await localSource.size();
                if (existing !== null) return existing;
                const materialized = await this.#ensureMaterialized(relPath);
                if (!materialized) return null;
                return await this.#skillDirectory.resource(relPath).size();
            },
            read: async (start, end) => {
                const existing = await localSource.size();
                if (existing === null) {
                    const materialized = await this.#ensureMaterialized(relPath);
                    if (!materialized) {
                        const err = new Error(`ENOENT: no such skill resource '${relPath}'`) as NodeJS.ErrnoException;
                        err.code = "ENOENT";
                        throw err;
                    }
                }
                return await this.#skillDirectory.resource(relPath).read(start, end);
            },
        };
    }

    async #ensureMaterialized(relPath: string): Promise<boolean> {
        if (relPath === "SKILL.md") {
            return await isFile(join(this.directory, "SKILL.md"));
        }
        if (!isSafeRelativePath(this.directory, relPath)) {
            return false;
        }
        if (!this.#dynamic && !this.#manifestByPath.has(relPath)) {
            return false;
        }
        const targetPath = join(this.directory, relPath);
        if (await isFile(targetPath)) {
            return true;
        }
        const pending = this.#inflight.get(relPath);
        if (pending !== undefined) {
            return await pending;
        }
        const fetchWork = (async (): Promise<boolean> => {
            if (await isFile(targetPath)) return true;
            const fetched = await this.#fetchAsset(relPath);
            if (!fetched.found) return false;
            await mkdir(dirname(targetPath), { recursive: true });
            const tempPath = join(
                dirname(this.directory),
                `.plurnk-part-${randomBytes(6).toString("hex")}`,
            );
            try {
                await writeFile(tempPath, Buffer.from(fetched.base64, "base64"));
                await rename(tempPath, targetPath);
            } catch (cause) {
                await rm(tempPath, { force: true }).catch(() => undefined);
                throw cause;
            }
            return true;
        })();
        this.#inflight.set(relPath, fetchWork);
        try {
            return await fetchWork;
        } finally {
            this.#inflight.delete(relPath);
        }
    }
}
