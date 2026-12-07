import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import OperatorEnvCascade from "./OperatorEnvCascade.ts";

describe("OperatorEnvCascade", () => {
    test("{§operator-config-precedence} live reload adds, updates, and deletes operator-file keys while preserving bootEnv and CLI flags", async () => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-cascade-unit-"));
        try {
            const operatorConfigFile = join(root, ".env");
            const localConfigFile = join(root, ".env.local");
            const env: NodeJS.ProcessEnv = {
                SHELL_PINNED: "from-shell",
                PLURNK_SERVICE_MAX_TURNS: "7",
            };
            const defaultsMap = new Map<string, { value: string; owner: string }>([
                ["PLURNK_PORT", { value: "1066", owner: "@plurnk/plurnk-contracts" }],
                ["PLURNK_SERVICE_MAX_TURNS", { value: "-1", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_MAX_STRIKES", { value: "3", owner: "@plurnk/plurnk-service" }],
            ]);
            const cliFlags = new Map([
                ["PLURNK_SERVICE_MAX_STRIKES", { value: "9", flagName: "--service-max-strikes" }],
            ]);

            const cascade = new OperatorEnvCascade({
                bootEnv: { SHELL_PINNED: "from-shell" },
                cliFlags,
                envFiles: [],
                configFile: null,
                localConfigFile,
                operatorConfigFile,
                defaultsMap,
                declares: (key) => defaultsMap.has(key) || key.startsWith("PLURNK_MODEL"),
                env,
            });

            const first = cascade.refreshIfChanged({ force: true });
            assert.equal(first.changed, true);
            assert.equal(env.PLURNK_SERVICE_MAX_TURNS, "-1");
            assert.equal(env.PLURNK_SERVICE_MAX_STRIKES, "9");
            assert.equal(env.SHELL_PINNED, "from-shell");
            assert.equal(cascade.refreshIfChanged().changed, false);

            cascade.pinBindTimeValues();

            await writeFile(
                operatorConfigFile,
                [
                    "SHELL_PINNED=from-dotenv",
                    "PLURNK_SERVICE_MAX_TURNS=12",
                    "PLURNK_SERVICE_MAX_STRIKES=1",
                    "PLURNK_MODEL_fast=openai/gpt-5",
                    "PLURNK_MODEL=fast",
                    "OPENAI_API_KEY=sk-test",
                    "",
                ].join("\n"),
                "utf8",
            );

            const second = cascade.refreshIfChanged();
            assert.equal(second.changed, true);
            assert.equal(env.SHELL_PINNED, "from-shell", "bootEnv outranks .env");
            assert.equal(env.PLURNK_SERVICE_MAX_STRIKES, "9", "CLI flag outranks .env");
            assert.equal(env.PLURNK_SERVICE_MAX_TURNS, "12", ".env overrides .env.defaults");
            assert.equal(env.PLURNK_MODEL_fast, "openai/gpt-5");
            assert.equal(env.PLURNK_MODEL, "fast");
            assert.equal(env.OPENAI_API_KEY, "sk-test");
            assert.deepEqual(second.restartRequired, []);

            // Delete keys from .env and edit bind-time PLURNK_PORT.
            await writeFile(
                operatorConfigFile,
                "PLURNK_PORT=2048\n",
                "utf8",
            );

            const third = cascade.refreshIfChanged();
            assert.equal(third.changed, true);
            assert.equal(env.PLURNK_SERVICE_MAX_TURNS, "-1", "deleted .env key reverts to .env.defaults");
            assert.equal(env.PLURNK_MODEL_fast, undefined, "deleted custom key is removed from env");
            assert.equal(env.PLURNK_MODEL, undefined);
            assert.equal(env.OPENAI_API_KEY, undefined);
            assert.equal(env.SHELL_PINNED, "from-shell", "bootEnv remains untouched");
            assert.equal(env.PLURNK_PORT, "1066", "bind-time key stays pinned in running daemon");
            assert.equal(third.restartRequired.length, 1);
            assert.equal(third.restartRequired[0].key, "PLURNK_PORT");
            assert.match(third.restartRequired[0].message, /PLURNK_PORT changed in .*\.env; restart the daemon to apply\./);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("{§configuration-repair-path} {§operator-config-precedence} malformed live .env entries are contained without crashing", async () => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-cascade-malformed-"));
        try {
            const operatorConfigFile = join(root, ".env");
            const localConfigFile = join(root, ".env.local");
            const env: NodeJS.ProcessEnv = {};
            const cascade = new OperatorEnvCascade({
                bootEnv: {},
                cliFlags: new Map(),
                envFiles: [],
                configFile: null,
                localConfigFile,
                operatorConfigFile,
                defaultsMap: new Map([["PLURNK_PORT", { value: "1066", owner: "@plurnk/plurnk-contracts" }]]),
                declares: () => true,
                env,
            });
            cascade.refreshIfChanged({ force: true });
            await writeFile(operatorConfigFile, "NOT A VALID KEY=oops\nVALID_KEY=ok\n", "utf8");
            const reloaded = cascade.refreshIfChanged();
            assert.equal(reloaded.changed, true);
            assert.equal(env.VALID_KEY, "ok");
            assert.equal(env["NOT A VALID KEY"], undefined);
            assert.equal(reloaded.parseErrors.length, 1);
            assert.match(reloaded.parseErrors[0].message, /Malformed environment entry/);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("{§operator-config-precedence} Stage 2 service overrides layer above host, emit loud shadow notices only for explicit host values, clamp ceilings, and ignore hard-floor keys", async () => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-cascade-service-"));
        try {
            const operatorConfigFile = join(root, ".env");
            const localConfigFile = join(root, ".env.local");
            await writeFile(
                operatorConfigFile,
                [
                    "PLURNK_MODEL=openai/gpt-4o",
                    "PLURNK_SERVICE_MAX_COMMANDS=5",
                    "PLURNK_SERVICE_GIT_ALLOWED=0",
                    "",
                ].join("\n"),
                "utf8",
            );
            const env: NodeJS.ProcessEnv = {};
            const defaultsMap = new Map<string, { value: string; owner: string }>([
                ["PLURNK_PORT", { value: "1066", owner: "@plurnk/plurnk-contracts" }],
                ["PLURNK_SERVICE_WAIT_SEC", { value: "300", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_MAX_COMMANDS", { value: "-1", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_GIT_ALLOWED", { value: "1", owner: "@plurnk/plurnk-service" }],
            ]);
            const cascade = new OperatorEnvCascade({
                bootEnv: { PLURNK_SERVICE_PROPOSALS: "review" },
                cliFlags: new Map(),
                envFiles: [],
                configFile: null,
                localConfigFile,
                operatorConfigFile,
                defaultsMap,
                declares: () => true,
                env,
            });
            cascade.refreshIfChanged({ force: true });
            assert.equal(env.PLURNK_MODEL, "openai/gpt-4o");
            assert.equal(env.PLURNK_SERVICE_WAIT_SEC, "300");

            cascade.setServiceEntries(new Map([
                // Shadows explicit .env value → wins & emits loud shadow notice.
                ["PLURNK_MODEL", { value: "anthropic/claude-sonnet", secret: false }],
                // Shadows explicit bootEnv value → wins & emits loud shadow notice.
                ["PLURNK_SERVICE_PROPOSALS", { value: "accept", secret: false }],
                // Shadows only .env.defaults → wins silently (no shadow notice).
                ["PLURNK_SERVICE_WAIT_SEC", { value: "120", secret: false }],
                // Ceiling: host=5, service=10 → clamped to 5 (most-restrictive-wins).
                ["PLURNK_SERVICE_MAX_COMMANDS", { value: "10", secret: false }],
                // Ceiling: host=0, service=1 → clamped to 0.
                ["PLURNK_SERVICE_GIT_ALLOWED", { value: "1", secret: false }],
                // Hard floor: bind-time key is ignored even if present in service store.
                ["PLURNK_PORT", { value: "9999", secret: false }],
                // Secret stored in ServiceSecretStore.
                ["OPENAI_API_KEY", { value: "sk-service-secret", secret: true }],
            ]));

            const applied = cascade.refreshIfChanged();
            assert.equal(applied.changed, true);
            assert.equal(env.PLURNK_MODEL, "anthropic/claude-sonnet");
            assert.equal(env.PLURNK_SERVICE_PROPOSALS, "accept");
            assert.equal(env.PLURNK_SERVICE_WAIT_SEC, "120");
            assert.equal(env.PLURNK_SERVICE_MAX_COMMANDS, "5", "ceiling cannot widen above host");
            assert.equal(env.PLURNK_SERVICE_GIT_ALLOWED, "0", "boolean ceiling cannot re-enable git");
            assert.equal(env.PLURNK_PORT, "1066", "bind-time hard floor is never overridden by service tier");
            assert.equal(env.OPENAI_API_KEY, "sk-service-secret");
            assert.equal(cascade.sources.get("OPENAI_API_KEY"), "service (secret)");
            assert.equal(cascade.sources.get("PLURNK_MODEL"), "service");

            const shadowKeys = applied.serviceShadows.map((s) => s.key).toSorted();
            assert.deepEqual(shadowKeys, ["PLURNK_MODEL", "PLURNK_SERVICE_PROPOSALS"]);
            assert.match(applied.serviceShadows.find((s) => s.key === "PLURNK_MODEL")!.message, /shadows/u);

            // Clearing service entries restores host values cleanly.
            cascade.setServiceEntries(new Map());
            const restored = cascade.refreshIfChanged();
            assert.equal(restored.changed, true);
            assert.equal(env.PLURNK_MODEL, "openai/gpt-4o");
            assert.equal(env.PLURNK_SERVICE_PROPOSALS, "review");
            assert.equal(env.PLURNK_SERVICE_WAIT_SEC, "300");
            assert.equal(env.OPENAI_API_KEY, undefined);
            assert.deepEqual(restored.serviceShadows, []);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    test("{§operator-config-precedence} {§host-path-layout} conf.d drop-ins layer lexically beneath .env, hot-reload on create/edit/delete, and gate vendor conf.d on system root", async () => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-cascade-dropin-"));
        try {
            const userDir = join(root, "user");
            const confD = join(userDir, "conf.d");
            const storeDir = join(root, "nix-store");
            const vendorHigh = join(root, "vendor-high", "plurnk", "conf.d");
            const vendorLow = join(root, "vendor-low", "plurnk", "conf.d");
            await mkdir(confD, { recursive: true });
            await mkdir(storeDir, { recursive: true });
            await mkdir(vendorHigh, { recursive: true });
            await mkdir(vendorLow, { recursive: true });

            // Populate vendor drop-ins (must stay inert until PLURNK_SERVICE_ROOTS includes "system").
            await writeFile(join(vendorLow, "10-vendor.conf"), "VENDOR_ONLY=low\nSHARED_VENDOR=from-low\n", "utf8");
            await writeFile(join(vendorHigh, "10-vendor.conf"), "SHARED_VENDOR=from-high\nPLURNK_SERVICE_WAIT_SEC=180\n", "utf8");

            // Ignored entries inside conf.d: dotfile, .bak, .sample, directory, dangling symlink.
            await writeFile(join(confD, ".hidden.conf"), "IGNORED_DOT=1\n", "utf8");
            await writeFile(join(confD, "10-base.conf.bak"), "IGNORED_BAK=1\n", "utf8");
            await writeFile(join(confD, "10-base.sample"), "IGNORED_SAMPLE=1\n", "utf8");
            await mkdir(join(confD, "20-dir.conf"));
            await symlink(join(storeDir, "missing.conf"), join(confD, "15-dangling.conf"));

            // Valid regular and symlinked drop-ins in lexical order.
            await writeFile(join(confD, "10-base.conf"), "PLURNK_MODEL_local=openai/qwen-small\nPLURNK_MODEL=local\nPLURNK_SERVICE_WAIT_SEC=240\n", "utf8");
            const nixTarget = join(storeDir, "hm-dropin.env");
            await writeFile(nixTarget, "PLURNK_MODEL_local=openai/qwen-large\nPLURNK_SERVICE_EXEC_ENV_INCLUDE=WAYLAND_DISPLAY\n", "utf8");
            await symlink(nixTarget, join(confD, "20-nix.env"));

            const operatorConfigFile = join(userDir, ".env");
            const localConfigFile = join(userDir, ".env.local");
            await writeFile(operatorConfigFile, "PLURNK_MODEL=from-user-dotenv\n", "utf8");

            const defaultsMap = new Map<string, { value: string; owner: string }>([
                ["PLURNK_SERVICE_ROOTS", { value: "project,plurnk,global", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_WAIT_SEC", { value: "300", owner: "@plurnk/plurnk-service" }],
                ["PLURNK_SERVICE_EXEC_ENV_INCLUDE", { value: "", owner: "@plurnk/plurnk-service" }],
            ]);

            const bootTarget: NodeJS.ProcessEnv = {};
            OperatorEnvCascade.applyBootFiles({
                bootEnv: {},
                envFiles: [],
                configFile: null,
                localConfigFile,
                operatorConfigFile,
                configDropInDir: confD,
                vendorConfigDropInDirs: [vendorHigh, vendorLow],
                cliFlags: new Map(),
                env: bootTarget,
            });
            assert.equal(bootTarget.VENDOR_ONLY, undefined, "applyBootFiles stays hermetic when system root is absent");
            assert.equal(bootTarget.PLURNK_MODEL_local, "openai/qwen-large", "20-nix.env overrides 10-base.conf");
            assert.equal(bootTarget.PLURNK_MODEL, "from-user-dotenv", "user .env overrides conf.d");

            const env: NodeJS.ProcessEnv = {};
            const cascade = new OperatorEnvCascade({
                bootEnv: {},
                cliFlags: new Map(),
                envFiles: [],
                configFile: null,
                localConfigFile,
                operatorConfigFile,
                configDropInDir: confD,
                vendorConfigDropInDirs: [vendorHigh, vendorLow],
                defaultsMap,
                declares: (key) => defaultsMap.has(key) || key.startsWith("PLURNK_MODEL"),
                env,
            });

            const initial = cascade.refreshIfChanged({ force: true });
            assert.equal(initial.changed, true);
            assert.equal(env.IGNORED_DOT, undefined);
            assert.equal(env.IGNORED_BAK, undefined);
            assert.equal(env.IGNORED_SAMPLE, undefined);
            assert.equal(env.VENDOR_ONLY, undefined, "vendor conf.d ignored by default");
            assert.equal(env.SHARED_VENDOR, undefined);
            assert.equal(env.PLURNK_MODEL_local, "openai/qwen-large");
            assert.equal(env.PLURNK_SERVICE_WAIT_SEC, "240");
            assert.equal(env.PLURNK_SERVICE_EXEC_ENV_INCLUDE, "WAYLAND_DISPLAY");
            assert.equal(env.PLURNK_MODEL, "from-user-dotenv");
            assert.equal(cascade.sources.get("PLURNK_MODEL_local"), join(confD, "20-nix.env"));
            assert.equal(cascade.sources.get("PLURNK_SERVICE_WAIT_SEC"), join(confD, "10-base.conf"));
            assert.equal(cascade.sources.get("PLURNK_MODEL"), operatorConfigFile);
            assert.equal(cascade.refreshIfChanged().changed, false);

            // Live creation of 30-dynamic.conf inside conf.d triggers hot-reload and opts into system vendor roots.
            await writeFile(
                join(confD, "30-dynamic.conf"),
                "PLURNK_SERVICE_ROOTS=project,plurnk,global,system\nDYNAMIC_DROPIN=active\n",
                "utf8",
            );
            const afterCreate = cascade.refreshIfChanged();
            assert.equal(afterCreate.changed, true);
            assert.equal(env.DYNAMIC_DROPIN, "active");
            assert.equal(env.VENDOR_ONLY, "low", "system root activates vendor-low conf.d");
            assert.equal(env.SHARED_VENDOR, "from-high", "leftmost XDG_CONFIG_DIRS vendor-high overrides vendor-low");
            assert.equal(env.PLURNK_SERVICE_WAIT_SEC, "240", "user conf.d overrides vendor conf.d");

            // Live deletion of 20-nix.env and 30-dynamic.conf removes their keys and deactivates vendor conf.d.
            await rm(join(confD, "20-nix.env"));
            await rm(join(confD, "30-dynamic.conf"));
            const afterDelete = cascade.refreshIfChanged();
            assert.equal(afterDelete.changed, true);
            assert.equal(env.DYNAMIC_DROPIN, undefined, "deleted drop-in key is scrubbed");
            assert.equal(env.VENDOR_ONLY, undefined, "vendor conf.d deactivated once system root is removed");
            assert.equal(env.PLURNK_MODEL_local, "openai/qwen-small", "10-base.conf value is restored when 20-nix.env is deleted");
            assert.equal(env.PLURNK_SERVICE_EXEC_ENV_INCLUDE, "", "default is restored when 20-nix.env is deleted");
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
