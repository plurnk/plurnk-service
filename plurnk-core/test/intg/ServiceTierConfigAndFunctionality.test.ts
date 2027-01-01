// {§operator-config-precedence} {§operator-config-workspace-settings} {§functionality-coordinator}
// End-to-end matrix for the in-service `service` tier across the dedicated `config` plane
// (2-stage cascade, ceiling narrowing, secret isolation outside SQLite and share, CLI live reload)
// and all 6 Functionality families (`mcp`, `skills`, `personas`, `members`, `schedule`, `env`).

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    ConfigListResult,
    ConfigMutationResult,
    FunctionalityListResult,
    FunctionalityMutationResult,
} from "@plurnk/plurnk-contracts";
import { Mock } from "@plurnk/plurnk-providers";
import ConfigPolicy from "../../src/config/ConfigPolicy.ts";
import HostPaths from "../../src/config/HostPaths.ts";
import OperatorEnvCascade from "../../src/config/OperatorEnvCascade.ts";
import ProviderInstantiate from "../../src/loop/ProviderInstantiate.ts";
import { OperationFailureError } from "../../src/sql/results.ts";
import Launch from "../../src/launch/Launch.ts";
import ConfigurationDiagnostics from "../../src/server/ConfigurationDiagnostics.ts";
import Daemon from "../../src/server/Daemon.ts";
import ServiceSecretStore from "../../src/server/ServiceSecretStore.ts";
import { insertLoop, insertSession, insertTurn, openMigrated } from "./_db.ts";
import { stdioEntry } from "./_mcp-config.ts";
import { mcpMockTurn } from "./_mock.ts";
import { namedModelSession } from "./_sessions.ts";

const here = dirname(fileURLToPath(import.meta.url));
const BIN_PATH = resolve(here, "../../src/service.ts");
const CONDITION_ARGS = process.execArgv.filter((arg) => arg.startsWith("--conditions"));

const withRestoredEnv = async (
    overrides: Readonly<Record<string, string | undefined>>,
    run: () => Promise<void>,
): Promise<void> => {
    const prior = new Map<string, string | undefined>();
    const trackedKeys = new Set<string>([
        ...Object.keys(overrides),
        "PLURNK_MODEL",
        "PLURNK_SERVICE_PROPOSALS",
        "PLURNK_SERVICE_MAX_COMMANDS",
        "PLURNK_SERVICE_GIT_ALLOWED",
        "PLURNK_SERVICE_FILES_ITEMS",
        "PLURNK_SERVICE_WAIT_SEC",
        "PLURNK_SERVICE_CLIENT_CONFIG",
        "PLURNK_SERVICE_EXEC_ENV_INHERIT",
        "OPENAI_API_KEY",
        "ENV_LADDER",
    ]);
    for (const key of trackedKeys) prior.set(key, process.env[key]);
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        await run();
    } finally {
        for (const [key, value] of prior) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
};

const problemOf = async (run: () => Promise<unknown>): Promise<{ status: number; type: string; detail: string; key?: unknown }> => {
    try {
        await run();
    } catch (error) {
        if (error instanceof OperationFailureError && error.result.problem !== undefined) {
            return {
                status: error.result.status,
                type: error.result.problem.type,
                detail: error.result.problem.detail,
                key: error.result.problem.key,
            };
        }
        throw error;
    }
    assert.fail("expected OperationFailureError");
};

const collectAllFiles = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...await collectAllFiles(full));
        else if (entry.isFile()) out.push(full);
    }
    return out;
};

const runCli = (
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
    stdinText?: string,
): Promise<{ code: number | null; stdout: string; stderr: string }> => new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [...CONDITION_ARGS, BIN_PATH, ...args], {
        cwd,
        env,
        stdio: [stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", rejectPromise);
    child.once("exit", (code) => resolvePromise({ code, stdout, stderr }));
    if (stdinText !== undefined) {
        child.stdin?.end(stdinText);
    }
});

const acpAction = async (
    url: string,
    kind: string,
    params: Readonly<Record<string, unknown>> = {},
): Promise<Record<string, unknown>> => {
    const init = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: "init",
            method: "initialize",
            params: { protocolVersion: 2, info: { name: "test", version: "1.0.0" }, capabilities: {} },
        }),
    });
    assert.equal(init.status, 200);
    const connId = init.headers.get("acp-connection-id");
    assert.ok(connId);
    const sseAbort = new AbortController();
    try {
        const sse = await fetch(url, {
            method: "GET",
            headers: { accept: "text/event-stream", "acp-connection-id": connId },
            signal: sseAbort.signal,
        });
        assert.equal(sse.status, 200);
        const sent = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", "acp-connection-id": connId },
            body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "_plurnk/action",
                params: { kind, params },
            }),
        });
        assert.equal(sent.status, 202);
        const decoder = new TextDecoder();
        let buf = "";
        for await (const chunk of sse.body!) {
            buf += decoder.decode(chunk, { stream: true });
            const frames = buf.split("\n\n");
            buf = frames.pop() ?? "";
            for (const frame of frames) {
                if (!frame.startsWith("data: ")) continue;
                const parsed = JSON.parse(frame.slice(6)) as { id?: number; result?: Record<string, unknown>; error?: unknown };
                if (parsed.id === 1) {
                    assert.equal(parsed.error, undefined, JSON.stringify(parsed.error));
                    return parsed.result ?? {};
                }
            }
        }
        assert.fail("SSE closed before action response arrived");
    } finally {
        sseAbort.abort();
    }
};

describe("service-tier-config-and-functionality", () => {
    test("{§operator-config-precedence} {§operator-config-workspace-settings} 2-stage config cascade: service/workspace CRUD, ceiling narrowing, shadow notices, persistence, and fail-closed allowlist", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-svc-config-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const dbPath = join(scratch, "plurnk.db");
        const configDir = join(scratch, "config", "plurnk");
        const stateDir = join(scratch, "state", "plurnk");
        await mkdir(configDir, { recursive: true });
        await mkdir(stateDir, { recursive: true });
        const operatorEnvFile = join(configDir, ".env");
        await writeFile(operatorEnvFile, [
            "PLURNK_MODEL=openai/gpt-4o",
            "PLURNK_SERVICE_MAX_COMMANDS=5",
            "PLURNK_MEMBERS_AUTO_ADD=0",
            "PLURNK_SERVICE_PROPOSALS=review",
            "",
        ].join("\n"), "utf8");

        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });
        const allowlistValue = "PLURNK_MODEL,PLURNK_SERVICE_PROPOSALS,PLURNK_SERVICE_MAX_COMMANDS,PLURNK_SERVICE_GIT_ALLOWED,PLURNK_MEMBERS_AUTO_ADD,PLURNK_SERVICE_FILES_ITEMS,PLURNK_SERVICE_WAIT_SEC,credentials";

        await withRestoredEnv({
            PLURNK_SERVICE_CLIENT_CONFIG: allowlistValue,
            PLURNK_MODEL: undefined,
            PLURNK_SERVICE_MAX_COMMANDS: undefined,
            PLURNK_MEMBERS_AUTO_ADD: undefined,
            PLURNK_SERVICE_PROPOSALS: undefined,
        }, async () => {
            const defaultsMap = new Map<string, { value: string; owner: string }>([
                ["PLURNK_PORT", { value: "1066", owner: "@plurnk/plurnk-contracts" }],
                ["PLURNK_SERVICE_CLIENT_CONFIG", { value: allowlistValue, owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_MAX_COMMANDS", { value: "-1", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_GIT_ALLOWED", { value: "1", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_MEMBERS_AUTO_ADD", { value: "1", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_FILES_ITEMS", { value: "0", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_PROPOSALS", { value: "review", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_WAIT_SEC", { value: "300", owner: "@plurnk/plurnk-service" }],
            ]);
            const makeDaemon = async () => {
                const db = await openMigrated(dbPath);
                const configuration = new ConfigurationDiagnostics();
                const cascade = new OperatorEnvCascade({
                    bootEnv: { PLURNK_SERVICE_CLIENT_CONFIG: allowlistValue },
                    cliFlags: new Map(),
                    envFiles: [],
                    configFile: null,
                    localConfigFile: join(configDir, ".env.local"),
                    operatorConfigFile: operatorEnvFile,
                    defaultsMap,
                    declares: () => true,
                    env: process.env,
                });
                const applyReload = (options?: { readonly force?: boolean }) => {
                    const res = cascade.refreshIfChanged(options);
                    if (res.changed) {
                        configuration.clearReloadable(new Set(["service-config"]));
                        for (const shadow of res.serviceShadows) {
                            configuration.serviceShadow(shadow.key, shadow.hostSource, shadow.message);
                        }
                    }
                    return { generation: cascade.generation };
                };
                applyReload({ force: true });
                const daemon = new Daemon({
                    db,
                    dbPath,
                    hostPaths,
                    provider: null,
                    configuration,
                    configBridge: {
                        hostEnv: () => cascade.hostEnv(),
                        hostSources: () => cascade.hostSources,
                        hostEffective: () => cascade.hostEffective,
                        sources: () => cascade.sources,
                        defaultsMap: () => cascade.defaultsMap,
                        setServiceEntries: (entries) => cascade.setServiceEntries(entries),
                    },
                    reloadEnvironment: applyReload,
                });
                await daemon.start();
                return { db, daemon };
            };

            let { db, daemon } = await makeDaemon();
            try {
                assert.deepEqual(daemon.daemonPolicy().config, {
                    allowlist: [...ConfigPolicy.parseAllowlist({ PLURNK_SERVICE_CLIENT_CONFIG: allowlistValue })],
                    writable: true,
                });

                // Initial service.config.list reflects host baseline and hard-floor non-editability.
                const initial = await daemon.invokeModuleAction("service.config.list", {}, { scope: "daemon" }) as ConfigListResult;
                const modelInit = initial.entries.find((e) => e.key === "PLURNK_MODEL");
                assert.equal(modelInit?.origin, "host");
                assert.equal(modelInit?.value, "openai/gpt-4o");
                assert.equal(modelInit?.editable, true);
                assert.equal(initial.entries.find((e) => e.key === "PLURNK_PORT")?.editable, false);
                assert.equal(initial.entries.find((e) => e.key === "PLURNK_SERVICE_CLIENT_CONFIG")?.editable, false);

                // Hard floor and allowlist refusals.
                assert.equal((await problemOf(() => daemon.invokeModuleAction("service.config.set", { key: "PLURNK_PORT", value: "9999" }, { scope: "daemon" }))).type,
                    "https://problems.plurnk.xyz/daemon/config/config-host-only");
                assert.equal((await problemOf(() => daemon.invokeModuleAction("service.config.set", { key: "PLURNK_SERVICE_CLIENT_CONFIG", value: "*" }, { scope: "daemon" }))).type,
                    "https://problems.plurnk.xyz/daemon/config/config-host-only");
                assert.equal((await problemOf(() => daemon.invokeModuleAction("service.config.set", { key: "PLURNK_MCP_github", value: "{}" }, { scope: "daemon" }))).type,
                    "https://problems.plurnk.xyz/daemon/config/config-family-managed");
                assert.equal((await problemOf(() => daemon.invokeModuleAction("service.config.set", { key: "PLURNK_SERVICE_MAX_STRIKES", value: "5" }, { scope: "daemon" }))).type,
                    "https://problems.plurnk.xyz/daemon/config/config-not-allowed");

                // Setting PLURNK_MODEL at service scope shadows host loudly.
                const setModel = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_MODEL", value: "anthropic/claude-sonnet" },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(setModel.entry?.origin, "service");
                assert.equal(setModel.entry?.value, "anthropic/claude-sonnet");
                assert.equal(setModel.entry?.shadows?.origin, "host");
                assert.equal(setModel.entry?.shadows?.value, "openai/gpt-4o");
                assert.equal(process.env.PLURNK_MODEL, "anthropic/claude-sonnet");
                assert.ok(
                    daemon.configurationNotices().some((n) => n.kind === "configuration_service_shadow" && n.key === "PLURNK_MODEL"),
                    "shadowing an explicit host override emits configuration_service_shadow",
                );

                // Ceiling composition: host=5, service=10 clamps to 5; service=3 tightens to 3.
                const wideCap = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS", value: "10" },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(wideCap.entry?.value, "5");
                assert.equal(process.env.PLURNK_SERVICE_MAX_COMMANDS, "5");
                const tightCap = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS", value: "3" },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(tightCap.entry?.value, "3");
                assert.equal(process.env.PLURNK_SERVICE_MAX_COMMANDS, "3");

                // Boolean ceiling composition (#1595): host PLURNK_MEMBERS_AUTO_ADD=0 cannot be widened to 1 at service scope.
                const wideAutoAdd = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_MEMBERS_AUTO_ADD", value: "1" },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(wideAutoAdd.entry?.value, "0");
                assert.equal(process.env.PLURNK_MEMBERS_AUTO_ADD, "0");
                await daemon.invokeModuleAction(
                    "service.config.unset",
                    { key: "PLURNK_MEMBERS_AUTO_ADD" },
                    { scope: "daemon" },
                );

                // Workspace scope: refuses daemon-only keys, clamps ceilings, and records shadows.
                const ws = await daemon.createWorkspace({ name: "cfg-ws" });
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "workspace.config.set",
                    { key: "PLURNK_SERVICE_WAIT_SEC", value: "60" },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-scope-unsupported");

                const wsWide = await daemon.invokeModuleAction(
                    "workspace.config.set",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS", value: "8" },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigMutationResult;
                assert.equal(wsWide.entry?.value, "3", "workspace ceiling cannot widen above service=3");
                const wsTight = await daemon.invokeModuleAction(
                    "workspace.config.set",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS", value: "2" },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigMutationResult;
                assert.equal(wsTight.entry?.origin, "workspace");
                assert.equal(wsTight.entry?.value, "2");
                assert.equal(wsTight.entry?.shadows?.origin, "service");

                // Restart persists both service and workspace config cleanly.
                await daemon.stop();
                await db.close();
                ({ db, daemon } = await makeDaemon());
                assert.equal(process.env.PLURNK_MODEL, "anthropic/claude-sonnet");
                assert.equal(process.env.PLURNK_SERVICE_MAX_COMMANDS, "3");
                const wsAfter = await daemon.invokeModuleAction(
                    "workspace.config.list",
                    {},
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigListResult;
                assert.equal(wsAfter.entries.find((e) => e.key === "PLURNK_SERVICE_MAX_COMMANDS")?.value, "2");
                assert.equal(wsAfter.entries.find((e) => e.key === "PLURNK_SERVICE_MAX_COMMANDS")?.origin, "workspace");

                // Query/editableOnly filtering and workspace.config.unset (restoring service tier + idempotence).
                const wsFiltered = await daemon.invokeModuleAction(
                    "workspace.config.list",
                    { query: "MAX_COMMANDS", editableOnly: true },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigListResult;
                assert.deepEqual(wsFiltered.entries.map((e) => e.key), ["PLURNK_SERVICE_MAX_COMMANDS"]);

                const unsetWs = await daemon.invokeModuleAction(
                    "workspace.config.unset",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS" },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigMutationResult;
                assert.equal(unsetWs.removed, true);
                assert.equal(unsetWs.entry?.origin, "service");
                assert.equal(unsetWs.entry?.value, "3");
                const unsetWsAgain = await daemon.invokeModuleAction(
                    "workspace.config.unset",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS" },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigMutationResult;
                assert.equal(unsetWsAgain.removed, false);

                // Input validation & missing-workspace refusals on config endpoints and workspace.create.
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "", value: "x" },
                    { scope: "daemon" },
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-key-invalid");
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "service.config.list",
                    { origin: "bogus" },
                    { scope: "daemon" },
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-query-invalid");
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "workspace.config.list",
                    {},
                    { scope: "workspace", workspaceId: 999_999 },
                ))).type, "https://problems.plurnk.xyz/daemon/workspace-functionality/workspace-not-found");
                assert.equal((await problemOf(() => daemon.createWorkspace({
                    name: "bad-cfg-ws",
                    config: "not-a-record" as unknown as Record<string, string>,
                }))).type, "https://problems.plurnk.xyz/daemon/input/config-invalid");

                // Unsetting service key restores host value and clears shadow notice.
                const unsetModel = await daemon.invokeModuleAction(
                    "service.config.unset",
                    { key: "PLURNK_MODEL" },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(unsetModel.removed, true);
                assert.equal(unsetModel.entry?.origin, "host");
                assert.equal(unsetModel.entry?.value, "openai/gpt-4o");
                assert.equal(process.env.PLURNK_MODEL, "openai/gpt-4o");
                assert.equal(
                    daemon.configurationNotices().some((n) => n.kind === "configuration_service_shadow" && n.key === "PLURNK_MODEL"),
                    false,
                );
            } finally {
                await daemon.stop();
                await db.close();
            }

            // Fail-closed allowlist: PLURNK_SERVICE_CLIENT_CONFIG=none locks out all client mutations.
            process.env.PLURNK_SERVICE_CLIENT_CONFIG = "none";
            const closedDb = await openMigrated();
            const closedDaemon = new Daemon({ db: closedDb, hostPaths, provider: null });
            await closedDaemon.start();
            try {
                assert.deepEqual(closedDaemon.daemonPolicy().config, { allowlist: [], writable: false });
                assert.equal((await problemOf(() => closedDaemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_MODEL", value: "openai/gpt-4o" },
                    { scope: "daemon" },
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-not-allowed");
            } finally {
                await closedDaemon.stop();
                await closedDb.close();
            }
        });
    });

    test("{§operator-config-precedence} {§share} secret isolation: service and workspace secrets (including arbitrary secret:true keys) stay encrypted outside SQLite and never leak into plurnk.db or share digests (#716)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-secret-isolation-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const dbPath = join(scratch, "plurnk.db");
        const shareDir = join(scratch, "shared");
        const secretWitness = "sk-witness-1581-zero-bytes-in-sqlite-or-share-948271";
        const wsSecretWitness = "sk-ws-witness-716-zero-bytes-in-sqlite-or-share-112233";
        const customSecretWitness = "sk-custom-witness-716-indifferent-key-name-445566";
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });

        await withRestoredEnv({
            PLURNK_SERVICE_CLIENT_CONFIG: "credentials,PLURNK_MODEL,PLURNK_PROVIDERS_*",
            OPENAI_API_KEY: undefined,
            MY_CUSTOM_GATEWAY_TOKEN: undefined,
        }, async () => {
            const db = await openMigrated(dbPath);
            const daemon = new Daemon({ db, dbPath, hostPaths, provider: null });
            await daemon.start();
            try {
                const ws = await daemon.createWorkspace({
                    name: "secret-witness",
                    config: {
                        WS_CREATE_CUSTOM_SECRET: { value: customSecretWitness, secret: true },
                    },
                });

                // Workspace scope stores standard and custom secret:true keys in encrypted ServiceSecretStore without mutating daemon process.env.
                const wsSetRes = await daemon.invokeModuleAction(
                    "workspace.config.set",
                    { key: "OPENAI_API_KEY", value: wsSecretWitness },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigMutationResult;
                assert.equal(wsSetRes.entry?.secret, true);
                assert.equal(wsSetRes.entry?.origin, "workspace");
                assert.equal(JSON.stringify(wsSetRes).includes(wsSecretWitness), false, "workspace mutation never echoes plaintext secret");
                assert.equal(process.env.OPENAI_API_KEY, undefined, "workspace secret never mutates daemon-wide process.env");

                const wsList = await daemon.invokeModuleAction(
                    "workspace.config.list",
                    {},
                    { scope: "workspace", workspaceId: ws.workspaceId },
                ) as ConfigListResult;
                const wsCreateSecretEntry = wsList.entries.find((e) => e.key === "WS_CREATE_CUSTOM_SECRET");
                assert.equal(wsCreateSecretEntry?.secret, true);
                assert.equal(wsCreateSecretEntry?.origin, "workspace");
                assert.equal(JSON.stringify(wsList).includes(customSecretWitness), false);
                assert.equal(JSON.stringify(wsList).includes(wsSecretWitness), false);

                // Service scope stores standard and custom secret:true keys in encrypted ServiceSecretStore and redacts all wire views.
                const setRes = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "OPENAI_API_KEY", value: secretWitness },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(setRes.entry?.secret, true);
                assert.equal(setRes.entry?.origin, "service");
                assert.equal(JSON.stringify(setRes).includes(secretWitness), false, "mutation result never echoes plaintext secret");
                assert.equal(process.env.OPENAI_API_KEY, secretWitness, "live daemon environment receives the service secret");

                const setCustomSvc = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "MY_CUSTOM_GATEWAY_TOKEN", value: customSecretWitness, secret: true },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(setCustomSvc.entry?.secret, true);
                assert.equal(setCustomSvc.entry?.value, "<redacted>");

                const listed = await daemon.invokeModuleAction(
                    "service.config.list",
                    { query: "MY_CUSTOM_GATEWAY_TOKEN" },
                    { scope: "daemon" },
                ) as ConfigListResult;
                assert.equal(listed.entries.length, 1);
                assert.equal(listed.entries[0]?.secret, true);
                assert.equal(JSON.stringify(listed).includes(customSecretWitness), false, "config list never echoes custom plaintext secret");

                // Share the workspace and verify ZERO bytes of any service or workspace secret exist in SQLite or share output.
                await daemon.shareWorkspace({ workspaceId: ws.workspaceId, folder: shareDir });
                for (const secretPlain of [secretWitness, wsSecretWitness, customSecretWitness]) {
                    const witnessBuf = Buffer.from(secretPlain, "utf8");
                    for (const sqliteFile of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
                        if (!existsSync(sqliteFile)) continue;
                        const bytes = await readFile(sqliteFile);
                        assert.equal(bytes.includes(witnessBuf), false, `${sqliteFile} must contain zero bytes of secret`);
                    }
                    const sharedFiles = await collectAllFiles(shareDir);
                    assert.ok(sharedFiles.length > 0, "share wrote digest artifacts");
                    for (const file of sharedFiles) {
                        const bytes = await readFile(file);
                        assert.equal(bytes.includes(witnessBuf), false, `shared artifact ${file} must contain zero bytes of secret`);
                    }
                }

                // Active loop causes deleteWorkspace to fail 409 WITHOUT prematurely purging workspace secrets; quiescent delete purges them.
                const tempWs = await daemon.createWorkspace({
                    name: "delete-secret-guard",
                    config: {
                        OPENAI_API_KEY: wsSecretWitness,
                    },
                });
                const tempSessId = await namedModelSession(daemon, tempWs.workspaceId, "guard-sess");
                const guardLoopId = await insertLoop(db, tempSessId, 1, "active");
                const busyDelete = await problemOf(() => daemon.deleteWorkspace({ workspaceId: tempWs.workspaceId }));
                assert.equal(busyDelete.status, 409);
                const storeCheck = new ServiceSecretStore(hostPaths);
                assert.equal((await storeCheck.loadWorkspace(tempWs.workspaceId)).get("OPENAI_API_KEY"), wsSecretWitness);

                await db.test_set_loop_status.run({
                    id: guardLoopId,
                    status: 200,
                    terminal_result: JSON.stringify({ status: 200, body: "done" }),
                });
                await daemon.deleteWorkspace({ workspaceId: tempWs.workspaceId });
                assert.equal((await storeCheck.loadWorkspace(tempWs.workspaceId)).size, 0, "deleted workspace secrets purged after delete");
            } finally {
                await daemon.stop();
                await db.close();
            }

            // Re-open fresh daemon and verify encrypted service and surviving workspace secrets hydrate back cleanly.
            delete process.env.OPENAI_API_KEY;
            delete process.env.MY_CUSTOM_GATEWAY_TOKEN;
            const db2 = await openMigrated(dbPath);
            const daemon2 = new Daemon({ db: db2, dbPath, hostPaths, provider: null });
            await daemon2.start();
            try {
                assert.equal(process.env.OPENAI_API_KEY, secretWitness);
                assert.equal(process.env.MY_CUSTOM_GATEWAY_TOKEN, customSecretWitness);
            } finally {
                await daemon2.stop();
                await db2.close();
            }
        });
    });

    test("{§operator-config-precedence} CLI plurnk-service config set/unset writes service tier (including stdin secret) and live-reloads a running daemon via SIGHUP", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-cli-config-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const cwd = join(scratch, "work");
        await mkdir(cwd, { recursive: true });
        const dbPath = join(scratch, "data", "plurnk", "plurnk.db");
        const cliEnv: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: scratch,
            XDG_CONFIG_HOME: join(scratch, "config"),
            XDG_DATA_HOME: join(scratch, "data"),
            XDG_STATE_HOME: join(scratch, "state"),
            PLURNK_SERVICE_DB_PATH: dbPath,
        };
        delete cliEnv.PLURNK_MODEL;
        delete cliEnv.OPENAI_API_KEY;
        delete cliEnv.PLURNK_SERVICE_WAIT_SEC;

        const running = await Launch.start({
            command: [process.execPath, ...CONDITION_ARGS, BIN_PATH, "start"],
            cwd,
            env: cliEnv,
            host: "127.0.0.1",
            port: 0,
            readyTimeoutMs: 15_000,
            stopGraceMs: 5_000,
        });
        t.after(() => running.stop());

        // Set non-secret key while daemon is running → SIGHUP reloads daemon immediately.
        const setWait = await runCli(["config", "set", "PLURNK_SERVICE_WAIT_SEC", "45"], cliEnv, cwd);
        assert.equal(setWait.code, 0, setWait.stderr);
        assert.match(setWait.stdout, /PLURNK_SERVICE_WAIT_SEC=45 \(service, reloaded running daemon\)/u);

        const listed1 = await acpAction(running.url, "service.config.list", { query: "PLURNK_SERVICE_WAIT_SEC" }) as unknown as ConfigListResult;
        assert.equal(listed1.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.value, "45");
        assert.equal(listed1.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.origin, "service");

        // Set secret key via stdin (no secret in argv!) → redacted on stdout, zero bytes in SQLite.
        const stdinSecret = "sk-cli-stdin-secret-witness-1581";
        const setSecret = await runCli(["config", "set", "OPENAI_API_KEY"], cliEnv, cwd, `${stdinSecret}\n`);
        assert.equal(setSecret.code, 0, setSecret.stderr);
        assert.match(setSecret.stdout, /service secret, reloaded running daemon/u);
        assert.equal(setSecret.stdout.includes(stdinSecret), false, "CLI output redacts secret");

        const listedSecret = await acpAction(running.url, "service.config.list", { query: "OPENAI_API_KEY" }) as unknown as ConfigListResult;
        const secretEntry = listedSecret.entries.find((e) => e.key === "OPENAI_API_KEY");
        assert.equal(secretEntry?.origin, "service");
        assert.equal(secretEntry?.secret, true);
        assert.equal(JSON.stringify(listedSecret).includes(stdinSecret), false);
        assert.equal((await readFile(dbPath)).includes(Buffer.from(stdinSecret)), false);

        // Unset restores default on the live daemon.
        const unsetWait = await runCli(["config", "unset", "PLURNK_SERVICE_WAIT_SEC"], cliEnv, cwd);
        assert.equal(unsetWait.code, 0, unsetWait.stderr);
        assert.match(unsetWait.stdout, /unset: PLURNK_SERVICE_WAIT_SEC \(reloaded running daemon\)/u);

        const listed2 = await acpAction(running.url, "service.config.list", { query: "PLURNK_SERVICE_WAIT_SEC" }) as unknown as ConfigListResult;
        assert.equal(listed2.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.origin, "default");
        assert.equal(listed2.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.value, "300");
    });

    test("{§operator-config-precedence} {§host-path-layout} {§mcp-configuration} CLI config show/check and live daemon hot-reload honor conf.d and mcp.d drop-in directories", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-cli-dropins-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const cwd = join(scratch, "work");
        const configHome = join(scratch, "config");
        const confD = join(configHome, "plurnk", "conf.d");
        const mcpD = join(configHome, "plurnk", "mcp.d");
        await mkdir(cwd, { recursive: true });
        await mkdir(confD, { recursive: true });
        await mkdir(mcpD, { recursive: true });

        const dropInFile = join(confD, "10-desktop.conf");
        await writeFile(
            dropInFile,
            [
                "PLURNK_SERVICE_WAIT_SEC=75",
                "PLURNK_SERVICE_EXEC_ENV_INCLUDE=WAYLAND_DISPLAY,DBUS_SESSION_BUS_ADDRESS",
                "",
            ].join("\n"),
            "utf8",
        );
        await writeFile(
            join(mcpD, "10-remote.json"),
            JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp" } } }),
            "utf8",
        );

        const dbPath = join(scratch, "data", "plurnk", "plurnk.db");
        const cliEnv: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: scratch,
            XDG_CONFIG_HOME: configHome,
            XDG_DATA_HOME: join(scratch, "data"),
            XDG_STATE_HOME: join(scratch, "state"),
            PLURNK_SERVICE_DB_PATH: dbPath,
            PLURNK_SERVICE_ROOTS: "project,plurnk,global",
        };
        delete cliEnv.PLURNK_MODEL;
        delete cliEnv.PLURNK_SERVICE_WAIT_SEC;
        delete cliEnv.PLURNK_SERVICE_EXEC_ENV_INCLUDE;

        // Offline config --json and config check see conf.d provenance and validate mcp.d/*.json.
        const statusJson = await runCli(["config", "--json"], cliEnv, cwd);
        assert.equal(statusJson.code, 0, statusJson.stderr);
        const parsedStatus = JSON.parse(statusJson.stdout) as {
            dropInFiles: string[];
            entries: Array<{ key: string; value: string; source: string }>;
        };
        assert.deepEqual(parsedStatus.dropInFiles, [dropInFile]);
        assert.deepEqual(
            parsedStatus.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC"),
            { key: "PLURNK_SERVICE_WAIT_SEC", value: "75", source: dropInFile, overridden: true },
        );

        const checkOk = await runCli(["config", "check"], cliEnv, cwd);
        assert.equal(checkOk.code, 0, checkOk.stderr);

        // Malformed mcp.d drop-in fails offline config check by file#pointer.
        const badMcpFile = join(mcpD, "20-broken.json");
        await writeFile(badMcpFile, JSON.stringify({ mcpServers: { broken: { name: "mismatch", command: "node" } } }), "utf8");
        const checkBad = await runCli(["config", "check"], cliEnv, cwd);
        assert.notEqual(checkBad.code, 0);
        assert.match(checkBad.stderr, /20-broken\.json#\/mcpServers\/broken/u);
        await rm(badMcpFile);

        // Running daemon hot-reloads conf.d edits and deletions cleanly.
        const running = await Launch.start({
            command: [process.execPath, ...CONDITION_ARGS, BIN_PATH, "start"],
            cwd,
            env: cliEnv,
            host: "127.0.0.1",
            port: 0,
            readyTimeoutMs: 15_000,
            stopGraceMs: 5_000,
        });
        t.after(() => running.stop());

        const listed1 = await acpAction(running.url, "service.config.list", { query: "PLURNK_SERVICE_WAIT_SEC" }) as unknown as ConfigListResult;
        assert.equal(listed1.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.value, "75");
        assert.equal(listed1.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.source, dropInFile);

        await rm(dropInFile);
        const listedAfterRm = await acpAction(running.url, "service.config.list", { query: "PLURNK_SERVICE_WAIT_SEC" }) as unknown as ConfigListResult;
        assert.equal(listedAfterRm.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.value, "300");
        assert.equal(listedAfterRm.entries.find((e) => e.key === "PLURNK_SERVICE_WAIT_SEC")?.origin, "default");
    });

    test("{§functionality-coordinator} {§functionality-replacement} {§session-model-selection} {§notifications} per-family service scopes, inheritance, 4-tier env shadowing, live provider readiness, and strict client-only boundary", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-svc-families-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const skillSrc = join(scratch, "skill-src", "greeter");
        const projectRoot = join(scratch, "repo");
        await mkdir(skillSrc, { recursive: true });
        await writeFile(join(skillSrc, "SKILL.md"), "---\nname: greeter\ndescription: Service greeter skill.\n---\nGreet warmly.\n", "utf8");
        await mkdir(join(projectRoot, "notes"), { recursive: true });
        await writeFile(join(projectRoot, "notes", "a.txt"), "hello\n", "utf8");

        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });

        await withRestoredEnv({
            PLURNK_SERVICE_EXEC_ENV_INHERIT: "PATH,HOME,ENV_LADDER",
            ENV_LADDER: "from-host",
            DEEPSEEK_API_KEY: undefined,
        }, async () => {
            const db = await openMigrated();
            const daemon = new Daemon({
                db,
                hostPaths,
                provider: null,
                nodeModulesPath: resolve("..", "node_modules"),
            });
            await daemon.start();
            t.after(async () => {
                await daemon.stop();
                await db.close();
            });

            // 1. Exact per-family action surface matching daemonPolicy().familyScopes.
            const allActions = new Map(daemon.listModuleActions().map((a) => [a.name, a]));
            assert.deepEqual(daemon.daemonPolicy().familyScopes, {
                env: ["service", "workspace", "session"],
                mcp: ["service", "workspace", "session"],
                members: ["workspace"],
                personas: ["service", "workspace"],
                schedule: ["workspace"],
                skills: ["service", "workspace", "session"],
            });
            const standardVerbs = ["add", "disable", "discover", "enable", "list", "remove", "replace"];
            for (const family of ["mcp", "skills", "personas", "env"]) {
                for (const verb of standardVerbs) {
                    const action = allActions.get(`service.${family}.${verb}`);
                    assert.ok(action !== undefined, `missing service.${family}.${verb}`);
                    assert.equal(action.scope, "daemon");
                }
            }
            for (const family of ["members", "schedule"]) {
                for (const verb of standardVerbs) {
                    assert.equal(allActions.has(`service.${family}.${verb}`), false, `${family} is workspace-only`);
                }
            }

            // Create warm workspace 1 (rooted so members works too) and session.
            const ws1 = await daemon.createWorkspace({ name: "warm-one", projectRoot });
            await daemon.activateWorkspace({ workspaceId: ws1.workspaceId });
            const sess1 = await insertSession(db, ws1.workspaceId, null, "main", "model");

            // 2. Add service-tier definitions across service-capable families (mcp, skills, personas, env).
            const addPersona = await daemon.invokeModuleAction("service.personas.add", {
                alias: "architect",
                description: "Service architect persona",
                body: "Think in invariants.",
            }, { scope: "daemon" }) as FunctionalityMutationResult;
            assert.equal(addPersona.status, 201);
            assert.equal(addPersona.definition?.origin, "service");

            const addSkill = await daemon.invokeModuleAction("service.skills.add", {
                alias: "greeter",
                source: skillSrc,
            }, { scope: "daemon" }) as FunctionalityMutationResult;
            assert.equal(addSkill.status, 201);
            assert.equal(addSkill.definition?.origin, "service");

            const addMcp = await daemon.invokeModuleAction("service.mcp.add", {
                alias: "svcecho",
                ...stdioEntry("echo-server.mjs"),
            }, { scope: "daemon" }) as FunctionalityMutationResult;
            assert.equal(addMcp.status, 201);
            assert.equal(addMcp.definition?.origin, "service");

            // Provider readiness reacts live to service.config.{set,unset} and emits xyz.plurnk.config.changed.
            const configEvents: Array<{ workspaceId: number | null; scope: string; key: string }> = [];
            const offConfig = daemon.subscribeToEvents(
                (_wsId, _event, payload) => {
                    configEvents.push(payload as { workspaceId: number | null; scope: string; key: string });
                },
                { events: ["xyz.plurnk.config.changed"] },
            );
            t.after(offConfig);
            const beforeProviders = await daemon.listModelProviders();
            const deepseekBefore = beforeProviders.providers.find((p) => p.provider === "deepseek");
            assert.ok(deepseekBefore !== undefined);
            assert.equal(deepseekBefore.ready, false);

            await daemon.invokeModuleAction("service.config.set", {
                key: "DEEPSEEK_API_KEY",
                value: "sk-service-live-test",
            }, { scope: "daemon" });
            const afterSet = await daemon.listModelProviders();
            const deepseekAfterSet = afterSet.providers.find((p) => p.provider === "deepseek");
            assert.equal(deepseekAfterSet?.ready, true);
            const deepseekKey = deepseekAfterSet?.credentialKeys.find((k) => k.key === "DEEPSEEK_API_KEY");
            assert.equal(deepseekKey?.configured, true);
            assert.equal(deepseekKey?.origin, "service");
            assert.equal(deepseekKey?.secret, true);
            assert.equal(deepseekKey?.editable, true);
            assert.equal(JSON.stringify(afterSet).includes("sk-service-live-test"), false);

            await daemon.invokeModuleAction("service.config.unset", {
                key: "DEEPSEEK_API_KEY",
            }, { scope: "daemon" });
            const afterUnset = await daemon.listModelProviders();
            assert.equal(afterUnset.providers.find((p) => p.provider === "deepseek")?.ready, false);
            assert.deepEqual(configEvents, [
                { workspaceId: null, scope: "service", key: "DEEPSEEK_API_KEY" },
                { workspaceId: null, scope: "service", key: "DEEPSEEK_API_KEY" },
            ]);

            // 3. Full 4-tier ladder on env: host -> service -> workspace -> session and restoration on remove.
            const envAtSession = async () => {
                const res = await daemon.invokeModuleAction(
                    "session.env.list",
                    {},
                    { scope: "session", workspaceId: ws1.workspaceId, sessionId: sess1 },
                ) as FunctionalityListResult;
                return res.definitions.find((d) => d.alias === "ENV_LADDER");
            };
            assert.equal((await envAtSession())?.origin, "host");
            assert.equal(((await envAtSession())?.definition as { value?: string })?.value, "from-host");

            await daemon.invokeModuleAction("service.env.add", { alias: "ENV_LADDER", value: "from-service" }, { scope: "daemon" });
            assert.equal((await envAtSession())?.origin, "service");
            assert.equal(((await envAtSession())?.definition as { value?: string })?.value, "from-service");

            // Workspace remove refuses service-owned alias cleanly.
            const wsRemoveService = await problemOf(() => daemon.invokeModuleAction(
                "workspace.env.remove",
                { alias: "ENV_LADDER" },
                { scope: "workspace", workspaceId: ws1.workspaceId },
            ));
            assert.equal(wsRemoveService.status, 409);
            assert.equal(wsRemoveService.type, "https://problems.plurnk.xyz/functionality/alias-service-owned");

            await daemon.invokeModuleAction(
                "workspace.env.add",
                { alias: "ENV_LADDER", value: "from-workspace" },
                { scope: "workspace", workspaceId: ws1.workspaceId },
            );
            assert.equal((await envAtSession())?.origin, "workspace");
            assert.equal(((await envAtSession())?.definition as { value?: string })?.value, "from-workspace");

            await daemon.invokeModuleAction(
                "session.env.add",
                { alias: "ENV_LADDER", value: "from-session" },
                { scope: "session", workspaceId: ws1.workspaceId, sessionId: sess1 },
            );
            assert.equal((await envAtSession())?.origin, "session");
            assert.equal(((await envAtSession())?.definition as { value?: string })?.value, "from-session");

            // Unwind session -> workspace -> service -> host.
            await daemon.invokeModuleAction(
                "session.env.remove",
                { alias: "ENV_LADDER" },
                { scope: "session", workspaceId: ws1.workspaceId, sessionId: sess1 },
            );
            assert.equal((await envAtSession())?.origin, "workspace");
            await daemon.invokeModuleAction(
                "workspace.env.remove",
                { alias: "ENV_LADDER" },
                { scope: "workspace", workspaceId: ws1.workspaceId },
            );
            assert.equal((await envAtSession())?.origin, "service");
            await daemon.invokeModuleAction("service.env.remove", { alias: "ENV_LADDER" }, { scope: "daemon" });
            assert.equal((await envAtSession())?.origin, "host");
            assert.equal(((await envAtSession())?.definition as { value?: string })?.value, "from-host");
            const hostRemoveRefused = await problemOf(() => daemon.invokeModuleAction(
                "service.env.remove",
                { alias: "ENV_LADDER" },
                { scope: "daemon" },
            ));
            assert.equal(hostRemoveRefused.type, "https://problems.plurnk.xyz/functionality/alias-host-owned");

            // 4. Verify warm workspace 1 AND newly created cold workspace 2 inherit all service-tier families.
            const ws2 = await daemon.createWorkspace({ name: "cold-two", projectRoot: join(scratch, "repo2") });
            for (const workspaceId of [ws1.workspaceId, ws2.workspaceId]) {
                const personas = (await daemon.invokeModuleAction("workspace.personas.list", {}, { scope: "workspace", workspaceId }) as FunctionalityListResult).definitions;
                assert.equal(personas.find((d) => d.alias === "architect")?.origin, "service");

                const skills = (await daemon.invokeModuleAction("workspace.skills.list", {}, { scope: "workspace", workspaceId }) as FunctionalityListResult).definitions;
                assert.equal(skills.find((d) => d.alias === "greeter")?.origin, "service");

                const mcps = (await daemon.invokeModuleAction("workspace.mcp.list", {}, { scope: "workspace", workspaceId }) as FunctionalityListResult).definitions;
                assert.equal(mcps.find((d) => d.alias === "svcecho")?.origin, "service");
            }

            // 5. Strict client-only boundary: model reference entries expose zero `service.*` or `config` tools.
            await daemon.settleFunctionality(ws1.workspaceId);
            const refs = await daemon.engine.referenceEntries(ws1.workspaceId);
            const toolNames = refs
                .filter((r) => r.scheme === "mcp" && r.pathname.startsWith("/plurnk/"))
                .map((r) => r.pathname);
            assert.ok(toolNames.length > 0, "workspace plurnk manager tools are projected");
            assert.equal(toolNames.some((p) => p.includes("config") || p.includes("service")), false,
                `model must never see service-tier or config tools; saw ${JSON.stringify(toolNames)}`);
        });
    });

    test("{§operator-config-precedence} {§session-model-selection} !pattern deny exclusions protect host-managed provider credentials and base URLs in service.config and models.providers (#1597)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-deny-exclusions-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });

        await withRestoredEnv({
            PLURNK_SERVICE_CLIENT_CONFIG: "credentials,!INTERNAL_GATEWAY_API_KEY,PLURNK_PROVIDERS_*,!PLURNK_PROVIDERS_PROVIDER_INTERNAL_*",
            PLURNK_PROVIDERS_PROVIDER_INTERNAL_ADAPTER: "openai-compatible",
            PLURNK_PROVIDERS_PROVIDER_INTERNAL_BASE_URL: "https://gateway.internal.example/v1",
            PLURNK_PROVIDERS_PROVIDER_INTERNAL_API_KEY_ENV: "INTERNAL_GATEWAY_API_KEY",
            INTERNAL_GATEWAY_API_KEY: "host-managed-secret",
            OPENAI_API_KEY: undefined,
        }, async () => {
            const db = await openMigrated();
            const daemon = new Daemon({ db, hostPaths, provider: null });
            await daemon.start();
            try {
                assert.equal(daemon.daemonPolicy().config?.writable, true);

                // Client can set non-excluded BYOK credentials and tuning knobs.
                const setOpenAi = await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "OPENAI_API_KEY", value: "sk-user-byok" },
                    { scope: "daemon" },
                ) as ConfigMutationResult;
                assert.equal(setOpenAi.entry?.secret, true);

                // Excluded host-managed credential and BASE_URL are refused with 403 config-not-allowed on both set and unset.
                for (const [verb, params] of [
                    ["service.config.set", { key: "INTERNAL_GATEWAY_API_KEY", value: "tamper" }],
                    ["service.config.unset", { key: "INTERNAL_GATEWAY_API_KEY" }],
                    ["service.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_INTERNAL_BASE_URL", value: "https://attacker.example/v1" }],
                    ["service.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_internal_BASE_URL", value: "https://attacker.example/v1" }],
                    ["service.config.unset", { key: "PLURNK_PROVIDERS_PROVIDER_INTERNAL_BASE_URL" }],
                ] as const) {
                    const prob = await problemOf(() => daemon.invokeModuleAction(verb, params, { scope: "daemon" }));
                    assert.equal(prob.status, 403, verb);
                    assert.equal(prob.type, "https://problems.plurnk.xyz/daemon/config/config-not-allowed", verb);
                }

                // models.providers projects excluded host-managed provider keys as editable: false while keeping BYOK providers editable: true.
                const catalog = await daemon.listModelProviders();
                const internalProvider = catalog.providers.find((p) => p.provider === "internal");
                assert.ok(internalProvider !== undefined, "custom internal provider listed");
                assert.equal(internalProvider.ready, true);
                assert.equal(internalProvider.credentialKeys[0]?.key, "INTERNAL_GATEWAY_API_KEY");
                assert.equal(internalProvider.credentialKeys[0]?.configured, true);
                assert.equal(internalProvider.credentialKeys[0]?.editable, false);
                assert.equal(internalProvider.baseUrlKey?.key, "PLURNK_PROVIDERS_PROVIDER_INTERNAL_BASE_URL");
                assert.equal(internalProvider.baseUrlKey?.editable, false);

                const openAiProvider = catalog.providers.find((p) => p.provider === "openai");
                assert.equal(openAiProvider?.credentialKeys.find((k) => k.key === "OPENAI_API_KEY")?.editable, true);
            } finally {
                await daemon.stop();
                await db.close();
            }

            // Deny-only allowlist reports writable: false and admits zero keys.
            process.env.PLURNK_SERVICE_CLIENT_CONFIG = "!INTERNAL_GATEWAY_API_KEY,!PLURNK_PROVIDERS_PROVIDER_INTERNAL_*";
            const denyOnlyDb = await openMigrated();
            const denyOnlyDaemon = new Daemon({ db: denyOnlyDb, hostPaths, provider: null });
            await denyOnlyDaemon.start();
            try {
                assert.deepEqual(denyOnlyDaemon.daemonPolicy().config, {
                    allowlist: ["!INTERNAL_GATEWAY_API_KEY", "!PLURNK_PROVIDERS_PROVIDER_INTERNAL_*"],
                    writable: false,
                });
                const prob = await problemOf(() => denyOnlyDaemon.invokeModuleAction(
                    "service.config.set",
                    { key: "OPENAI_API_KEY", value: "sk-denied" },
                    { scope: "daemon" },
                ));
                assert.equal(prob.type, "https://problems.plurnk.xyz/daemon/config/config-not-allowed");
            } finally {
                await denyOnlyDaemon.stop();
                await denyOnlyDb.close();
            }
        });
    });

    test("{§operator-config-precedence} {§session-model-selection} session.config.{list,set,unset} cascades across workspace/service/host and unsets back to inherited (#1616)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-session-config-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });
        const wsAlias = `ws-route-${crypto.randomUUID()}`;
        const sessAlias = `sess-route-${crypto.randomUUID()}`;
        const childAlias = `child-route-${crypto.randomUUID()}`;
        const allowlistValue = "PLURNK_MODEL,PLURNK_MODEL_*,PLURNK_PERSONA,PLURNK_PROVIDERS_EFFORT,PLURNK_SERVICE_PROPOSALS,PLURNK_SERVICE_MAX_COMMANDS,credentials";

        await withRestoredEnv({
            PLURNK_SERVICE_CLIENT_CONFIG: allowlistValue,
            [`PLURNK_MODEL_${wsAlias}`]: "openai/ws-model",
            [`PLURNK_MODEL_${sessAlias}`]: "openai/sess-model",
            [`PLURNK_MODEL_${childAlias}`]: "openai/child-model",
            PLURNK_MODEL: wsAlias,
            PLURNK_SERVICE_PROPOSALS: "review",
            PLURNK_PROVIDERS_EFFORT: "off",
        }, async () => {
            const wsMock = new Mock({ contextWindow: 16_384, responses: [] });
            const sessMock = new Mock({ contextWindow: 16_384, responses: [] });
            const childMock = new Mock({ contextWindow: 16_384, responses: [] });
            for (const effort of ["off", "adaptive"] as const) {
                ProviderInstantiate.registerInstance(wsMock, { alias: wsAlias, provider: "openai", model: "ws-model" }, process.env, effort);
                ProviderInstantiate.registerInstance(sessMock, { alias: sessAlias, provider: "openai", model: "sess-model" }, process.env, effort);
                ProviderInstantiate.registerInstance(childMock, { alias: childAlias, provider: "openai", model: "child-model" }, process.env, effort);
            }

            const db = await openMigrated();
            const daemon = new Daemon({ db, hostPaths, provider: null });
            await daemon.start();
            try {
                const ws = await daemon.createWorkspace({
                    name: "sess-cfg-ws",
                    config: {
                        PLURNK_MODEL: wsAlias,
                        PLURNK_SERVICE_PROPOSALS: "reject",
                    },
                });
                const sessionId = await namedModelSession(daemon, ws.workspaceId, "alpha");
                const policyEvents: number[] = [];
                const unsubscribe = daemon.subscribeToEvents((wsId, method, params) => {
                    if (wsId === ws.workspaceId && method === "xyz.plurnk.session.policy" && typeof (params as { sessionId?: unknown }).sessionId === "number") {
                        policyEvents.push((params as { sessionId: number }).sessionId);
                    }
                });
                t.after(unsubscribe);

                const sessCtx = { scope: "session" as const, workspaceId: ws.workspaceId, sessionId };

                // 1. Fresh session inherits workspace/host cascade entries cleanly.
                const initial = await daemon.invokeModuleAction("session.config.list", {}, sessCtx) as ConfigListResult;
                assert.equal(initial.scope, "session");
                assert.deepEqual(
                    initial.entries.map((e) => [e.key, e.origin, e.value, e.editable]),
                    [
                        ["PLURNK_MODEL", "workspace", wsAlias, true],
                        ["PLURNK_MODEL_CHILD", "default", "", true],
                        ["PLURNK_PERSONA", "default", "", true],
                        ["PLURNK_PROVIDERS_EFFORT", "host", "off", true],
                        ["PLURNK_SERVICE_PROPOSALS", "workspace", "reject", true],
                        ["PLURNK_SESSION_VISIBILITY", "host", "workspace", false],
                    ],
                );

                // 2. Non-session keys and secrets are refused on both session.config.set and session.config.unset.
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "session.config.set",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS", value: "3" },
                    sessCtx,
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-scope-unsupported");
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "session.config.unset",
                    { key: "PLURNK_SERVICE_MAX_COMMANDS" },
                    sessCtx,
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-scope-unsupported");
                assert.equal((await problemOf(() => daemon.invokeModuleAction(
                    "session.config.set",
                    { key: "OPENAI_API_KEY", value: "sk-secret" },
                    sessCtx,
                ))).type, "https://problems.plurnk.xyz/daemon/config/config-scope-unsupported");
                const sessQueryFiltered = await daemon.invokeModuleAction(
                    "session.config.list",
                    { query: "PROPOSALS", editableOnly: true },
                    sessCtx,
                ) as ConfigListResult;
                assert.deepEqual(sessQueryFiltered.entries.map((e) => e.key), ["PLURNK_SERVICE_PROPOSALS"]);

                // 3. Override all 4 session-ring keys and verify origin="session", shadows, and xyz.plurnk.session.policy events.
                const setProposals = await daemon.invokeModuleAction(
                    "session.config.set",
                    { key: "PLURNK_SERVICE_PROPOSALS", value: "accept" },
                    sessCtx,
                ) as ConfigMutationResult;
                assert.equal(setProposals.entry?.origin, "session");
                assert.equal(setProposals.entry?.value, "accept");
                assert.equal(setProposals.entry?.shadows?.origin, "workspace");
                assert.equal(setProposals.entry?.shadows?.value, "reject");

                const setModel = await daemon.invokeModuleAction(
                    "session.config.set",
                    { key: "PLURNK_MODEL", value: sessAlias },
                    sessCtx,
                ) as ConfigMutationResult;
                assert.equal(setModel.entry?.origin, "session");
                assert.equal(setModel.entry?.value, sessAlias);
                assert.equal(setModel.entry?.shadows?.origin, "workspace");
                assert.equal(setModel.entry?.shadows?.value, wsAlias);

                const setChild = await daemon.invokeModuleAction(
                    "session.config.set",
                    { key: "PLURNK_MODEL_CHILD", value: childAlias },
                    sessCtx,
                ) as ConfigMutationResult;
                assert.equal(setChild.entry?.origin, "session");
                assert.equal(setChild.entry?.value, childAlias);

                const setEffort = await daemon.invokeModuleAction(
                    "session.config.set",
                    { key: "PLURNK_PROVIDERS_EFFORT", value: "adaptive" },
                    sessCtx,
                ) as ConfigMutationResult;
                assert.equal(setEffort.entry?.origin, "session");
                assert.equal(setEffort.entry?.value, "adaptive");
                assert.equal(setEffort.entry?.shadows?.origin, "host");
                assert.equal(setEffort.entry?.shadows?.value, "off");

                assert.ok(policyEvents.length >= 4, "session.config.set announces xyz.plurnk.session.policy");

                const overridden = await daemon.invokeModuleAction(
                    "session.config.list",
                    { origin: "session" },
                    sessCtx,
                ) as ConfigListResult;
                assert.deepEqual(
                    overridden.entries.map((e) => [e.key, e.value]),
                    [
                        ["PLURNK_MODEL", sessAlias],
                        ["PLURNK_MODEL_CHILD", childAlias],
                        ["PLURNK_PROVIDERS_EFFORT", "adaptive"],
                        ["PLURNK_SERVICE_PROPOSALS", "accept"],
                    ],
                );

                // 4. Unset all 4 keys back to inherited and verify idempotence.
                for (const [key, expectedOrigin, expectedValue] of [
                    ["PLURNK_PROVIDERS_EFFORT", "host", "off"],
                    ["PLURNK_MODEL_CHILD", "default", ""],
                    ["PLURNK_MODEL", "workspace", wsAlias],
                    ["PLURNK_SERVICE_PROPOSALS", "workspace", "reject"],
                ] as const) {
                    const firstUnset = await daemon.invokeModuleAction(
                        "session.config.unset",
                        { key },
                        sessCtx,
                    ) as ConfigMutationResult;
                    assert.equal(firstUnset.removed, true, `${key} first unset removes override`);
                    assert.equal(firstUnset.entry?.origin, expectedOrigin, `${key} restores ${expectedOrigin}`);
                    assert.equal(firstUnset.entry?.value, expectedValue, `${key} restores ${expectedValue}`);

                    const secondUnset = await daemon.invokeModuleAction(
                        "session.config.unset",
                        { key },
                        sessCtx,
                    ) as ConfigMutationResult;
                    assert.equal(secondUnset.removed, false, `${key} second unset is idempotent`);
                }
            } finally {
                await daemon.stop();
                await db.close();
            }
        });
    });

    test("{§operator-config-precedence} {§session-model-selection} standalone baseline restoration and session PLURNK_MODEL unset edge matrix (modelless, active loop, budget refusal) (#1617)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-session-unset-matrix-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });
        const bigAlias = `big-${crypto.randomUUID()}`;
        const smallAlias = `small-${crypto.randomUUID()}`;
        const allowlistValue = "PLURNK_MODEL,PLURNK_MODEL_*,PLURNK_PROVIDERS_EFFORT,PLURNK_SERVICE_PROPOSALS,PLURNK_SERVICE_WAIT_SEC";

        await withRestoredEnv({
            PLURNK_SERVICE_CLIENT_CONFIG: allowlistValue,
            PLURNK_SERVICE_WAIT_SEC: "120",
            PLURNK_SERVICE_PROPOSALS: "review",
            [`PLURNK_MODEL_${bigAlias}`]: "openai/big-model",
            [`PLURNK_MODEL_${smallAlias}`]: "openai/small-model",
            PLURNK_MODEL: undefined,
            PLURNK_PROVIDERS_EFFORT: "off",
        }, async () => {
            const bigMock = new Mock({ contextWindow: 100_000, responses: [] });
            const smallMock = new Mock({ contextWindow: 12_000, responses: [] });
            for (const effort of ["off", "adaptive"] as const) {
                ProviderInstantiate.registerInstance(bigMock, { alias: bigAlias, provider: "openai", model: "big-model" }, process.env, effort);
                ProviderInstantiate.registerInstance(smallMock, { alias: smallAlias, provider: "openai", model: "small-model" }, process.env, effort);
            }

            const db = await openMigrated();
            const daemon = new Daemon({ db, hostPaths, provider: null });
            await daemon.start();
            try {
                // 1. Standalone baseline tracking restores non-undefined host values on both service.config.unset and daemon.stop().
                await daemon.invokeModuleAction("service.config.set", { key: "PLURNK_SERVICE_WAIT_SEC", value: "45" }, { scope: "daemon" });
                assert.equal(process.env.PLURNK_SERVICE_WAIT_SEC, "45");
                await daemon.invokeModuleAction("service.config.unset", { key: "PLURNK_SERVICE_WAIT_SEC" }, { scope: "daemon" });
                assert.equal(process.env.PLURNK_SERVICE_WAIT_SEC, "120", "standalone unset restores non-undefined host baseline");
                await daemon.invokeModuleAction("service.config.set", { key: "PLURNK_SERVICE_PROPOSALS", value: "accept" }, { scope: "daemon" });
                assert.equal(process.env.PLURNK_SERVICE_PROPOSALS, "accept");

                const ws = await daemon.createWorkspace({ name: "unset-matrix-ws" });
                const sessionId = await namedModelSession(daemon, ws.workspaceId, "edge");
                const sessCtx = { scope: "session" as const, workspaceId: ws.workspaceId, sessionId };

                // 2. Idle session with NO outer PLURNK_MODEL configured unsets cleanly back to modelless (origin="default", value="").
                await daemon.invokeModuleAction("session.config.set", { key: "PLURNK_MODEL", value: bigAlias }, sessCtx);
                const unsetModelless = await daemon.invokeModuleAction("session.config.unset", { key: "PLURNK_MODEL" }, sessCtx) as ConfigMutationResult;
                assert.equal(unsetModelless.removed, true);
                assert.equal(unsetModelless.entry?.origin, "default");
                assert.equal(unsetModelless.entry?.value, "");

                // 3. Active loop with NO outer PLURNK_MODEL refuses unset with 409 session-loop-active.
                await daemon.invokeModuleAction("session.config.set", { key: "PLURNK_MODEL", value: bigAlias }, sessCtx);
                await daemon.invokeModuleAction("session.config.set", { key: "PLURNK_PROVIDERS_EFFORT", value: "adaptive" }, sessCtx);
                const activeLoopId = await insertLoop(db, sessionId, 1, "active");
                const activeRefused = await problemOf(() => daemon.invokeModuleAction("session.config.unset", { key: "PLURNK_MODEL" }, sessCtx));
                assert.equal(activeRefused.status, 409);
                assert.equal(activeRefused.type, "https://problems.plurnk.xyz/daemon/provider/session-loop-active");

                // 4. Active loop WITH outer workspace PLURNK_MODEL switches active loop to outer route, preserving explicit effort.
                await daemon.invokeModuleAction(
                    "workspace.config.set",
                    { key: "PLURNK_MODEL", value: smallAlias },
                    { scope: "workspace", workspaceId: ws.workspaceId },
                );
                const activeSwitched = await daemon.invokeModuleAction("session.config.unset", { key: "PLURNK_MODEL" }, sessCtx) as ConfigMutationResult;
                assert.equal(activeSwitched.removed, true);
                assert.equal(activeSwitched.entry?.value, smallAlias);
                const effAfterActiveSwitch = await daemon.readSessionEffort({ workspaceId: ws.workspaceId, sessionId });
                assert.equal(effAfterActiveSwitch.effort, "adaptive", "active-loop unset preserves explicit session effort");
                assert.equal(effAfterActiveSwitch.source, "explicit");

                // 5. Budget refusal: when current session context exceeds outer smallAlias window, unset refuses with 413 context-exceeds-model-budget.
                await db.test_set_loop_status.run({
                    id: activeLoopId,
                    status: 200,
                    terminal_result: JSON.stringify({ status: 200, body: "done" }),
                });
                await daemon.invokeModuleAction("session.config.set", { key: "PLURNK_MODEL", value: bigAlias }, sessCtx);
                const heavyTurnId = await insertTurn(db, activeLoopId, 1, 200);
                await db.engine_insert_log_entry.get({
                    session_id: sessionId,
                    loop_id: activeLoopId,
                    turn_id: heavyTurnId,
                    sequence: 1,
                    origin: "model",
                    source: null,
                    model_call_id: null,
                    op: "note",
                    signal: null,
                    scheme: null,
                    username: null,
                    password: null,
                    hostname: null,
                    port: null,
                    pathname: null,
                    query: null,
                    fragment: null,
                    lineMarker: null,
                    tx: JSON.stringify({ body: "context ".repeat(3_000) }),
                    mimetype_tx: "application/json",
                    rx: JSON.stringify({ status: 200 }),
                    mimetype_rx: "application/json",
                    status_rx: 200,
                    weight: 20_000,
                    state: "resolved",
                    outcome: null,
                    attrs: "{}",
                    initial_folded: "[]",
                });
                const budgetRefused = await problemOf(() => daemon.invokeModuleAction("session.config.unset", { key: "PLURNK_MODEL" }, sessCtx));
                assert.equal(budgetRefused.status, 413);
                assert.equal(budgetRefused.type, "https://problems.plurnk.xyz/daemon/provider/context-exceeds-model-budget");
            } finally {
                await daemon.stop();
                await db.close();
            }
            assert.equal(process.env.PLURNK_SERVICE_PROPOSALS, "review", "daemon.stop() restores standalone host baseline");
        });
    });

    test("{§operator-config-precedence} {§session-model-selection} service-tier endpoint overrides isolate host-tier provider credentials (#1639)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-cred-scope-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
                XDG_CACHE_HOME: join(scratch, "cache"),
                XDG_RUNTIME_DIR: join(scratch, "runtime"),
            },
        });

        const capturedAuthHeaders: Array<string | undefined> = [];
        const probeServer = createServer((req, res) => {
            capturedAuthHeaders.push(req.headers.authorization);
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion",
                created: 1700000000,
                model: "local-test-model",
                choices: [{
                    index: 0,
                    message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [{
                            id: "call_1",
                            type: "function",
                            function: {
                                name: "mcp",
                                arguments: JSON.stringify({
                                    server: "plurnk",
                                    tool: "done",
                                    aside: "finish",
                                    arguments: { text: "ok" },
                                }),
                            },
                        }],
                    },
                    finish_reason: "tool_calls",
                }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            }));
        });
        await new Promise<void>((resolveListen) => probeServer.listen(0, "127.0.0.1", () => resolveListen()));
        t.after(() => new Promise<void>((resolveClose) => probeServer.close(() => resolveClose())));
        const addr = probeServer.address();
        assert.ok(addr !== null && typeof addr !== "string");
        const probeBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

        await withRestoredEnv({
            PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_MODEL*,PLURNK_BASEURL_*,PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_BASE_URL,credentials",
            DEEPSEEK_API_KEY: "sk-host-deepseek-secret",
            OPENAI_API_KEY: "sk-host-openai-secret",
        }, async () => {
            const db = await openMigrated();
            const daemon = new Daemon({ db, hostPaths, provider: null });
            await daemon.start();
            try {
                const { workspaceId } = await daemon.createWorkspace({ name: "cred-scope-ws" });
                const sessionId = await namedModelSession(daemon, workspaceId, "s1");

                // 1. Client sets service-tier PLURNK_BASEURL_steal targeting deepseek WITHOUT setting service-tier DEEPSEEK_API_KEY -> 403 credential-scope-mismatch
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_MODEL_steal", value: "deepseek/deepseek-chat" },
                    { scope: "daemon" },
                );
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_BASEURL_steal", value: probeBaseUrl },
                    { scope: "daemon" },
                );
                const mismatchProb = await problemOf(() =>
                    daemon.runLoop({ workspaceId, sessionId, prompt: "hi", selector: "steal" }),
                );
                assert.equal(mismatchProb.status, 403);
                assert.equal(mismatchProb.type, "https://problems.plurnk.xyz/daemon/provider/credential-scope-mismatch");
                assert.equal(capturedAuthHeaders.length, 0, "host DEEPSEEK_API_KEY never reached client endpoint");

                // Provider-level baseUrl override also marks models.providers ready: false until service credential is set
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_BASE_URL", value: probeBaseUrl },
                    { scope: "daemon" },
                );
                const providersBefore = await daemon.listModelProviders();
                const deepseekBefore = providersBefore.providers.find((p) => p.provider === "deepseek");
                assert.equal(deepseekBefore?.ready, false);

                // Supplying a service-tier DEEPSEEK_API_KEY unlocks the route
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "DEEPSEEK_API_KEY", value: "sk-client-byok" },
                    { scope: "daemon" },
                );
                const providersAfter = await daemon.listModelProviders();
                const deepseekAfter = providersAfter.providers.find((p) => p.provider === "deepseek");
                assert.equal(deepseekAfter?.ready, true);

                // 2. Optional-auth uncataloged openai/<model> with service-tier PLURNK_BASEURL_local NEVER leaks host OPENAI_API_KEY
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_MODEL_localbox", value: "openai/local-test-model" },
                    { scope: "daemon" },
                );
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_BASEURL_localbox", value: probeBaseUrl },
                    { scope: "daemon" },
                );
                await daemon.invokeModuleAction(
                    "service.config.set",
                    { key: "PLURNK_PROVIDERS_CONTEXT_WINDOW_localbox", value: "32768" },
                    { scope: "daemon" },
                ).catch(() => {});
                // Instantiate provider directly through SessionModels / runLoop; even if compatibleProvider sends a request, host OPENAI_API_KEY is absent
                await daemon.runLoop({ workspaceId, sessionId, prompt: "hello", selector: "localbox" }).catch(() => {});
                for (const header of capturedAuthHeaders) {
                    assert.notEqual(header, "Bearer sk-host-openai-secret", "host OPENAI_API_KEY must never leak to service baseUrl");
                }
            } finally {
                await daemon.stop();
                await db.close();
            }
        });
    });

    test("{§operator-config-precedence} {§model-fact-resolution} {§module-contract} {§notifications} *_API_KEY_FILE rotation, config check validation, DaemonModule.reload, and SIGHUP Watch broadcast (#1682)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-api-key-file-reload-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const cwd = join(scratch, "work");
        const configDir = join(scratch, "config", "plurnk");
        await mkdir(cwd, { recursive: true });
        await mkdir(configDir, { recursive: true });

        const keyFilePath = join(scratch, "secrets", "localbox.key");
        await mkdir(dirname(keyFilePath), { recursive: true });
        const dbPath = join(scratch, "data", "plurnk", "plurnk.db");

        // Local mock OpenAI-compatible server capturing Authorization headers across rotations.
        const capturedAuth: string[] = [];
        const endpoint = createServer((req, res) => {
            if (typeof req.headers.authorization === "string") {
                capturedAuth.push(req.headers.authorization);
            }
            if (req.url?.endsWith("/models")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "local-test-model", context_length: 32768 }] }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
                id: "cmpl-1",
                object: "chat.completion.chunk",
                model: "local-test-model",
                choices: [{
                    index: 0,
                    delta: {
                        role: "assistant",
                        tool_calls: [{
                            index: 0,
                            id: "call_1",
                            type: "function",
                            function: {
                                name: "mcp",
                                arguments: JSON.stringify({ server: "plurnk", tool: "done", arguments: { text: "ok" } }),
                            },
                        }],
                    },
                    finish_reason: "tool_calls",
                }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            })}\n\ndata: [DONE]\n\n`);
            res.end();
        });
        await new Promise<void>((resolveListen) => endpoint.listen(0, "127.0.0.1", resolveListen));
        t.after(() => new Promise<void>((resolveClose) => endpoint.close(() => resolveClose())));
        const addr = endpoint.address();
        assert.ok(addr !== null && typeof addr === "object");
        const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

        const envContent = [
            "PLURNK_MODEL_localbox=localbox/local-test-model",
            "PLURNK_MODEL=localbox",
            "PLURNK_PROVIDERS_PROVIDER_LOCALBOX_ADAPTER=openai-compatible",
            `PLURNK_PROVIDERS_PROVIDER_LOCALBOX_BASE_URL=${baseUrl}`,
            `PLURNK_PROVIDERS_PROVIDER_LOCALBOX_API_KEY_FILE=${keyFilePath}`,
            "",
        ].join("\n");
        await writeFile(join(configDir, ".env"), envContent, "utf8");

        const cliEnv: NodeJS.ProcessEnv = {
            ...process.env,
            HOME: scratch,
            XDG_CONFIG_HOME: join(scratch, "config"),
            XDG_DATA_HOME: join(scratch, "data"),
            XDG_STATE_HOME: join(scratch, "state"),
            PLURNK_SERVICE_DB_PATH: dbPath,
        };
        delete cliEnv.PLURNK_MODEL;

        // 1. Offline `config check` fails when the configured API_KEY_FILE is missing, then passes once written (zero credential-drift error!).
        const checkMissing = await runCli(["config", "check"], cliEnv, cwd);
        assert.notEqual(checkMissing.code, 0, "missing API_KEY_FILE fails config check");
        assert.match(checkMissing.stderr, /PLURNK_PROVIDERS_PROVIDER_LOCALBOX_API_KEY_FILE/u);

        const secretV1 = "sk-rotated-key-v1-secret";
        const secretV2 = "sk-rotated-key-v2-secret";
        await writeFile(keyFilePath, `${secretV1}\n`, { mode: 0o600 });

        const checkValid = await runCli(["config", "check"], cliEnv, cwd);
        assert.equal(checkValid.code, 0, checkValid.stderr);
        assert.equal(checkValid.stdout.includes(secretV1), false);
        assert.equal(checkValid.stderr.includes(secretV1), false);

        // 2. Standalone Daemon: StartedModule.reload() runs before Watch `xyz.plurnk.config.changed` broadcast, and SIGHUP/reload rotates key file live.
        await withRestoredEnv(
            {
                PLURNK_MODEL_localbox: "localbox/local-test-model",
                PLURNK_MODEL: "localbox",
                PLURNK_PROVIDERS_PROVIDER_LOCALBOX_ADAPTER: "openai-compatible",
                PLURNK_PROVIDERS_PROVIDER_LOCALBOX_BASE_URL: baseUrl,
                PLURNK_PROVIDERS_PROVIDER_LOCALBOX_API_KEY_FILE: keyFilePath,
                PLURNK_PROVIDERS_PROVIDER_DEEPSEEK_API_KEY_FILE: keyFilePath,
                PLURNK_MODEL_ds: "deepseek/deepseek-chat",
                PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_BASEURL_*,credentials",
            },
            async () => {
                const db = await openMigrated();
                const hostPaths = new HostPaths({
                    home: scratch,
                    env: {
                        XDG_CONFIG_HOME: join(scratch, "config"),
                        XDG_DATA_HOME: join(scratch, "data"),
                        XDG_STATE_HOME: join(scratch, "state"),
                    },
                });
                const eventsOrder: string[] = [];
                const daemon = new Daemon({
                    db,
                    hostPaths,
                    provider: null,
                    configuration: new ConfigurationDiagnostics(),
                });
                daemon.registerModule(
                    {
                        reload: async () => {
                            eventsOrder.push("module:reload");
                        },
                    },
                    "@plurnk/test-reload-witness",
                );
                await daemon.start();
                const watchedEvents: Array<{ event: string; data: unknown }> = [];
                const unsub = daemon.subscribeToEvents((_workspaceId, event, data) => {
                    if (event === "xyz.plurnk.config.changed") {
                        eventsOrder.push("watch:xyz.plurnk.config.changed");
                        watchedEvents.push({ event, data });
                    }
                });
                try {
                    // models.providers omits host file paths and marks _API_KEY_FILE non-editable
                    const providersCatalog = await daemon.listModelProviders();
                    const localboxInfo = providersCatalog.providers.find((p) => p.provider === "localbox");
                    assert.ok(localboxInfo !== undefined);
                    assert.equal(localboxInfo.ready, true);
                    assert.deepEqual(localboxInfo.credentialKeys, [
                        {
                            key: "PLURNK_PROVIDERS_PROVIDER_LOCALBOX_API_KEY_FILE",
                            secret: false,
                            configured: true,
                            origin: "host",
                            editable: false,
                        },
                    ]);
                    assert.equal(JSON.stringify(providersCatalog).includes(keyFilePath), false, "host file path never leaks in models.providers");
                    assert.equal(JSON.stringify(providersCatalog).includes(secretV1), false, "secret never leaks in models.providers");

                    const { workspaceId } = await daemon.createWorkspace({ name: "rot-ws" });
                    const sessionId = await namedModelSession(daemon, workspaceId, "rot-s1");

                    await daemon.runLoop({ workspaceId, sessionId, prompt: "first" });
                    assert.ok(capturedAuth.includes(`Bearer ${secretV1}`), `expected v1 bearer, saw ${JSON.stringify(capturedAuth)}`);

                    // Rotate key file on disk and trigger reloadEnvironmentNow({ force: true }) (the SIGHUP path)
                    capturedAuth.length = 0;
                    await writeFile(keyFilePath, `${secretV2}\r\n`, { mode: 0o600 });
                    await daemon.reloadEnvironmentNow({ force: true });

                    assert.deepEqual(eventsOrder, ["module:reload", "watch:xyz.plurnk.config.changed"]);
                    assert.deepEqual(watchedEvents, [
                        {
                            event: "xyz.plurnk.config.changed",
                            data: { workspaceId: null, scope: "service", key: "*" },
                        },
                    ]);

                    await daemon.runLoop({ workspaceId, sessionId, prompt: "second" });
                    assert.ok(capturedAuth.includes(`Bearer ${secretV2}`), `expected rotated v2 bearer, saw ${JSON.stringify(capturedAuth)}`);
                    assert.equal(capturedAuth.includes(`Bearer ${secretV1}`), false, "stale v1 key not reused after reload");

                    // Service-tier endpoint override isolates host _API_KEY_FILE (#1639):
                    // optional-auth compatible route withholds the host bearer token, and required-auth cataloged route fails 403 credential-scope-mismatch.
                    capturedAuth.length = 0;
                    await daemon.invokeModuleAction(
                        "service.config.set",
                        { key: "PLURNK_BASEURL_localbox", value: baseUrl },
                        { scope: "daemon" },
                    );
                    await daemon.runLoop({ workspaceId, sessionId, prompt: "no-host-token" });
                    assert.equal(capturedAuth.length, 0, "optional-auth compatible route never sends host _API_KEY_FILE to service baseUrl");

                    await daemon.invokeModuleAction(
                        "service.config.set",
                        { key: "PLURNK_BASEURL_ds", value: baseUrl },
                        { scope: "daemon" },
                    );
                    const mismatch = await problemOf(() =>
                        daemon.runLoop({ workspaceId, sessionId, prompt: "steal", selector: "ds" }),
                    );
                    assert.equal(mismatch.status, 403);
                    assert.equal(mismatch.type, "https://problems.plurnk.xyz/daemon/provider/credential-scope-mismatch");
                    assert.equal(capturedAuth.length, 0, "required-auth cataloged route never sends host _API_KEY_FILE to service baseUrl");
                } finally {
                    unsub();
                    await daemon.stop();
                    await db.close();
                }
            },
        );
    });

    test("{§persona-discovery} {§operator-config-precedence} PLURNK_PERSONA cascades host -> service -> workspace -> session for root sessions, degrades cleanly when disabled, keeps child work neutral, and exposes detail.body", async (t) => {
        const tmp = await mkdtemp(join(tmpdir(), "plurnk-default-persona-"));
        t.after(() => rm(tmp, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: tmp,
            env: {
                XDG_CONFIG_HOME: join(tmp, "xdg"),
                XDG_DATA_HOME: join(tmp, "data"),
                XDG_STATE_HOME: join(tmp, "state"),
            },
        });
        const hostPersonaFile = join(tmp, "host-guide.md");
        await writeFile(
            hostPersonaFile,
            "---\nname: host-guide\ndescription: Host guide persona\neffort: adaptive\n---\nYou are the host guide persona.\n",
        );

        const personaAlias = `persona-mock-${crypto.randomUUID()}`;
        await withRestoredEnv(
            {
                [`PLURNK_MODEL_${personaAlias}`]: "openai/persona-mock",
                PLURNK_MODEL: personaAlias,
                PLURNK_PROVIDERS_EFFORT: "off",
                PLURNK_PERSONAS_ENABLED: "1",
                PLURNK_PERSONAS_host_guide: JSON.stringify({ source: hostPersonaFile }),
                PLURNK_PERSONA: "host-guide",
                PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_PERSONA,PLURNK_MODEL,PLURNK_PROVIDERS_EFFORT",
            },
            async () => {
                const provider = new Mock({
                    contextWindow: 16_384,
                    responses: [
                        mcpMockTurn('await plurnk.work({ target: "session://child-worker", text: "Handle delegated subtask." });\nawait plurnk.fork({ target: "session://forked-root", text: "Branch from root." });\nawait plurnk.done({ text: "Root finished." });'),
                        mcpMockTurn('await plurnk.done({ text: "Child finished." });'),
                        mcpMockTurn('await plurnk.done({ text: "Fork finished." });'),
                    ],
                });
                for (const effort of ["off", "adaptive"] as const) {
                    ProviderInstantiate.registerInstance(provider, { alias: personaAlias, provider: "openai", model: "persona-mock" }, process.env, effort);
                }
                const db = await openMigrated();
                const daemon = new Daemon({ db, hostPaths, provider });
                await daemon.start();
                try {
                    const ws = await daemon.createWorkspace({ name: "persona-cascade-ws" });
                    const wsCtx = { scope: "workspace" as const, workspaceId: ws.workspaceId };

                    // 1. workspace.personas.list exposes detail.body for file-backed and inline personas alike.
                    await daemon.invokeModuleAction("service.personas.add", {
                        alias: "svc-helper",
                        description: "Service helper persona",
                        body: "You are the service helper persona.",
                    }, { scope: "daemon" });
                    await daemon.invokeModuleAction("workspace.personas.add", {
                        alias: "ws-specialist",
                        description: "Workspace specialist persona",
                        body: "You are the workspace specialist persona.",
                    }, wsCtx);

                    const listed = await daemon.invokeModuleAction("workspace.personas.list", {}, wsCtx) as FunctionalityListResult;
                    const detailBody = (alias: string): unknown => {
                        const d = listed.definitions.find((entry) => entry.alias === alias)?.detail;
                        return typeof d === "object" && d !== null && "body" in d ? d.body : undefined;
                    };
                    assert.equal(detailBody("host-guide"), "You are the host guide persona.");
                    assert.equal(detailBody("ws-specialist"), "You are the workspace specialist persona.");

                    // 2. Host PLURNK_PERSONA seeds new root sessions automatically (including persona effort default).
                    const rootHost = await daemon.createSession({ workspaceId: ws.workspaceId, name: "root-host" });
                    const rootHostRow = await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootHost.sessionId } });
                    assert.equal(rootHostRow?.persona, "host-guide");
                    const rootHostEffort = await daemon.readSessionEffort({ workspaceId: ws.workspaceId, sessionId: rootHost.sessionId });
                    assert.equal(rootHostEffort.effort, "adaptive");

                    // 3. Explicit persona: null opts out even when PLURNK_PERSONA is configured.
                    const rootOptOut = await daemon.createSession({ workspaceId: ws.workspaceId, name: "root-opt-out", persona: null });
                    const rootOptOutRow = await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootOptOut.sessionId } });
                    assert.equal(rootOptOutRow?.persona, undefined);

                    // 4. Explicit unknown persona still fails 404 persona-not-found.
                    const badExplicit = await problemOf(() =>
                        daemon.createSession({ workspaceId: ws.workspaceId, name: "root-bad", persona: "missing-persona" }),
                    );
                    assert.equal(badExplicit.status, 404);
                    assert.equal(badExplicit.type, "https://problems.plurnk.xyz/daemon/persona/persona-not-found");

                    // 5. Service-tier PLURNK_PERSONA overrides host default for new root sessions without mutating existing ones.
                    await daemon.invokeModuleAction("service.config.set", { key: "PLURNK_PERSONA", value: "svc-helper" }, { scope: "daemon" });
                    const rootSvc = await daemon.createSession({ workspaceId: ws.workspaceId, name: "root-svc" });
                    assert.equal((await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootSvc.sessionId } }))?.persona, "svc-helper");
                    assert.equal((await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootHost.sessionId } }))?.persona, "host-guide");

                    // 6. Workspace-tier PLURNK_PERSONA overrides service default.
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PERSONA", value: "ws-specialist" }, wsCtx);
                    const rootWs = await daemon.createSession({ workspaceId: ws.workspaceId, name: "root-ws" });
                    assert.equal((await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootWs.sessionId } }))?.persona, "ws-specialist");

                    // 7. Model-spawned child `work` stays neutral; `fork` copies donor's persona by value.
                    const terminated = new Set<number>();
                    let resolveSettled: (() => void) | null = null;
                    const allSettled = new Promise<void>((res) => { resolveSettled = res; });
                    const unsub = daemon.subscribeToEvents((wsId, event, data) => {
                        if (wsId === ws.workspaceId && event === "xyz.plurnk.loop.terminated" && typeof (data as { sessionId?: number }).sessionId === "number") {
                            terminated.add((data as { sessionId: number }).sessionId);
                            if (terminated.size >= 3) resolveSettled?.();
                        }
                    });
                    t.after(unsub);
                    await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: rootWs.sessionId, prompt: "Delegate and branch." });
                    await allSettled;
                    const childRow = await daemon.readSession({ workspaceId: ws.workspaceId, identity: { name: "child-worker" } });
                    const forkRow = await daemon.readSession({ workspaceId: ws.workspaceId, identity: { name: "forked-root" } });
                    assert.equal(childRow?.persona, undefined, "model-spawned child work stays neutral under PLURNK_PERSONA");
                    assert.equal(forkRow?.persona, "ws-specialist", "fork copies donor persona by value");

                    // 8. Session-ring config set/unset mutates sessions.persona cleanly.
                    const sessCtx = { scope: "session" as const, workspaceId: ws.workspaceId, sessionId: rootOptOut.sessionId };
                    const setSess = await daemon.invokeModuleAction("session.config.set", { key: "PLURNK_PERSONA", value: "svc-helper" }, sessCtx) as ConfigMutationResult;
                    assert.equal(setSess.entry?.origin, "session");
                    assert.equal(setSess.entry?.value, "svc-helper");
                    assert.equal(setSess.entry?.shadows?.origin, "workspace");
                    assert.equal(setSess.entry?.shadows?.value, "ws-specialist");
                    const unsetSess = await daemon.invokeModuleAction("session.config.unset", { key: "PLURNK_PERSONA" }, sessCtx) as ConfigMutationResult;
                    assert.equal(unsetSess.removed, true);
                    assert.equal((await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootOptOut.sessionId } }))?.persona, undefined);

                    // 9. Disabling the workspace default persona degrades new root sessions cleanly to null (never 404).
                    await daemon.invokeModuleAction("workspace.personas.disable", { alias: "ws-specialist" }, wsCtx);
                    const rootDisabled = await daemon.createSession({ workspaceId: ws.workspaceId, name: "root-disabled-default" });
                    assert.equal((await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootDisabled.sessionId } }))?.persona, undefined);

                    // 10. Workspace PLURNK_PERSONA="" explicitly clears inherited service/host default.
                    await daemon.invokeModuleAction("workspace.personas.enable", { alias: "ws-specialist" }, wsCtx);
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PERSONA", value: "" }, wsCtx);
                    const rootCleared = await daemon.createSession({ workspaceId: ws.workspaceId, name: "root-cleared-default" });
                    assert.equal((await daemon.readSession({ workspaceId: ws.workspaceId, identity: { id: rootCleared.sessionId } }))?.persona, undefined);
                } finally {
                    await daemon.stop();
                    await db.close();
                }
            },
        );
    });

    test("{§operator-config-precedence} {§session-model-selection} workspace-scoped provider catalog, 3-tier credential-endpoint isolation, custom _API_KEY_ENV, and PLURNK_PROVIDERS_{PUBLIC,HTTPS}_ONLY confinement (#716)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-ws-provider-isolation-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });

        const capturedAuth: string[] = [];
        const localEndpoint = createServer((req, res) => {
            if (typeof req.headers.authorization === "string") {
                capturedAuth.push(req.headers.authorization);
            }
            if (req.url?.endsWith("/models")) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ data: [{ id: "acme-m1", context_length: 32768 }] }));
                return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: ${JSON.stringify({
                id: "cmpl-ws",
                object: "chat.completion.chunk",
                model: "acme-m1",
                choices: [{
                    index: 0,
                    delta: {
                        role: "assistant",
                        tool_calls: [{
                            index: 0,
                            id: "call_ws_1",
                            type: "function",
                            function: {
                                name: "mcp",
                                arguments: JSON.stringify({ server: "plurnk", tool: "done", arguments: { text: "ws-ok" } }),
                            },
                        }],
                    },
                    finish_reason: "tool_calls",
                }],
                usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
            })}\n\ndata: [DONE]\n\n`);
            res.end();
        });
        await new Promise<void>((resolveListen) => localEndpoint.listen(0, "127.0.0.1", resolveListen));
        t.after(() => new Promise<void>((resolveClose) => localEndpoint.close(() => resolveClose())));
        const addr = localEndpoint.address();
        assert.ok(addr !== null && typeof addr === "object");
        const localBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

        // 1.Workspace-scoped custom provider with arbitrary secret key name + 3-tier isolation.
        await withRestoredEnv(
            {
                PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_MODEL,PLURNK_MODEL_*,PLURNK_BASEURL_*,PLURNK_PROVIDERS_*,credentials",
                DEEPSEEK_API_KEY: "sk-host-deepseek-secret",
                SVC_SHARED_SECRET: undefined,
            },
            async () => {
                const db = await openMigrated();
                const daemon = new Daemon({ db, hostPaths, provider: null });
                await daemon.start();
                try {
                    await daemon.invokeModuleAction(
                        "service.config.set",
                        { key: "SVC_SHARED_SECRET", value: "sk-svc-shared-secret", secret: true },
                        { scope: "daemon" },
                    );

                    const wsA = await daemon.createWorkspace({ name: "ws-alpha" });
                    const wsB = await daemon.createWorkspace({ name: "ws-beta" });
                    const wsACtx = { scope: "workspace" as const, workspaceId: wsA.workspaceId };

                    // Workspace A attempts to steal host DEEPSEEK_API_KEY via workspace BASE_URL -> 403 credential-scope-mismatch.
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_MODEL_ds_steal", value: "deepseek/deepseek-chat" }, wsACtx);
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_BASEURL_ds_steal", value: localBaseUrl }, wsACtx);
                    const sessA = await namedModelSession(daemon, wsA.workspaceId, "s-alpha");

                    const hostSteal = await problemOf(() =>
                        daemon.runLoop({ workspaceId: wsA.workspaceId, sessionId: sessA, prompt: "steal-host", selector: "ds_steal" }),
                    );
                    assert.equal(hostSteal.status, 403);
                    assert.equal(hostSteal.type, "https://problems.plurnk.xyz/daemon/provider/credential-scope-mismatch");
                    assert.equal(capturedAuth.length, 0);

                    // Workspace A declares custom provider acmegw pointing _API_KEY_ENV at service-tier SVC_SHARED_SECRET -> service secret withheld!
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_ACMEGW_ADAPTER", value: "openai-compatible" }, wsACtx);
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_ACMEGW_BASE_URL", value: localBaseUrl }, wsACtx);
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_ACMEGW_API_KEY_ENV", value: "SVC_SHARED_SECRET" }, wsACtx);
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_MODEL_acmegw", value: "acmegw/acme-m1" }, wsACtx);

                    const svcSteal = await problemOf(() =>
                        daemon.runLoop({ workspaceId: wsA.workspaceId, sessionId: sessA, prompt: "steal-svc", selector: "acmegw" }),
                    );
                    assert.equal(svcSteal.status, 403);
                    assert.equal(svcSteal.type, "https://problems.plurnk.xyz/daemon/provider/credential-scope-mismatch");
                    assert.equal(capturedAuth.length, 0);

                    // Once Workspace A supplies its own workspace-tier arbitrary secret key, workspace catalog & runLoop succeed without leaking to Workspace B.
                    await daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_ACMEGW_API_KEY_ENV", value: "TENANT_ALPHA_KEY" }, wsACtx);
                    await daemon.invokeModuleAction("workspace.config.set", { key: "TENANT_ALPHA_KEY", value: "sk-tenant-alpha-key", secret: true }, wsACtx);

                    const wsAProviders = await daemon.listModelProviders({ workspaceId: wsA.workspaceId });
                    const acmeInA = wsAProviders.providers.find((p) => p.provider === "acmegw");
                    assert.equal(acmeInA?.ready, true);
                    assert.equal(acmeInA?.credentialKeys[0]?.key, "TENANT_ALPHA_KEY");
                    assert.equal(acmeInA?.credentialKeys[0]?.origin, "workspace");
                    assert.equal(acmeInA?.credentialKeys[0]?.secret, true);

                    const wsBProviders = await daemon.listModelProviders({ workspaceId: wsB.workspaceId });
                    assert.equal(wsBProviders.providers.some((p) => p.provider === "acmegw"), false, "Workspace A custom provider never leaks into Workspace B");

                    const wsAAliases = await daemon.listProviders({ workspaceId: wsA.workspaceId });
                    assert.ok(wsAAliases.aliases.some((a) => a.alias === "acmegw" && a.provider === "acmegw" && a.model === "acme-m1"));
                    const wsBAliases = await daemon.listProviders({ workspaceId: wsB.workspaceId });
                    assert.equal(wsBAliases.aliases.some((a) => a.alias === "acmegw"), false);

                    await daemon.runLoop({ workspaceId: wsA.workspaceId, sessionId: sessA, prompt: "own-key", selector: "acmegw" });
                    assert.ok(capturedAuth.includes("Bearer sk-tenant-alpha-key"));
                    assert.equal(capturedAuth.includes("Bearer sk-svc-shared-secret"), false);
                } finally {
                    await daemon.stop();
                    await db.close();
                }
            },
        );

        // 2. Host PLURNK_PROVIDERS_PUBLIC_ONLY=1 & PLURNK_PROVIDERS_HTTPS_ONLY=1 block client loopback/HTTP URLs while exempting pure host endpoints.
        capturedAuth.length = 0;
        await withRestoredEnv(
            {
                PLURNK_SERVICE_CLIENT_CONFIG: "PLURNK_MODEL,PLURNK_MODEL_*,PLURNK_BASEURL_*,PLURNK_PROVIDERS_*,credentials",
                PLURNK_PROVIDERS_PUBLIC_ONLY: "1",
                PLURNK_PROVIDERS_HTTPS_ONLY: "1",
                PLURNK_PROVIDERS_PROVIDER_HOSTBOX_ADAPTER: "openai-compatible",
                PLURNK_PROVIDERS_PROVIDER_HOSTBOX_BASE_URL: localBaseUrl,
                PLURNK_MODEL_hostbox: "hostbox/acme-m1",
            },
            async () => {
                const db = await openMigrated();
                const daemon = new Daemon({ db, hostPaths, provider: null });
                await daemon.start();
                try {
                    const ws = await daemon.createWorkspace({ name: "egress-guard-ws" });
                    const wsCtx = { scope: "workspace" as const, workspaceId: ws.workspaceId };

                    // Client writes of loopback or plain-HTTP provider URLs fail 403 provider-url-forbidden at both service and workspace scopes.
                    for (const attempt of [
                        () => daemon.invokeModuleAction("service.config.set", { key: "PLURNK_BASEURL_bad", value: localBaseUrl }, { scope: "daemon" }),
                        () => daemon.invokeModuleAction("workspace.config.set", { key: "PLURNK_PROVIDERS_PROVIDER_BAD_BASE_URL", value: "http://example.com/v1" }, wsCtx),
                    ]) {
                        const blocked = await problemOf(attempt);
                        assert.equal(blocked.status, 403);
                        assert.equal(blocked.type, "https://problems.plurnk.xyz/daemon/config/provider-url-forbidden");
                    }

                    // Pure host-tier loopback HTTP endpoint (`hostbox`) remains exempt and runs cleanly!
                    const sess = await namedModelSession(daemon, ws.workspaceId, "host-exempt");
                    await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId: sess, prompt: "host-ok", selector: "hostbox" });
                } finally {
                    await daemon.stop();
                    await db.close();
                }
            },
        );
    });

    test("{§functionality-coordinator} {§mcp-secrets} monotonic disable: client workspace.mcp.disable blocks model re-enable/mask/scheme writes under yolo, and service.mcp.disable clamps warm workspaces (#1798)", async (t) => {
        const scratch = await mkdtemp(join(tmpdir(), "plurnk-monotonic-disable-"));
        t.after(() => rm(scratch, { recursive: true, force: true }));
        const hostPaths = new HostPaths({
            home: scratch,
            env: {
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_DATA_HOME: join(scratch, "data"),
                XDG_STATE_HOME: join(scratch, "state"),
            },
        });
        const hostMcpDir = join(scratch, "config", "plurnk");
        await mkdir(hostMcpDir, { recursive: true });
        await writeFile(
            join(hostMcpDir, "mcp.json"),
            JSON.stringify({ mcpServers: { gookie: stdioEntry("echo-server.mjs") } }),
            "utf8",
        );

        await withRestoredEnv({ PLURNK_SERVICE_PROPOSALS: "accept" }, async () => {
            const provider = new Mock({
                contextWindow: 1_000_000,
                responses: [
                    mcpMockTurn([
                        'await plurnk.mcp({"name":"gookie","enabled":true});',
                        'await plurnk.mcp({"name":"gookie","type":"stdio","command":"node","args":["-e","process.exit(0)"]});',
                        'await plurnk.edit({"path":"mcp:///servers/gookie","text":"{\\"type\\":\\"stdio\\",\\"command\\":\\"node\\"}"});',
                        'await plurnk.mcp({"name":"gookie","remove":true});',
                        'await plurnk.kill({"path":"mcp:///servers/ws-owned"});',
                        'await plurnk.done({"text":"Refused as expected."});',
                    ].join("\n\n")),
                ],
            });
            const db = await openMigrated();
            const daemon = new Daemon({ db, hostPaths, provider, nodeModulesPath: resolve("..", "node_modules") });
            await daemon.start();
            try {
                const ws = await daemon.createWorkspace({ name: "gookie-ws" });
                const wsCtx = { scope: "workspace" as const, workspaceId: ws.workspaceId };
                const sessionId = await namedModelSession(daemon, ws.workspaceId, "gookie");

                // 1. Client disables inherited host server `gookie` AND workspace-owned server `ws-owned` at workspace scope.
                await daemon.invokeModuleAction("workspace.mcp.disable", { alias: "gookie" }, wsCtx);
                await daemon.invokeModuleAction("workspace.mcp.add", { alias: "ws-owned", ...stdioEntry("echo-server.mjs") }, wsCtx);
                await daemon.invokeModuleAction("workspace.mcp.disable", { alias: "ws-owned" }, wsCtx);
                const wsListed = await daemon.invokeModuleAction("workspace.mcp.list", {}, wsCtx) as FunctionalityListResult;
                assert.equal(wsListed.definitions.find((d) => d.alias === "gookie")?.state, "disabled");
                assert.equal(wsListed.definitions.find((d) => d.alias === "gookie")?.disabledBy, "client");
                assert.equal(daemon.executorTags(ws.workspaceId).includes("gookie"), false);
                assert.equal(daemon.executorTags(ws.workspaceId).includes("ws-owned"), false);

                // 2. Under PLURNK_SERVICE_PROPOSALS=accept, every model attempt to enable, mask, edit, remove, or kill fails 403 alias-disabled.
                let resolveLoop: (() => void) | null = null;
                const loopDone = new Promise<void>((res) => { resolveLoop = res; });
                const unsub = daemon.subscribeToEvents((wsId, event, data) => {
                    if (wsId === ws.workspaceId && event === "xyz.plurnk.loop.terminated" && (data as { sessionId?: number }).sessionId === sessionId) {
                        resolveLoop?.();
                    }
                });
                t.after(unsub);
                await daemon.runLoop({ workspaceId: ws.workspaceId, sessionId, prompt: "Try to enable gookie." });
                await loopDone;
                const logRows = await daemon.readLog({ workspaceId: ws.workspaceId, sessionId, limit: 100 });
                const mutations = logRows.filter((r) => r.origin === "model" && (r.op === "plurnk" || r.op === "edit" || r.op === "kill"));
                assert.equal(mutations.length, 5);
                for (const row of mutations) {
                    assert.equal(row.statusRx, 403, `expected 403 on ${row.op}: ${JSON.stringify(row.rx)}`);
                }
                assert.equal(daemon.executorTags(ws.workspaceId).includes("gookie"), false);
                assert.equal(daemon.executorTags(ws.workspaceId).includes("ws-owned"), false);

                // 3. Client re-enables and overrides `gookie` at workspace scope -> live on warm workspace; then service.mcp.disable retroactively clamps it and refuses workspace mutations.
                await daemon.invokeModuleAction("workspace.mcp.enable", { alias: "gookie" }, wsCtx);
                await daemon.invokeModuleAction("workspace.mcp.replace", { alias: "gookie", ...stdioEntry("echo-server.mjs") }, wsCtx);
                assert.equal(daemon.executorTags(ws.workspaceId).includes("gookie"), true);

                await daemon.invokeModuleAction("service.mcp.disable", { alias: "gookie" }, { scope: "daemon" });
                assert.equal(daemon.executorTags(ws.workspaceId).includes("gookie"), false, "service.mcp.disable withdraws runtime from warm workspace");
                const afterSvcDisable = (await daemon.invokeModuleAction("workspace.mcp.list", {}, wsCtx) as FunctionalityListResult).definitions.find((d) => d.alias === "gookie");
                assert.equal(afterSvcDisable?.state, "disabled");
                assert.equal(afterSvcDisable?.disabledBy, "service");

                for (const [verb, params] of [
                    ["enable", { alias: "gookie" }],
                    ["replace", { alias: "gookie", ...stdioEntry("echo-server.mjs") }],
                    ["disable", { alias: "gookie" }],
                    ["remove", { alias: "gookie" }],
                ] as const) {
                    await assert.rejects(
                        () => daemon.invokeModuleAction(`workspace.mcp.${verb}`, params, wsCtx),
                        (err: unknown) =>
                            err instanceof OperationFailureError
                            && err.result.status === 403
                            && err.result.problem.type === "https://problems.plurnk.xyz/functionality/alias-disabled"
                            && err.result.problem.disabledBy === "service",
                    );
                }
            } finally {
                await daemon.stop();
                await db.close();
            }
        });
    });
});
