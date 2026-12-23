import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ServiceSecretStore from "./ServiceSecretStore.ts";

test("{§operator-config-precedence} ServiceSecretStore round-trips encrypted secrets at 0600, redacting plaintext on disk, and fails closed on tamper", async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), "plurnk-secret-store-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const store = new ServiceSecretStore({ stateDir });
    assert.deepEqual([...(await store.load())], []);
    assert.deepEqual([...store.loadSync()], []);

    const secretA = "sk-live-secret-witness-alpha-987654321";
    const secretB = "sk-live-secret-witness-beta-123456789";
    await store.set("OPENAI_API_KEY", secretA);
    await store.set("ANTHROPIC_API_KEY", secretB);

    // Permissions & ciphertext isolation on disk.
    const encStat = await stat(store.filePath);
    const keyStat = await stat(join(stateDir, ".config-key"));
    assert.equal(encStat.mode & 0o777, 0o600, "encrypted secrets file is owner-only 0600");
    assert.equal(keyStat.mode & 0o777, 0o600, "master key file is owner-only 0600");

    const rawBytes = await readFile(store.filePath);
    assert.equal(rawBytes.subarray(0, 8).toString("ascii"), "PLKCFG01");
    assert.equal(rawBytes.includes(Buffer.from(secretA)), false, "plaintext secret A never appears on disk");
    assert.equal(rawBytes.includes(Buffer.from(secretB)), false, "plaintext secret B never appears on disk");
    assert.equal(rawBytes.includes(Buffer.from("OPENAI_API_KEY")), false, "plaintext key name is encrypted");

    // Fresh store instance reads both async and sync identically.
    const reader = new ServiceSecretStore({ stateDir });
    assert.deepEqual(Object.fromEntries(await reader.load()), {
        ANTHROPIC_API_KEY: secretB,
        OPENAI_API_KEY: secretA,
    });
    assert.deepEqual(Object.fromEntries(reader.loadSync()), {
        ANTHROPIC_API_KEY: secretB,
        OPENAI_API_KEY: secretA,
    });

    // Concurrent updates serialize without dropping writes.
    await Promise.all([
        store.set("DEEPSEEK_API_KEY", "sk-ds-1"),
        store.set("OPENROUTER_API_KEY", "sk-or-2"),
    ]);
    assert.equal((await reader.load()).get("DEEPSEEK_API_KEY"), "sk-ds-1");
    assert.equal((await reader.load()).get("OPENROUTER_API_KEY"), "sk-or-2");

    // Delete removes one key and preserves siblings.
    const deleted = await store.delete("OPENAI_API_KEY");
    assert.equal(deleted.removed, true);
    assert.equal((await store.delete("OPENAI_API_KEY")).removed, false);
    assert.equal((await reader.load()).has("OPENAI_API_KEY"), false);
    assert.equal((await reader.load()).get("ANTHROPIC_API_KEY"), secretB);

    // Tampering with ciphertext fails closed on both load() and loadSync().
    const tampered = Buffer.from(await readFile(store.filePath));
    tampered[tampered.length - 1] ^= 0xff;
    await writeFile(store.filePath, tampered, { mode: 0o600 });
    await assert.rejects(() => reader.load(), /unable to authenticate|unsupported state/iu);
    assert.throws(() => reader.loadSync(), /unable to authenticate|unsupported state/iu);

    // Corrupt magic fails closed too.
    const badMagic = Buffer.from(rawBytes);
    badMagic[0] = 0x00;
    await writeFile(store.filePath, badMagic, { mode: 0o600 });
    await assert.rejects(() => reader.load(), /invalid service secret store magic/u);
});

test("{§operator-config-precedence} ServiceSecretStore partitions workspace secrets independently of service secrets and reads v1 envelopes (#716)", async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), "plurnk-ws-secret-store-"));
    t.after(() => rm(stateDir, { recursive: true, force: true }));

    const store = new ServiceSecretStore({ stateDir });
    await store.set("OPENAI_API_KEY", "sk-service-tier");
    await store.setWorkspace(1, "OPENAI_API_KEY", "sk-ws1-openai");
    await store.setWorkspaceBatch(1, new Map([
        ["CUSTOM_WS_KEY", "sk-ws1-custom"],
    ]));
    await store.setWorkspace(2, "OPENAI_API_KEY", "sk-ws2-openai");

    const reader = new ServiceSecretStore({ stateDir });
    assert.deepEqual(Object.fromEntries(await reader.load()), {
        OPENAI_API_KEY: "sk-service-tier",
    });
    assert.deepEqual(Object.fromEntries(await reader.loadWorkspace(1)), {
        CUSTOM_WS_KEY: "sk-ws1-custom",
        OPENAI_API_KEY: "sk-ws1-openai",
    });
    assert.deepEqual(Object.fromEntries(await reader.loadWorkspace(2)), {
        OPENAI_API_KEY: "sk-ws2-openai",
    });
    assert.deepEqual(Object.fromEntries(await reader.loadWorkspace(99)), {});

    const rawBytes = await readFile(store.filePath);
    assert.equal(rawBytes.includes(Buffer.from("sk-ws1-custom")), false);
    assert.equal(rawBytes.includes(Buffer.from("CUSTOM_WS_KEY")), false);

    assert.equal((await store.deleteWorkspaceKey(1, "CUSTOM_WS_KEY")).removed, true);
    assert.equal((await store.deleteWorkspaceKey(1, "CUSTOM_WS_KEY")).removed, false);
    assert.deepEqual(Object.fromEntries(await reader.loadWorkspace(1)), {
        OPENAI_API_KEY: "sk-ws1-openai",
    });

    assert.equal(await store.clearWorkspace(1), true);
    assert.equal(await store.clearWorkspace(1), false);
    assert.deepEqual(Object.fromEntries(await reader.loadWorkspace(1)), {});
    assert.equal((await reader.loadWorkspace(2)).get("OPENAI_API_KEY"), "sk-ws2-openai");
    assert.equal((await reader.load()).get("OPENAI_API_KEY"), "sk-service-tier");
});
