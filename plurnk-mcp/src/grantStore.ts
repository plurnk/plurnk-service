import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isRecord, type McpServerDefinition } from "@plurnk/plurnk-contracts";
import { OWNER, type McpBinding } from "./attachment.ts";
import { readDefinition } from "./definition.ts";
import type { OAuthGrant, SerializedOAuthGrant } from "./oauth.ts";

const ENVELOPE_MAGIC = Buffer.from("PLKMCPG1", "ascii");
const HKDF_INFO = Buffer.from("plurnk-mcp/oauth/v1", "utf8");
const LOCAL_KEY_FILE = ".oauth-key";
const gcmIvLength = 12;
const gcmTagLength = 16;
const hkdfKeyLength = 32;

interface StoredMcpGrantEnvelope {
    readonly version: 1;
    readonly alias: string;
    readonly subject?: string;
    readonly definition: McpServerDefinition;
    readonly grant: SerializedOAuthGrant;
}

export type GrantScope = number | "service";

export type StoredGrantEntry = McpBinding & { readonly grant: OAuthGrant; readonly subject?: string };

// {§oauth-continuation} Encrypted per-workspace and service-wide, per-alias MCP OAuth grant storage outside SQLite.
export default class GrantStore {
    readonly #stateDirectory: (workspaceId: number, owner: string) => Promise<string>;
    readonly #serviceStateDirectory: ((owner: string) => Promise<string>) | undefined;
    readonly #queues = new Map<string, Promise<void>>();
    #writeSeq = 0;

    constructor({
        stateDirectory,
        serviceStateDirectory,
    }: {
        readonly stateDirectory: (workspaceId: number, owner: string) => Promise<string>;
        readonly serviceStateDirectory?: (owner: string) => Promise<string>;
    }) {
        this.#stateDirectory = stateDirectory;
        this.#serviceStateDirectory = serviceStateDirectory;
    }

    static fileName(alias: string, subject?: string): string {
        if (subject === undefined) {
            return `oauth-${encodeURIComponent(alias)}.enc`;
        }
        const subDigest = createHash("sha256").update(subject, "utf8").digest("hex");
        return `oauth-${encodeURIComponent(alias)}--sub-${subDigest}.enc`;
    }

    static subjectFilePrefix(alias: string): string {
        return `oauth-${encodeURIComponent(alias)}--sub-`;
    }

    #directory(scope: GrantScope): Promise<string> {
        if (scope === "service") {
            if (this.#serviceStateDirectory === undefined) {
                throw new Error("Service-scoped MCP OAuth grant storage is unavailable in this host.");
            }
            return this.#serviceStateDirectory(OWNER);
        }
        return this.#stateDirectory(scope, OWNER);
    }

    #queue<T>(scope: GrantScope, alias: string, subject: string | undefined, work: () => Promise<T>): Promise<T> {
        const key = subject === undefined ? `${scope}:${alias}` : `${scope}:${alias}\0${subject}`;
        const previous = this.#queues.get(key) ?? Promise.resolve();
        const task = previous.catch(() => undefined).then(work);
        const tracked = task.then(() => undefined, () => undefined).finally(() => {
            if (this.#queues.get(key) === tracked) this.#queues.delete(key);
        });
        this.#queues.set(key, tracked);
        return task;
    }

    async flush(): Promise<void> {
        while (this.#queues.size > 0) {
            await Promise.allSettled([...this.#queues.values()]);
        }
    }

    async #deriveKey(stateDir: string, createLocalKey: boolean): Promise<Buffer | null> {
        const keyPath = join(stateDir, LOCAL_KEY_FILE);
        let master: Buffer;
        try {
            const existing = await readFile(keyPath);
            if (existing.length < hkdfKeyLength) throw new Error("invalid local key length");
            master = existing;
        } catch {
            if (!createLocalKey) return null;
            await mkdir(stateDir, { recursive: true, mode: 0o700 });
            master = randomBytes(hkdfKeyLength);
            const stage = join(stateDir, `.oauth-key-${process.pid}-${++this.#writeSeq}`);
            await writeFile(stage, master, { mode: 0o600, flag: "w" });
            await rename(stage, keyPath);
        }
        return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), HKDF_INFO, hkdfKeyLength));
    }

    static #subjectDigest(subject: string): string {
        return createHash("sha256").update(subject, "utf8").digest("hex");
    }

    static #aad(scope: GrantScope, alias: string, subjectDigest?: string): Buffer {
        return subjectDigest === undefined
            ? Buffer.from(`plurnk-mcp/oauth/v1:${scope}:${alias}`, "utf8")
            : Buffer.from(`plurnk-mcp/oauth/v1:${scope}:${alias}:subhash:${subjectDigest}`, "utf8");
    }

    async #decryptFile(
        stateDir: string,
        key: Buffer,
        scope: GrantScope,
        alias: string,
        fileName: string,
        subjectDigest?: string,
        expectedSubject?: string,
    ): Promise<StoredGrantEntry | undefined> {
        let raw: Buffer;
        try {
            raw = await readFile(join(stateDir, fileName));
        } catch {
            return undefined;
        }
        if (raw.length <= ENVELOPE_MAGIC.length + gcmIvLength + gcmTagLength) return undefined;
        if (!raw.subarray(0, ENVELOPE_MAGIC.length).equals(ENVELOPE_MAGIC)) return undefined;
        const ivOffset = ENVELOPE_MAGIC.length;
        const tagOffset = ivOffset + gcmIvLength;
        const cipherOffset = tagOffset + gcmTagLength;
        try {
            const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(ivOffset, tagOffset));
            decipher.setAAD(GrantStore.#aad(scope, alias, subjectDigest));
            decipher.setAuthTag(raw.subarray(tagOffset, cipherOffset));
            const plaintext = Buffer.concat([decipher.update(raw.subarray(cipherOffset)), decipher.final()]).toString("utf8");
            const parsed: unknown = JSON.parse(plaintext);
            if (!isRecord(parsed) || parsed.version !== 1 || parsed.alias !== alias || !isRecord(parsed.definition) || !isRecord(parsed.grant)) {
                return undefined;
            }
            if (subjectDigest !== undefined) {
                if (typeof parsed.subject !== "string" || parsed.subject.length === 0) return undefined;
                if (GrantStore.#subjectDigest(parsed.subject) !== subjectDigest) return undefined;
                if (expectedSubject !== undefined && parsed.subject !== expectedSubject) return undefined;
            } else if (parsed.subject !== undefined) {
                return undefined;
            }
            const { OAuthGrant } = await import("./oauth.ts");
            const grant = OAuthGrant.fromJSON(parsed.grant);
            if (!grant.signedIn) return undefined;
            const definition = readDefinition(parsed.definition, alias);
            return {
                alias,
                ...(typeof parsed.subject === "string" ? { subject: parsed.subject } : {}),
                definition,
                grant,
            };
        } catch {
            return undefined;
        }
    }

    load(scope: GrantScope, alias: string, subject?: string): Promise<StoredGrantEntry | undefined> {
        return this.#queue(scope, alias, subject, async () => {
            const stateDir = await this.#directory(scope);
            const key = await this.#deriveKey(stateDir, false);
            if (key === null) return undefined;
            const digest = subject === undefined ? undefined : GrantStore.#subjectDigest(subject);
            return this.#decryptFile(stateDir, key, scope, alias, GrantStore.fileName(alias, subject), digest, subject);
        });
    }

    async loadAllSubjects(workspaceId: number, alias: string): Promise<readonly (StoredGrantEntry & { readonly subject: string })[]> {
        const stateDir = await this.#directory(workspaceId);
        let files: string[];
        try {
            files = await readdir(stateDir);
        } catch {
            return [];
        }
        const prefix = GrantStore.subjectFilePrefix(alias);
        const candidates = files.filter((f) => f.startsWith(prefix) && f.endsWith(".enc")).toSorted();
        if (candidates.length === 0) return [];
        const key = await this.#deriveKey(stateDir, false);
        if (key === null) return [];
        const loaded: Array<StoredGrantEntry & { readonly subject: string }> = [];
        for (const fileName of candidates) {
            const digest = fileName.slice(prefix.length, -".enc".length);
            if (!/^[0-9a-f]{64}$/u.test(digest)) continue;
            const entry = await this.#decryptFile(stateDir, key, workspaceId, alias, fileName, digest);
            if (entry !== undefined && typeof entry.subject === "string") {
                loaded.push({ ...entry, subject: entry.subject });
            }
        }
        return loaded;
    }

    save(scope: GrantScope, entry: StoredGrantEntry, subject?: string): Promise<void> {
        const effectiveSubject = subject ?? entry.subject;
        return this.#queue(scope, entry.alias, effectiveSubject, async () => {
            const stateDir = await this.#directory(scope);
            await mkdir(stateDir, { recursive: true, mode: 0o700 });
            const key = await this.#deriveKey(stateDir, true);
            if (key === null) return;
            const envelope: StoredMcpGrantEnvelope = {
                version: 1,
                alias: entry.alias,
                ...(effectiveSubject !== undefined ? { subject: effectiveSubject } : {}),
                definition: entry.definition,
                grant: entry.grant.toJSON(),
            };
            const digest = effectiveSubject === undefined ? undefined : GrantStore.#subjectDigest(effectiveSubject);
            const iv = randomBytes(gcmIvLength);
            const cipher = createCipheriv("aes-256-gcm", key, iv);
            cipher.setAAD(GrantStore.#aad(scope, entry.alias, digest));
            const ciphertext = Buffer.concat([cipher.update(JSON.stringify(envelope), "utf8"), cipher.final()]);
            const tag = cipher.getAuthTag();
            const bytes = Buffer.concat([ENVELOPE_MAGIC, iv, tag, ciphertext]);
            const fileName = GrantStore.fileName(entry.alias, effectiveSubject);
            const stage = join(stateDir, `.${fileName}-${process.pid}-${++this.#writeSeq}`);
            await writeFile(stage, bytes, { mode: 0o600, flag: "w" });
            await rename(stage, join(stateDir, fileName));
        });
    }

    delete(scope: GrantScope, alias: string, subject?: string): Promise<void> {
        return this.#queue(scope, alias, subject, async () => {
            if (scope === "service" && this.#serviceStateDirectory === undefined) return;
            const stateDir = await this.#directory(scope);
            await rm(join(stateDir, GrantStore.fileName(alias, subject)), { force: true });
        });
    }

    async deleteAllForAlias(scope: GrantScope, alias: string): Promise<void> {
        await this.delete(scope, alias);
        if (scope === "service") return;
        const stateDir = await this.#directory(scope);
        let files: string[];
        try {
            files = await readdir(stateDir);
        } catch {
            return;
        }
        const prefix = GrantStore.subjectFilePrefix(alias);
        await Promise.all(
            files
                .filter((f) => f.startsWith(prefix) && f.endsWith(".enc"))
                .map((f) => rm(join(stateDir, f), { force: true })),
        );
    }
}
