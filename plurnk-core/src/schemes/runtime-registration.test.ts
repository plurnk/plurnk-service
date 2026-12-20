import assert from "node:assert/strict";
import test from "node:test";
import type { RuntimeInvocationDecl, Executor } from "@plurnk/plurnk-execs";
import type { Db } from "../sql/Db.ts";
import Engine from "../loop/Engine.ts";
import ExecutorRegistry, { type RegistryEntry } from "./ExecutorRegistry.ts";
import SchemeRegistry from "./SchemeRegistry.ts";
import type { SchemeManifest } from "./scheme-types.ts";

const invocation: RuntimeInvocationDecl = {
    body: { role: "input", required: true },
    example: { body: "example" },
};

const manifest = (name: string): SchemeManifest => ({
    name,
    channels: { body: "text/plain" },
    defaultChannel: "body",
    category: "data",
    writableBy: ["model"],
    volatile: false,
    modelVisible: true,
});

const executor = (tag: string): Executor => ({
    runtime: tag,
    glyph: "",
    manifest: manifest(tag),
    defaultChannel: "body",
    channels: { body: { mimetype: "text/plain" } },
    run: async () => ({ status: 200 }),
    probe: async () => ({ available: true }),
    effect: () => "read",
});

const registration = (tag: string, faceted = false): {
    tag: string;
    entry: RegistryEntry;
    scheme?: { claims(pathname: string): boolean };
} => ({
    tag,
    entry: {
        executor: executor(tag),
        namespaceOwner: { kind: "module", name: "@acme/module" },
        glyph: "",
        summary: `${tag} fixture.`,
        invocation,
        details: "",
        available: true,
        detail: undefined,
    },
    ...(faceted ? { scheme: { claims: () => true } } : {}),
});

test("{§core-extension-composition} runtime batches publish neither registry when one scheme claim collides", () => {
    const schemes = new SchemeRegistry();
    schemes.register("beta", { manifest: manifest("beta") });
    const executors = new ExecutorRegistry(new Map());
    const engine = new Engine({ db: {} as Db, schemes });
    engine.setExecutors(executors);

    assert.throws(
        () => engine.registerRuntimes([
            registration("alpha"),
            registration("beta"),
        ]),
        /scheme name 'beta'.*programmatic scheme 'beta'.*daemon module runtime '@acme\/module'/,
    );

    assert.equal(executors.entry("alpha"), undefined);
    assert.equal(executors.entry("beta"), undefined);
    assert.equal(schemes.has("alpha"), false);
});

test("{§core-extension-composition} {§executor-policy} module and workspace runtime registrations stay active across PLURNK_EXECS_ONLY and PLURNK_EXECS_<TAG>", async (t) => {
    const keys = ["PLURNK_EXECS_ONLY", "PLURNK_EXECS_BETA", "plurnk_execs_beta"];
    const previous = keys.map((key) => [key, process.env[key]] as const);
    const cases: Array<Record<string, string>> = [
        {},
        { PLURNK_EXECS_BETA: "0" },
        { plurnk_execs_beta: "FaLsE" },
        { PLURNK_EXECS_ONLY: "ALPHA", PLURNK_EXECS_BETA: "0" },
        { PLURNK_EXECS_ONLY: "" },
    ];
    try {
        for (const workspaceId of [undefined, 1]) {
            for (const env of cases) {
                await t.test(`{§core-extension-composition} {§executor-policy} ${workspaceId === undefined ? "daemon" : "workspace"}: ${JSON.stringify(env)}`, async () => {
                    for (const key of keys) delete process.env[key];
                    Object.assign(process.env, env);
                    const schemes = new SchemeRegistry();
                    const executors = new ExecutorRegistry(new Map());
                    const engine = new Engine({ db: {} as Db, schemes });
                    engine.setExecutors(executors);
                    const registrations = [registration("alpha", true), registration("beta")];
                    if (workspaceId === undefined) engine.registerRuntimes(registrations);
                    else (await engine.prepareWorkspaceRuntimes(workspaceId, "@acme/module", registrations))();
                    for (const tag of ["alpha", "beta"]) {
                        assert.notEqual(executors.entry(tag, workspaceId), undefined, `${tag} executor stays registered`);
                        assert.equal(schemes.has(tag, workspaceId), tag === "alpha", `${tag} scheme follows registration`);
                    }
                });
            }
        }
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
});
