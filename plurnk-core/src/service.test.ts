import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import HostPaths from "./config/HostPaths.ts";
import OperatorConfig from "./config/OperatorConfig.ts";
import Paths from "./Paths.ts";
import Service from "./service.ts";

describe("Service config and credential diagnostics", () => {
    test("{§installation} {§operator-config-precedence} systemd unit inspection: system-only, user-only, both-installed, and neither-installed shapes", () => {
        const userUnitPath = "/home/tay/.config/systemd/user/plurnk.service";
        const systemUnitPath = "/etc/systemd/system/plurnk.service";

        // 1. Only a system unit is installed and owns the running daemon.
        const systemOnly = Service.inspectSystemdUnits({
            userUnitPath,
            systemUnitPath,
            daemonPid: 35812,
            exists: (path) => path === systemUnitPath,
            probe: (scope) => scope === "system"
                ? { activeState: "active", subState: "running", mainPid: 35812 }
                : null,
        });
        const systemOnlyLines = Service.formatSystemdLines(systemOnly, 35812);
        assert.deepEqual(systemOnlyLines, [
            `systemd system unit: ${systemUnitPath} (active (running), main pid 35812, owns daemon)`,
        ]);
        assert.equal(systemOnlyLines.some((line) => line.includes("user unit")), false);

        // 2. Only a user unit is installed and owns the running daemon.
        const userOnly = Service.inspectSystemdUnits({
            userUnitPath,
            systemUnitPath,
            daemonPid: 4100,
            exists: (path) => path === userUnitPath,
            probe: (scope) => scope === "user"
                ? { activeState: "active", subState: "running", mainPid: 4100 }
                : null,
        });
        const userOnlyLines = Service.formatSystemdLines(userOnly, 4100);
        assert.deepEqual(userOnlyLines, [
            `systemd user unit: ${userUnitPath} (active (running), main pid 4100, owns daemon)`,
        ]);
        assert.equal(userOnlyLines.some((line) => line.includes("system unit")), false);

        // 3. Both user and system units are installed; disambiguates which owns the daemon.
        const bothInstalled = Service.inspectSystemdUnits({
            userUnitPath,
            systemUnitPath,
            daemonPid: 35812,
            exists: () => true,
            probe: (scope) => scope === "system"
                ? { activeState: "active", subState: "running", mainPid: 35812 }
                : { activeState: "inactive", subState: "dead" },
        });
        const bothLines = Service.formatSystemdLines(bothInstalled, 35812);
        assert.deepEqual(bothLines, [
            `systemd user unit: ${userUnitPath} (inactive (dead), does not own daemon)`,
            `systemd system unit: ${systemUnitPath} (active (running), main pid 35812, owns daemon)`,
        ]);

        // 4. Neither unit is installed.
        const neither = Service.inspectSystemdUnits({
            userUnitPath,
            systemUnitPath,
            daemonPid: null,
            exists: () => false,
            probe: () => null,
        });
        assert.deepEqual(Service.formatSystemdLines(neither, null), ["systemd: no unit installed"]);
    });

    test("{§installation} {§operator-config-precedence} macOS launchd user agent inspection and packaged plurnk.plist template", async () => {
        const agentPath = "/Users/tay/Library/LaunchAgents/plurnk.plist";

        const runningOwner = Service.inspectLaunchdAgent({
            agentPath,
            daemonPid: 9120,
            exists: (path) => path === agentPath,
            probe: () => ({ state: "running", pid: 9120 }),
        });
        assert.equal(
            Service.formatLaunchdLine(runningOwner, 9120),
            `launchd user agent: ${agentPath} (running, pid 9120, owns daemon)`,
        );

        const nonOwner = Service.inspectLaunchdAgent({
            agentPath,
            daemonPid: 9120,
            exists: (path) => path === agentPath,
            probe: () => ({ state: "not running" }),
        });
        assert.equal(
            Service.formatLaunchdLine(nonOwner, 9120),
            `launchd user agent: ${agentPath} (not running, does not own daemon)`,
        );

        const absent = Service.inspectLaunchdAgent({
            agentPath,
            daemonPid: null,
            exists: () => false,
            probe: () => null,
        });
        assert.equal(Service.formatLaunchdLine(absent, null), "launchd: no user agent installed");

        const hostPaths = new HostPaths({ home: "/Users/tay" });
        assert.equal(hostPaths.userLaunchdAgentFile, agentPath);

        const plist = await readFile(Paths.launchdAgent, "utf8");
        assert.match(plist, /^<\?xml version="1\.0" encoding="UTF-8"\?>/u);
        assert.match(plist, /<!DOCTYPE plist PUBLIC "-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN"/u);
        assert.match(plist, /<key>Label<\/key>\s*<string>plurnk<\/string>/u);
        assert.match(plist, /<string>plurnk-service<\/string>\s*<string>start<\/string>/u);
        assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/u);
    });

    test("{§installation} {§operator-config-precedence} assertRouteReady names missing provider credentials and passes when present", () => {
        assert.throws(
            () => Service.assertRouteReady({ provider: "deepseek", model: "deepseek-v4-flash" }, {}, "PLURNK_MODEL"),
            (cause: unknown) => {
                assert.ok(cause instanceof Error);
                assert.match(cause.message, /PLURNK_MODEL selects deepseek\/deepseek-v4-flash/);
                assert.match(cause.message, /DEEPSEEK_API_KEY/);
                return true;
            },
        );
        assert.doesNotThrow(() =>
            Service.assertRouteReady(
                { provider: "deepseek", model: "deepseek-v4-flash" },
                { DEEPSEEK_API_KEY: "sk-live-secret" },
                "PLURNK_MODEL",
            ),
        );
        assert.throws(
            () => Service.assertRouteReady(
                { alias: "cloud", provider: "openrouter", model: "qwen/qwen3-coder" },
                {},
                "PLURNK_MODEL_CHILD",
            ),
            /PLURNK_MODEL_CHILD selects cloud \(openrouter\/qwen\/qwen3-coder\), which requires OPENROUTER_API_KEY/,
        );
    });

    test("{§installation} {§operator-config-precedence} staleOperatorFiles and formatRestartRequired detect operator file edits after daemon start", () => {
        const configFile = "/home/tay/.config/plurnk/.env";
        const localConfigFile = "/home/tay/.config/plurnk/.env.local";
        const status = { pid: 35812, startedAt: 1_700_000_000_000 };

        const stale = Service.staleOperatorFiles(
            status,
            [configFile, localConfigFile],
            (path) => path === configFile ? 1_700_000_060_000 : 1_699_999_000_000,
        );
        assert.deepEqual(stale, [configFile]);
        const message = Service.formatRestartRequired(status, stale, false);
        assert.ok(message !== null);
        assert.match(message, /restart required/);
        assert.ok(message.includes(configFile));
        assert.ok(message.includes("35812"));

        const fresh = Service.staleOperatorFiles(
            status,
            [configFile, localConfigFile],
            () => 1_699_999_000_000,
        );
        assert.deepEqual(fresh, []);
        assert.equal(Service.formatRestartRequired(status, fresh, false), null);

        // Once hot-reloaded, reloadedAt advances past the edit; only bind-time drift requires restart.
        const reloadedStatus = {
            pid: 35812,
            startedAt: 1_700_000_000_000,
            reloadedAt: 1_700_000_090_000,
        };
        assert.deepEqual(
            Service.staleOperatorFiles(reloadedStatus, [configFile, localConfigFile], () => 1_700_000_060_000),
            [],
        );
        assert.equal(Service.formatRestartRequired(reloadedStatus, [], false), null);

        const bindDriftStatus = {
            ...reloadedStatus,
            restartRequired: [`PLURNK_PORT changed in ${configFile}; restart the daemon to apply.`],
        };
        const bindMsg = Service.formatRestartRequired(bindDriftStatus, [], false);
        assert.ok(bindMsg !== null);
        assert.match(bindMsg, /restart required: PLURNK_PORT changed in/);
    });

    test("{§installation} {§operator-config-precedence} detectCredentialDrift catches shell-vs-file divergence without printing secret values", () => {
        const configFile = "/home/tay/.config/plurnk/.env";
        const shellSecret = "sk-shell-rotated-value-never-print";
        const fileSecret = "sk-file-stale-value-never-print";

        // Disagree: fails naming the variable and both sources, never the values.
        const disagree = Service.detectCredentialDrift(
            { DEEPSEEK_API_KEY: shellSecret },
            [{ path: configFile, content: `DEEPSEEK_API_KEY="${fileSecret}"\nPLURNK_MODEL=deepseek/deepseek-v4-flash\n` }],
            {},
        );
        assert.equal(disagree.length, 1);
        assert.equal(disagree[0].key, "DEEPSEEK_API_KEY");
        assert.match(disagree[0].message, /DEEPSEEK_API_KEY/);
        assert.match(disagree[0].message, /process environment/);
        assert.ok(disagree[0].message.includes(configFile));
        assert.equal(disagree[0].message.includes(shellSecret), false);
        assert.equal(disagree[0].message.includes(fileSecret), false);

        // Agree: zero drift errors.
        const agree = Service.detectCredentialDrift(
            { DEEPSEEK_API_KEY: shellSecret },
            [{ path: configFile, content: `DEEPSEEK_API_KEY="${shellSecret}"\n` }],
            {},
        );
        assert.deepEqual(agree, []);

        // Absent in one or both: zero drift errors.
        assert.deepEqual(
            Service.detectCredentialDrift(
                { DEEPSEEK_API_KEY: shellSecret },
                [{ path: configFile, content: "PLURNK_MODEL=deepseek/deepseek-v4-flash\n" }],
                {},
            ),
            [],
        );
        assert.deepEqual(
            Service.detectCredentialDrift(
                {},
                [{ path: configFile, content: `DEEPSEEK_API_KEY="${fileSecret}"\n` }],
                {},
            ),
            [],
        );
    });

    test("{§installation} {§credential-authority} {§operator-config-precedence} OperatorConfig never copies ambient credentials into the seeded config directory", async () => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-no-credential-copy-"));
        const ambientSecret = "sk-ambient-secret-must-never-be-written";
        const prior = process.env.DEEPSEEK_API_KEY;
        process.env.DEEPSEEK_API_KEY = ambientSecret;
        try {
            const paths = new HostPaths({ env: { DEEPSEEK_API_KEY: ambientSecret }, home: join(root, "home") });
            assert.equal(await OperatorConfig.ensure(paths), true);
            const entries = await readdir(paths.configDir);
            for (const entry of entries) {
                const text = await readFile(join(paths.configDir, entry), "utf8");
                assert.equal(text.includes(ambientSecret), false, `${entry} must not contain ambient credentials`);
            }
        } finally {
            if (prior === undefined) delete process.env.DEEPSEEK_API_KEY;
            else process.env.DEEPSEEK_API_KEY = prior;
            await rm(root, { recursive: true, force: true });
        }
    });

    test("{§startup-admission} {§credential-authority} {§auth-configuration} startupSecurityWarnings is silent on loopback and warns on unauthenticated or non-HTTPS non-loopback binds", () => {
        // 1. Loopback emits no warning whether authenticated or unauthenticated.
        assert.deepEqual(
            Service.startupSecurityWarnings({
                authenticated: false,
                host: "127.0.0.1",
                port: 1066,
                issuer: "",
            }),
            [],
        );
        assert.deepEqual(
            Service.startupSecurityWarnings({
                authenticated: true,
                host: "::1",
                port: 1066,
                issuer: "http://127.0.0.1:8080",
            }),
            [],
        );

        // 2. Non-loopback without PLURNK_AUTH_ISSUER warns about unauthenticated network exposure.
        assert.deepEqual(
            Service.startupSecurityWarnings({
                authenticated: false,
                host: "0.0.0.0",
                port: 1066,
                issuer: "",
            }),
            [
                "plurnk-service: warning: listening unauthenticated on non-loopback 0.0.0.0:1066; configure PLURNK_AUTH_ISSUER or front remote access with an authenticating TLS proxy",
            ],
        );

        // 3. Non-loopback with non-HTTPS issuer warns about TLS; HTTPS issuer emits no warning.
        assert.deepEqual(
            Service.startupSecurityWarnings({
                authenticated: true,
                host: "::",
                port: 1066,
                issuer: "http://127.0.0.1:8080",
            }),
            [
                "plurnk-service: warning: listening on non-loopback [::]:1066 without HTTPS PLURNK_AUTH_ISSUER; front remote access with TLS",
            ],
        );
        assert.deepEqual(
            Service.startupSecurityWarnings({
                authenticated: true,
                host: "0.0.0.0",
                port: 1066,
                issuer: "https://id.example.com",
            }),
            [],
        );
    });
});
