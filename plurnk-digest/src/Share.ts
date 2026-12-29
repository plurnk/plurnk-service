import { errnoCode } from "@plurnk/plurnk-contracts";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import SqlRiteSync from "@possumtech/sqlrite/sync";
import Atif, { type AtifProjectOptions, type AtifTrajectory } from "./Atif.ts";
import Digest from "./Digest.ts";
import type { Provider } from "@plurnk/plurnk-providers";
import type { OpenEvidence } from "./evidence.ts";
import type { SqlRiteSync as ShareSqlRite } from "../SqlRite.js";

type ShareDb = Pick<ShareSqlRite, "share_snapshot" | "close" | typeof Symbol.dispose>;

export interface ShareOptions {
    readonly openEvidence: OpenEvidence;
    readonly dbPath: string;
    readonly folder: string;
    // {§share}: absent shares the whole database.
    readonly workspaceId?: number;
    readonly workspace?: string;
    // {§digest-requiem}: also run the out-of-band forensic interview over the shared record.
    readonly requiem?: Provider;
}

export interface ShareAtifOptions extends AtifProjectOptions {
    readonly openEvidence: OpenEvidence;
    readonly dbPath: string;
    readonly dest: string;
}

// {§share}: a share is the digest of a consistent copy of the database.
export default class Share {
    // {§share-packet-names}: a live or WAL-mode database is copied by SQLite, never by the filesystem.
    static snapshot(dbPath: string, copy: string): void {
        const source = resolve(dbPath);
        if (!existsSync(source)) throw new Error(`no database at ${source}`);
        if (existsSync(copy)) throw new Error(`${resolve(copy)} already exists; remove it first`);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SqlRiteSync dynamically binds generated SqlRite.d.ts methods from share.sql
        using database = new SqlRiteSync({ path: source, dir: [import.meta.dirname] }) as ShareDb;
        database.share_snapshot.run({ path: resolve(copy) });
    }

    static #createScratch(target: string): string {
        const parent = dirname(target);
        try {
            mkdirSync(parent, { recursive: true });
            return mkdtempSync(join(parent, ".plurnk-share-"));
        } catch (cause) {
            const code = errnoCode(cause);
            const xdgCache = process.env.XDG_CACHE_HOME?.trim();
            if ((code === "EACCES" || code === "EPERM" || code === "EROFS") && xdgCache) {
                const cacheDir = join(resolve(xdgCache), "plurnk");
                mkdirSync(cacheDir, { recursive: true });
                return mkdtempSync(join(cacheDir, ".plurnk-share-"));
            }
            throw cause;
        }
    }

    static async write({ dbPath, folder, workspaceId, workspace, requiem, openEvidence }: ShareOptions): Promise<{ folder: string }> {
        const source = resolve(dbPath);
        if (!existsSync(source)) throw new Error(`no database at ${source}`);
        if (folder.length === 0) throw new Error("output directory must not be empty");
        const target = resolve(folder);
        if (existsSync(target) && (!statSync(target).isDirectory() || readdirSync(target).length > 0)) {
            throw new Error(`${target} already exists and is not an empty folder; remove it first`);
        }
        const scratch = Share.#createScratch(target);
        try {
            const copy = join(scratch, "plurnk.db");
            Share.snapshot(source, copy);
            let resolvedWorkspaceId = workspaceId;
            if (resolvedWorkspaceId === undefined && workspace !== undefined && workspace.trim().length > 0) {
                const trimmed = workspace.trim();
                using evidence = openEvidence(copy);
                const workspaces = evidence.rows().workspaces;
                const matched =
                    workspaces.find((w) => w.name === trimmed)
                    ?? (/^[1-9]\d*$/u.test(trimmed) ? workspaces.find((w) => w.id === Number(trimmed)) : undefined);
                if (matched === undefined) {
                    throw new Error(`workspace '${trimmed}' does not exist in ${source}`);
                }
                resolvedWorkspaceId = matched.id;
            }
            const scoped = {
                openEvidence,
                dbPath: copy,
                digestDir: target,
                ...(resolvedWorkspaceId === undefined ? {} : { workspaceId: resolvedWorkspaceId }),
            };
            Digest.run(scoped);
            if (requiem) await Digest.requiem({ ...scoped, provider: requiem });
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
        return { folder: target };
    }

    // {§atif-trajectory-export} {§share}: project a WAL-safe snapshot into an ATIF-v1.7 trajectory.json
    // (either an explicit `.json` target path or `<dest>/trajectory.json` inside a folder), never overwriting.
    static atif({
        dbPath,
        dest,
        openEvidence,
        workspaceId,
        workspace,
        sessionId,
        session,
        agentVersion,
    }: ShareAtifOptions): { path: string; trajectory: AtifTrajectory } {
        const source = resolve(dbPath);
        if (!existsSync(source)) throw new Error(`no database at ${source}`);
        if (dest.trim().length === 0) throw new Error("output destination must not be empty");
        const resolvedDest = resolve(dest);
        const isJsonFile = /\.json$/iu.test(resolvedDest);
        let targetFile: string;
        if (isJsonFile) {
            if (existsSync(resolvedDest)) {
                throw new Error(`${resolvedDest} already exists; remove it first`);
            }
            targetFile = resolvedDest;
        } else {
            if (existsSync(resolvedDest) && !statSync(resolvedDest).isDirectory()) {
                throw new Error(`${resolvedDest} already exists and is not a folder; remove it first`);
            }
            targetFile = join(resolvedDest, "trajectory.json");
            if (existsSync(targetFile)) {
                throw new Error(`${targetFile} already exists; remove it first`);
            }
        }
        const scratch = Share.#createScratch(targetFile);
        try {
            const copy = join(scratch, "plurnk.db");
            Share.snapshot(source, copy);
            using evidence = openEvidence(copy);
            const trajectory = Atif.project(evidence, {
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(workspace === undefined ? {} : { workspace }),
                ...(sessionId === undefined ? {} : { sessionId }),
                ...(session === undefined ? {} : { session }),
                ...(agentVersion === undefined ? {} : { agentVersion }),
            });
            const serialized = Atif.stringify(trajectory);
            mkdirSync(dirname(targetFile), { recursive: true });
            writeFileSync(targetFile, serialized, { encoding: "utf8", flag: "wx" });
            return { path: targetFile, trajectory };
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    }
}
