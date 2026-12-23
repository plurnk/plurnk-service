// {§operator-config-precedence} Encrypted host-local storage for service-tier and workspace-tier
// secret configuration values (`$XDG_STATE_HOME/plurnk/config-secrets.enc`), strictly outside SQLite
// so `plurnk-service share` and database snapshots never carry provider credentials or secret tokens.

import { errnoCode, isRecord } from "@plurnk/plurnk-contracts";
import { openAes256GcmJson } from "@plurnk/plurnk-meta";
import { createCipheriv, hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type HostPaths from "../config/HostPaths.ts";

const ENVELOPE_MAGIC = Buffer.from("PLKCFG01", "ascii");
const HKDF_INFO = Buffer.from("plurnk-service/config-secrets/v1", "utf8");
const ENVELOPE_AAD = Buffer.from("plurnk-service/config-secrets/v1:entries", "utf8");
const SECRETS_FILE = "config-secrets.enc";
const KEY_FILE = ".config-key";
const gcmIvLength = 12;
const gcmTagLength = 16;
const hkdfKeyLength = 32;

interface StoredConfigSecretsEnvelopeV2 {
    readonly version: 2;
    readonly entries: Readonly<Record<string, string>>;
    readonly workspaces?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

interface DecryptedSecretsPayload {
    readonly entries: Map<string, string>;
    readonly workspaces: Map<number, Map<string, string>>;
}

const emptyPayload = (): DecryptedSecretsPayload => ({
    entries: new Map(),
    workspaces: new Map(),
});

export default class ServiceSecretStore {
    readonly #stateDir: string;
    readonly #filePath: string;
    readonly #keyPath: string;
    #queue: Promise<void> = Promise.resolve();
    #writeSeq = 0;

    constructor(hostPaths: Pick<HostPaths, "stateDir">) {
        this.#stateDir = hostPaths.stateDir;
        this.#filePath = join(this.#stateDir, SECRETS_FILE);
        this.#keyPath = join(this.#stateDir, KEY_FILE);
    }

    get filePath(): string {
        return this.#filePath;
    }

    get keyPath(): string {
        return this.#keyPath;
    }

    #enqueue<T>(work: () => Promise<T>): Promise<T> {
        const task = this.#queue.catch(() => undefined).then(work);
        this.#queue = task.then(() => undefined, () => undefined);
        return task;
    }

    static #deriveHkdfKey(master: Buffer): Buffer {
        return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), HKDF_INFO, hkdfKeyLength));
    }

    static #decrypt(raw: Buffer, key: Buffer): DecryptedSecretsPayload {
        const parsed = openAes256GcmJson(raw, {
            magic: ENVELOPE_MAGIC,
            key,
            aad: ENVELOPE_AAD,
            ivLength: gcmIvLength,
            tagLength: gcmTagLength,
            label: "service secret store",
        });
        if (!isRecord(parsed) || (parsed.version !== 1 && parsed.version !== 2) || !isRecord(parsed.entries)) {
            throw new Error("invalid service secret store payload");
        }
        const entries = new Map<string, string>();
        for (const [entryKey, entryValue] of Object.entries(parsed.entries)) {
            if (typeof entryValue === "string") entries.set(entryKey, entryValue);
        }
        const workspaces = new Map<number, Map<string, string>>();
        if (parsed.version === 2 && parsed.workspaces !== undefined) {
            if (!isRecord(parsed.workspaces)) {
                throw new Error("invalid service secret store workspaces payload");
            }
            for (const [rawWsId, wsEntries] of Object.entries(parsed.workspaces)) {
                if (!/^[1-9]\d*$/u.test(rawWsId) || !isRecord(wsEntries)) continue;
                const wsId = Number.parseInt(rawWsId, 10);
                if (!Number.isSafeInteger(wsId) || wsId <= 0) continue;
                const wsMap = new Map<string, string>();
                for (const [entryKey, entryValue] of Object.entries(wsEntries)) {
                    if (typeof entryValue === "string") wsMap.set(entryKey, entryValue);
                }
                if (wsMap.size > 0) workspaces.set(wsId, wsMap);
            }
        }
        return { entries, workspaces };
    }

    static #encrypt(payload: DecryptedSecretsPayload, key: Buffer): Buffer {
        const workspacesRecord: Record<string, Readonly<Record<string, string>>> = {};
        for (const [wsId, wsMap] of [...payload.workspaces.entries()].toSorted(([a], [b]) => a - b)) {
            if (wsMap.size === 0) continue;
            workspacesRecord[String(wsId)] = Object.fromEntries(
                [...wsMap.entries()].toSorted(([a], [b]) => a.localeCompare(b)),
            );
        }
        const envelope: StoredConfigSecretsEnvelopeV2 = {
            version: 2,
            entries: Object.fromEntries([...payload.entries.entries()].toSorted(([a], [b]) => a.localeCompare(b))),
            ...(Object.keys(workspacesRecord).length === 0 ? {} : { workspaces: workspacesRecord }),
        };
        const iv = randomBytes(gcmIvLength);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(ENVELOPE_AAD);
        const ciphertext = Buffer.concat([cipher.update(JSON.stringify(envelope), "utf8"), cipher.final()]);
        const tag = cipher.getAuthTag();
        return Buffer.concat([ENVELOPE_MAGIC, iv, tag, ciphertext]);
    }

    loadSync(): Map<string, string> {
        let raw: Buffer;
        try {
            raw = readFileSync(this.#filePath);
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return new Map();
            throw cause;
        }
        let master: Buffer;
        try {
            master = readFileSync(this.#keyPath);
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return new Map();
            throw cause;
        }
        if (master.length < hkdfKeyLength) return new Map();
        return ServiceSecretStore.#decrypt(raw, ServiceSecretStore.#deriveHkdfKey(master)).entries;
    }

    async #deriveKey(createIfMissing: boolean): Promise<Buffer | null> {
        try {
            const existing = await readFile(this.#keyPath);
            if (existing.length < hkdfKeyLength) throw new Error("invalid config secret key length");
            return ServiceSecretStore.#deriveHkdfKey(existing);
        } catch (cause) {
            if (!createIfMissing) {
                if (errnoCode(cause) === "ENOENT") return null;
                throw cause;
            }
            await mkdir(this.#stateDir, { recursive: true, mode: 0o700 });
            const master = randomBytes(hkdfKeyLength);
            const stage = join(this.#stateDir, `.config-key-${process.pid}-${++this.#writeSeq}`);
            await writeFile(stage, master, { mode: 0o600, flag: "w" });
            await rename(stage, this.#keyPath);
            return ServiceSecretStore.#deriveHkdfKey(master);
        }
    }

    async #readUnlocked(): Promise<DecryptedSecretsPayload> {
        let raw: Buffer;
        try {
            raw = await readFile(this.#filePath);
        } catch (cause) {
            if (errnoCode(cause) === "ENOENT") return emptyPayload();
            throw cause;
        }
        const key = await this.#deriveKey(false);
        if (key === null) return emptyPayload();
        return ServiceSecretStore.#decrypt(raw, key);
    }

    async #writeUnlocked(payload: DecryptedSecretsPayload): Promise<void> {
        mkdirSync(dirname(this.#filePath), { recursive: true, mode: 0o700 });
        const key = await this.#deriveKey(true);
        if (key === null) throw new Error("failed to derive service secret store key");
        const bytes = ServiceSecretStore.#encrypt(payload, key);
        const stage = join(this.#stateDir, `.${SECRETS_FILE}-${process.pid}-${++this.#writeSeq}`);
        await writeFile(stage, bytes, { mode: 0o600, flag: "w" });
        await rename(stage, this.#filePath);
    }

    load(): Promise<Map<string, string>> {
        return this.#enqueue(async () => (await this.#readUnlocked()).entries);
    }

    set(key: string, value: string): Promise<Map<string, string>> {
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            payload.entries.set(key, value);
            await this.#writeUnlocked(payload);
            return payload.entries;
        });
    }

    delete(key: string): Promise<{ readonly removed: boolean; readonly entries: Map<string, string> }> {
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            const removed = payload.entries.delete(key);
            if (removed) await this.#writeUnlocked(payload);
            return { removed, entries: payload.entries };
        });
    }

    loadWorkspace(workspaceId: number): Promise<Map<string, string>> {
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            return new Map(payload.workspaces.get(workspaceId) ?? []);
        });
    }

    setWorkspace(workspaceId: number, key: string, value: string): Promise<Map<string, string>> {
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            let wsMap = payload.workspaces.get(workspaceId);
            if (wsMap === undefined) {
                wsMap = new Map();
                payload.workspaces.set(workspaceId, wsMap);
            }
            wsMap.set(key, value);
            await this.#writeUnlocked(payload);
            return new Map(wsMap);
        });
    }

    setWorkspaceBatch(workspaceId: number, entries: ReadonlyMap<string, string>): Promise<Map<string, string>> {
        if (entries.size === 0) return this.loadWorkspace(workspaceId);
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            let wsMap = payload.workspaces.get(workspaceId);
            if (wsMap === undefined) {
                wsMap = new Map();
                payload.workspaces.set(workspaceId, wsMap);
            }
            for (const [key, value] of entries) {
                wsMap.set(key, value);
            }
            await this.#writeUnlocked(payload);
            return new Map(wsMap);
        });
    }

    deleteWorkspaceKey(workspaceId: number, key: string): Promise<{ readonly removed: boolean; readonly entries: Map<string, string> }> {
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            const wsMap = payload.workspaces.get(workspaceId);
            if (wsMap === undefined) return { removed: false, entries: new Map() };
            const removed = wsMap.delete(key);
            if (wsMap.size === 0) payload.workspaces.delete(workspaceId);
            if (removed) await this.#writeUnlocked(payload);
            return { removed, entries: new Map(wsMap) };
        });
    }

    clearWorkspace(workspaceId: number): Promise<boolean> {
        return this.#enqueue(async () => {
            const payload = await this.#readUnlocked();
            const removed = payload.workspaces.delete(workspaceId);
            if (removed) await this.#writeUnlocked(payload);
            return removed;
        });
    }
}
