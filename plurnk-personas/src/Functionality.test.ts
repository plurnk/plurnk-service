import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import {
    Problems,
    UNKNOWN_POSITION,
    type FunctionalityFamilyHandle,
    type KillStatement,
    type ParsedPath,
} from "@plurnk/plurnk-contracts";
import { SkillResourceError } from "@plurnk/plurnk-agent-skills";
import { ConfigurationError } from "@plurnk/plurnk-meta";
import type { ResolvedEditStatement, ResourceTreeSource, SchemeCtx } from "@plurnk/plurnk-schemes";
import createPersonasModule from "./daemon-module.ts";
import * as PersonasBarrel from "./index.ts";
import {
    Module,
    PERSONA_DEFINITION_SCHEMA,
    PERSONAS_FAMILY,
    PERSONAS_OWNER,
    PersonaScheme,
    PersonasActionError,
    PersonasFunctionality,
    formatPersonaMarkdown,
    inferPersonaNameFromPath,
    parsePersonaDefinitionObject,
    servicePersonas,
    validatePersonaScopes,
    validatePersonaVisibility,
    type PersonaDefinition,
    type PersonaSourceSeam,
} from "./index.ts";

const url = (raw: string, hostname: string | null, pathname: string): ParsedPath => ({
    kind: "url",
    raw,
    scheme: "persona",
    username: null,
    password: null,
    hostname,
    port: null,
    pathname,
    query: null,
    fragment: null,
});

describe("@plurnk/plurnk-personas", () => {
    const createFixture = async (
        t: TestContext,
        options: {
            readonly headless?: boolean;
            readonly persistedState?: unknown;
            readonly env?: NodeJS.ProcessEnv;
        } = {},
    ) => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-personas-mod-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const home = join(root, "home");
        const project = join(root, "project");
        const xdgPlurnk = join(root, "xdg-plurnk");
        const xdgAgents = join(root, "xdg-agents");
        const homeAgents = join(home, ".agents");
        await mkdir(home, { recursive: true });
        await mkdir(project, { recursive: true });
        await mkdir(xdgPlurnk, { recursive: true });
        await mkdir(xdgAgents, { recursive: true });
        await mkdir(homeAgents, { recursive: true });

        let moduleState: unknown = options.persistedState ?? null;
        const serviceConfigurationRoots = [
            { scope: "plurnk", directory: xdgPlurnk },
            { scope: "xdg-global", directory: xdgAgents },
            { scope: "global", directory: homeAgents },
        ];
        const seam: PersonaSourceSeam = {
            servicePaths: () => ({
                home,
                projectRoot: null,
                configurationRoots: serviceConfigurationRoots,
            }),
            workspacePaths: async () => ({
                home,
                projectRoot: options.headless === true ? null : project,
                configurationRoots: [
                    ...(options.headless === true ? [] : [{ scope: "project", directory: join(project, ".agents") }]),
                    ...serviceConfigurationRoots,
                ],
            }),
            readWorkspaceModuleState: async () => moduleState,
        };
        const functionality = new PersonasFunctionality(
            seam,
            options.env === undefined
                ? { env: { PLURNK_PERSONAS_ENABLED: "1" } }
                : { env: options.env },
        );
        return {
            root,
            home,
            project,
            xdgPlurnk,
            xdgAgents,
            homeAgents,
            seam,
            functionality,
            setModuleState: (next: unknown) => {
                moduleState = next;
            },
        };
    };

    test("{§persona-discovery} barrel and daemon-module factory expose module, family, and contained config diagnostics", async (t) => {
        assert.equal(PERSONAS_FAMILY, "personas");
        assert.equal(PERSONAS_OWNER, "@plurnk/plurnk-personas");
        assert.equal(typeof PersonasBarrel.Module.init, "function");
        assert.equal(typeof createPersonasModule, "function");

        const defaultMod = createPersonasModule();
        assert.deepEqual(defaultMod.contained, []);

        const invalidMod = Module.init({
            env: {
                PLURNK_PERSONAS_ENABLED: "1",
                PLURNK_PERSONAS_bad: "{broken",
            },
        });
        assert.equal(invalidMod.contained.length, 1);
        assert.equal(invalidMod.contained[0]?.key, "PLURNK_PERSONAS_bad");

        const { seam } = await createFixture(t);
        let registeredSchemeName = "";
        let registeredSource: ResourceTreeSource | null = null;
        const readers: Array<(workspaceId: number) => Promise<readonly unknown[]>> = [];
        const handle: FunctionalityFamilyHandle = {
            invoke: async () => ({ status: 200, body: { family: "personas", definitions: [], offset: 0, total: 0 } }),
            refresh: async () => {},
        };
        const mod = Module.init({
            env: { PLURNK_PERSONAS_ENABLED: "1" },
        });
        await mod.setup({
            ...seam,
            registerFunctionalityAdapter: () => handle,
            registerPersonaReader: (reader) => {
                readers.push(reader);
            },
            registerResourceTreeScheme: async (name, source) => {
                registeredSchemeName = name;
                registeredSource = source;
            },
        });
        assert.equal(registeredSchemeName, "persona");
        assert.ok(registeredSource !== null);
        assert.equal(readers.length, 1);
        assert.deepEqual(await readers[0](1), []);
        await assert.rejects(
            () =>
                mod.setup({
                    ...seam,
                    registerFunctionalityAdapter: () => handle,
                    registerPersonaReader: () => {},
                    registerResourceTreeScheme: async () => {},
                }),
            /personas module already set up/u,
        );
    });

    test("{§persona-discovery} discovers directory and single-file personas across the 4-tier cascade, merges cold workspace state, and isolates malformed files", async (t) => {
        const { project, xdgPlurnk, xdgAgents, homeAgents, functionality, setModuleState } = await createFixture(t);
        const projectAgentsDir = join(project, ".agents", "personas");
        await mkdir(join(projectAgentsDir, "reviewer"), { recursive: true });
        await mkdir(join(xdgPlurnk, "personas"), { recursive: true });
        await mkdir(join(xdgAgents, "personas"), { recursive: true });
        await mkdir(join(homeAgents, "personas"), { recursive: true });

        await writeFile(
            join(projectAgentsDir, "reviewer", "PERSONA.md"),
            "---\nname: reviewer\ndescription: Project reviewer\nmodel: fast\neffort: high\n---\nReview carefully.\n",
        );
        await writeFile(join(projectAgentsDir, "reviewer", "checklist.md"), "# Security\n");
        await writeFile(
            join(projectAgentsDir, "reviewer.md"),
            "---\nname: reviewer\ndescription: Shadowed\n---\nShadowed.\n",
        );
        await writeFile(
            join(projectAgentsDir, "architect.md"),
            "---\nname: architect\ndescription: System architect\neffort: medium\n---\nDesign cleanly.\n",
        );
        await writeFile(
            join(projectAgentsDir, "broken.md"),
            "---\nname: broken\ndescription: Empty body\n---\n   \n",
        );
        await writeFile(
            join(xdgPlurnk, "personas", "operator.md"),
            "---\nname: operator\ndescription: XDG operator\n---\nOperate.\n",
        );
        await writeFile(
            join(xdgAgents, "personas", "researcher.md"),
            "---\nname: researcher\ndescription: XDG researcher\n---\nResearch.\n",
        );
        await writeFile(
            join(homeAgents, "personas", "writer.md"),
            "---\nname: writer\ndescription: Home writer\n---\nWrite.\n",
        );

        setModuleState({
            version: 1,
            definitions: {
                writer: { origin: "service", enabled: false },
                custom: {
                    origin: "workspace",
                    enabled: true,
                    definition: { description: "Custom inline", body: "Act custom." },
                },
            },
        });

        const list = await functionality.read(1);
        assert.deepEqual(
            list.map((p) => p.name),
            ["architect", "custom", "operator", "researcher", "reviewer"],
        );
        assert.equal(functionality.notices(1).length, 1);
        assert.equal(functionality.configurationNotices({ workspaceId: 1 }).length, 1);
        assert.deepEqual(await functionality.trees(1).get("reviewer")?.list(), ["PERSONA.md", "checklist.md"]);
        assert.deepEqual(await functionality.trees(1).get("custom")?.list(), ["PERSONA.md"]);
    });

    test("{§persona-discovery} discover, admit, prepare, publish/undo, hotload refresh, and cold ConfigurationError handling", async (t) => {
        const { root, project, functionality } = await createFixture(t);
        const extDir = join(root, "pack");
        await mkdir(join(extDir, "triage"), { recursive: true });
        await writeFile(
            join(extDir, "triage", "PERSONA.md"),
            "---\nname: triage\ndescription: Issue triager\n---\nTriage issues.\n",
        );
        await writeFile(
            join(extDir, "mentor.md"),
            "---\nname: mentor\ndescription: Code mentor\n---\nMentor engineers.\n",
        );
        await writeFile(
            join(root, "unnamed-single.md"),
            "---\ndescription: Single file without name\n---\nStill valid when targeted directly.\n",
        );
        await writeFile(join(extDir, "invalid.md"), "not frontmatter");

        const fromDir = await functionality.discover({ source: extDir }, { workspaceId: 1 });
        assert.deepEqual(fromDir.map((c) => c.alias), ["mentor", "triage"]);
        const filtered = await functionality.discover({ source: extDir, query: "ment" }, { workspaceId: 1 });
        assert.deepEqual(filtered.map((c) => c.alias), ["mentor"]);

        const fromFile = await functionality.discover({ source: join(root, "unnamed-single.md") }, { workspaceId: 1 });
        assert.equal(fromFile[0]?.alias, "unnamed-single");
        const fromDirectDir = await functionality.discover({ source: join(extDir, "triage") }, { workspaceId: 1 });
        assert.equal(fromDirectDir[0]?.alias, "triage");

        await mkdir(join(root, "empty-pack"), { recursive: true });
        await assert.rejects(
            () => functionality.discover({ source: join(root, "empty-pack") }, { workspaceId: 1 }),
            PersonasActionError,
        );

        // Open discovery over active roots
        await mkdir(join(project, ".agents", "personas"), { recursive: true });
        await writeFile(
            join(project, ".agents", "personas", "helper.md"),
            "---\nname: helper\ndescription: Project helper\n---\nHelp out.\n",
        );
        const openAll = await functionality.discover({}, { workspaceId: 1 });
        assert.deepEqual(openAll.map((c) => c.alias), ["helper"]);
        const openFiltered = await functionality.discover({ query: "nomatch" }, { workspaceId: 1 });
        assert.deepEqual(openFiltered, []);

        // Source-backed directory & file admit + prepare
        const admittedDir = await functionality.admit(
            { alias: "triage", source: join(extDir, "triage"), effort: "medium" },
            { workspaceId: 1 },
        );
        const admittedFile = await functionality.admit(
            { alias: "mentor", source: join(extDir, "mentor.md"), model: "fast" },
            { workspaceId: 1 },
        );
        assert.equal(admittedDir.alias, "triage");
        assert.equal(admittedFile.alias, "mentor");

        await assert.rejects(() => functionality.discover({ source: "   " }, { workspaceId: 1 }), PersonasActionError);
        await assert.rejects(
            () => functionality.discover({ source: join(root, "nope") }, { workspaceId: 1 }),
            PersonasActionError,
        );
        await assert.rejects(
            () => functionality.discover({ source: join(extDir, "invalid.md") }, { workspaceId: 1 }),
            PersonasActionError,
        );

        const admitted = await functionality.admit(
            { alias: "professor", description: "Teacher", body: "Teach from invariants.", effort: "high" },
            { workspaceId: 1 },
        );
        assert.equal(admitted.alias, "professor");

        await assert.rejects(() => functionality.admit({ alias: "BAD!" }, { workspaceId: 1 }), PersonasActionError);
        await assert.rejects(
            () => functionality.admit({ alias: "good", unknown: 1 }, { workspaceId: 1 }),
            PersonasActionError,
        );

        let refreshCalls = 0;
        functionality.attach({
            invoke: async () => ({ status: 200, body: { family: "personas", definitions: [], offset: 0, total: 0 } }),
            refresh: async () => {
                refreshCalls += 1;
            },
        });

        const controller = new AbortController();
        const prepared = await functionality.prepare({
            workspaceId: 1,
            enabled: new Map([
                ["professor", { definition: admitted.definition }],
                ["triage", { definition: admittedDir.definition }],
                ["mentor", { definition: admittedFile.definition }],
                ["missing-src", { definition: { source: join(project, "does-not-exist.md") } }],
            ]),
            previous: null,
            admissions: [],
            failure: "publish-unavailable",
            signal: controller.signal,
            progress: () => {},
            retain: () => () => {},
        });
        const bodyOf = (outcome: unknown): unknown => {
            if (typeof outcome !== "object" || outcome === null || !("detail" in outcome)) return undefined;
            const detail = (outcome as { detail?: unknown }).detail;
            return typeof detail === "object" && detail !== null && "body" in detail ? detail.body : undefined;
        };
        const profOutcome = prepared.outcomes.get("professor");
        const triageOutcome = prepared.outcomes.get("triage");
        const mentorOutcome = prepared.outcomes.get("mentor");
        assert.equal(profOutcome?.state, "active");
        assert.equal(bodyOf(profOutcome), "Teach from invariants.");
        assert.equal(triageOutcome?.state, "active");
        assert.equal(bodyOf(triageOutcome), "Triage issues.");
        assert.equal(mentorOutcome?.state, "active");
        assert.equal(bodyOf(mentorOutcome), "Mentor engineers.");
        assert.equal(prepared.outcomes.get("missing-src")?.state, "unavailable");

        const undo = prepared.publish();
        await prepared.commit();
        assert.deepEqual((await functionality.read(1)).map((p) => p.name), ["mentor", "professor", "triage"]);
        assert.equal(refreshCalls, 1);

        undo?.();
        assert.equal(functionality.trees(1).size, 0);
        await functionality.teardown(prepared.snapshot, { workspaceId: 1 });

        await assert.rejects(
            () =>
                functionality.prepare({
                    workspaceId: 1,
                    enabled: new Map([["missing-src", { definition: { source: join(project, "does-not-exist.md") } }]]),
                    previous: null,
                    admissions: [],
                    failure: "reject",
                    signal: controller.signal,
                    progress: () => {},
                    retain: () => () => {},
                }),
            PersonasActionError,
        );

        const headless = await createFixture(t, { headless: true });
        await assert.rejects(
            () => headless.functionality.admit({ alias: "rel", source: "personas/rel.md" }, { workspaceId: 2 }),
            /requires a workspace project root/u,
        );
        await assert.rejects(
            () => headless.functionality.discover({ source: "personas/rel.md" }, { workspaceId: 2 }),
            /requires a workspace project root/u,
        );

        const brokenEnv = await createFixture(t, {
            env: {
                PLURNK_PERSONAS_ENABLED: "1",
                PLURNK_PERSONAS_broken: "not-json",
            },
        });
        assert.deepEqual(await brokenEnv.functionality.read(3), []);
        assert.equal(brokenEnv.functionality.notices(3)[0]?.kind, "configuration_unavailable");
    });

    test("{§persona-discovery} {§persona-scheme} PersonaScheme normalizes addresses, translates refusals, and executes whole editBatch and origin-aware kill", async () => {
        const invocations: Array<{ verb: string; params: unknown }> = [];
        const definitions = [
            { alias: "local", origin: "workspace" as const, state: "active" as const, definition: { description: "L", body: "B" } },
            { alias: "svc", origin: "service" as const, state: "active" as const, definition: { description: "S", body: "B" } },
            { alias: "off-svc", origin: "service" as const, state: "disabled" as const, definition: { description: "O", body: "B" } },
        ];
        const scheme = new PersonaScheme(
            { trees: () => new Map() },
            async (verb, params) => {
                invocations.push({ verb, params });
                if (verb === "list") return { status: 200, body: { family: "personas", definitions, offset: 0, total: definitions.length } };
                if (verb === "replace" && (params as { alias?: string }).alias === "conflict") {
                    const problem = Problems.create("personas:functionality", "conflict", 409, "Conflict.");
                    throw Object.assign(new Error(problem.detail), { problem });
                }
                return { status: 200 };
            },
        );

        assert.deepEqual(
            scheme.normalizeAddress(url("persona://professor/PERSONA.md", "professor", "/PERSONA.md")),
            { authority: "professor", pathname: "/PERSONA.md" },
        );
        assert.deepEqual(
            scheme.normalizeAddress(url("persona://professor.md", "professor.md", "")),
            { authority: "professor", pathname: "/PERSONA.md" },
        );
        assert.deepEqual(
            scheme.normalizeAddress(url("persona:///professor/refs/a.md", null, "/professor/refs/a.md")),
            { authority: "professor", pathname: "/refs/a.md" },
        );
        assert.deepEqual(
            scheme.normalizeAddress(url("persona:///professor", null, "/professor")),
            { authority: "professor", pathname: "/PERSONA.md" },
        );
        assert.deepEqual(
            scheme.normalizeAddress(url("persona:///", null, "/"), { forFind: true }),
            { authority: "*", pathname: "/" },
        );

        assert.equal(
            PersonasFunctionality.refusal({ code: "ENOENT" }, { authority: "p", pathname: "/PERSONA.md" })?.status,
            404,
        );
        assert.equal(
            PersonasFunctionality.refusal(
                new SkillResourceError("SKILL_PATH_OUTSIDE_ROOT", "Escape."),
                { authority: "p", pathname: "/../x" },
            )?.status,
            403,
        );
        assert.equal(
            PersonasFunctionality.refusal(
                new SkillResourceError("SKILL_RESOURCE_NOT_FILE", "Dir."),
                { authority: "p", pathname: "/d" },
            )?.status,
            400,
        );
        assert.equal(PersonasFunctionality.refusal(new Error("boom"), { authority: "p", pathname: "/x" }), null);

        const deleted: string[] = [];
        const ctx = {
            workspaceId: 1,
            sessionId: 2,
            entries: {
                delete: async (pathname: string) => {
                    deleted.push(pathname);
                    return { status: 200 };
                },
            },
        } as unknown as SchemeCtx;

        const edit = (target: ParsedPath | null, body: string | null, scoped = false): ResolvedEditStatement => ({
            op: "edit",
            headers: null,
            aside: null,
            target,
            lineMarker: scoped ? { marks: [1, 2] } : null,
            matcher: null,
            body,
            position: UNKNOWN_POSITION,
        });

        assert.equal((await scheme.editBatch([], ctx)).status, 400);
        assert.equal((await scheme.editBatch([edit(url("persona://local/PERSONA.md", "local", "/PERSONA.md"), "x", true)], ctx)).status, 400);
        assert.equal((await scheme.editBatch([edit(url("persona://BAD!/PERSONA.md", "BAD!", "/PERSONA.md"), "x")], ctx)).status, 400);
        assert.equal((await scheme.editBatch([edit(url("persona://local/PERSONA.md", "local", "/PERSONA.md"), "   ")], ctx)).status, 400);

        const mdEdit = await scheme.editBatch(
            [edit(url("persona://local.md", "local.md", ""), "---\ndescription: Updated\neffort: high\n---\nBody.\n")],
            ctx,
        );
        assert.deepEqual(mdEdit, { status: 200 });
        assert.deepEqual(invocations.at(-1), {
            verb: "replace",
            params: { alias: "local", description: "Updated", body: "Body.", effort: "high" },
        });
        assert.deepEqual(deleted, ["/PERSONA.md"]);

        const conflictEdit = await scheme.editBatch(
            [edit(url("persona://conflict.md", "conflict.md", ""), JSON.stringify({ description: "C", body: "B" }))],
            ctx,
        );
        assert.equal(conflictEdit.status, 409);

        const kill = (target: ParsedPath | null, scoped = false): KillStatement => ({
            op: "kill",
            headers: null,
            remote: null,
            aside: null,
            target,
            lineMarker: scoped ? { marks: [1, 2] } : null,
            matcher: null,
            body: null,
            position: UNKNOWN_POSITION,
        });

        assert.equal((await scheme.kill(kill(url("persona://local/PERSONA.md", "local", "/PERSONA.md"), true), ctx)).status, 400);
        assert.equal((await scheme.kill(kill(null), ctx)).status, 400);
        assert.equal((await scheme.kill(kill(url("persona://unknown/PERSONA.md", "unknown", "/PERSONA.md")), ctx)).status, 404);
        assert.equal((await scheme.kill(kill(url("persona://off-svc/PERSONA.md", "off-svc", "/PERSONA.md")), ctx)).status, 404);

        assert.deepEqual(await scheme.kill(kill(url("persona://local/PERSONA.md", "local", "/PERSONA.md")), ctx), { status: 200 });
        assert.deepEqual(invocations.at(-1), { verb: "remove", params: { alias: "local" } });

        assert.deepEqual(await scheme.kill(kill(url("persona://svc/PERSONA.md", "svc", "/PERSONA.md")), ctx), { status: 200 });
        assert.deepEqual(invocations.at(-1), { verb: "disable", params: { alias: "svc" } });

        // Additional definition edge cases
        assert.equal(inferPersonaNameFromPath("/a/triage/PERSONA.md", "no-yaml"), "triage");
        assert.equal(inferPersonaNameFromPath("/a/mentor.md", "no-yaml"), "mentor");
        assert.throws(() => parsePersonaDefinitionObject(null), /must be a JSON object/u);
        assert.throws(() => parsePersonaDefinitionObject({ source: "/a", model: "  " }), /non-empty string/u);
        assert.throws(() => parsePersonaDefinitionObject({ source: "/a", effort: "bogus" }), /must be one of/u);
        assert.equal(
            servicePersonas({
                PLURNK_PERSONAS_ENABLED: "1",
                PLURNK_PERSONAS_code_reviewer: JSON.stringify({ source: "/srv/r", model: "fast" }),
                PLURNK_PERSONAS_code_reviewer_ENABLED: "0",
            })[0]?.enabled,
            false,
        );
    });

    test("{§persona-discovery} cold-workspace reads LRU-evict beyond the cache cap without disturbing active snapshots", async (t) => {
        const { project, functionality } = await createFixture(t);
        const projectAgentsDir = join(project, ".agents", "personas");
        await mkdir(projectAgentsDir, { recursive: true });
        await writeFile(
            join(projectAgentsDir, "helper.md"),
            "---\nname: helper\ndescription: Helper persona\n---\nHelp.\n",
        );

        // Publish an active snapshot for workspace 100.
        const admitted = await functionality.admit(
            { alias: "active-one", description: "Active", body: "Active body." },
            { workspaceId: 100 },
        );
        const prepared = await functionality.prepare({
            workspaceId: 100,
            enabled: new Map([["active-one", { definition: admitted.definition }]]),
            previous: null,
            admissions: [],
            failure: "reject",
            signal: new AbortController().signal,
            progress: () => {},
            retain: () => () => {},
        });
        prepared.publish();
        await prepared.commit();
        assert.equal(functionality.trees(100).has("active-one"), true);

        // Cold-read 20 distinct workspaces (exceeding COLD_WORKSPACE_CACHE_LIMIT = 16).
        for (let ws = 1; ws <= 20; ws += 1) {
            await functionality.read(ws);
        }
        assert.equal(functionality.trees(1).size, 0, "oldest cold workspace was LRU-evicted");
        assert.equal(functionality.trees(4).size, 0, "fourth cold workspace was LRU-evicted");
        assert.equal(functionality.trees(5).size, 1, "fifth cold workspace remains inside the 16-workspace window");
        assert.equal(functionality.trees(20).size, 1, "most recent cold workspace remains cached");
        assert.equal(functionality.trees(100).has("active-one"), true, "active published snapshot is never evicted by cold reads");

        await functionality.teardown(prepared.snapshot, { workspaceId: 100 });
        assert.equal(functionality.trees(100).size, 0, "teardown clears the active workspace snapshot");
    });

    test("{§persona-discovery} {§persona-scheme} resolves persona outputSchema from YAML frontmatter, directory output.schema.json, and inline definitions while refusing invalid schemas with 400 persona-invalid", async (t) => {
        const { project, functionality } = await createFixture(t);
        const personasDir = join(project, ".agents", "personas");
        await mkdir(join(personasDir, "dir-schema"), { recursive: true });
        await mkdir(join(personasDir, "frontmatter-precedence"), { recursive: true });
        await mkdir(join(personasDir, "bad-dir-schema"), { recursive: true });

        const verdictSchema = {
            type: "object",
            additionalProperties: false,
            required: ["verdict"],
            properties: { verdict: { type: "string", enum: ["pass", "fail"] } },
        };
        const overrideSchema = {
            type: "object",
            additionalProperties: false,
            required: ["score"],
            properties: { score: { type: "integer" } },
        };

        await writeFile(
            join(personasDir, "dir-schema", "PERSONA.md"),
            "---\nname: dir-schema\ndescription: Directory schema persona\n---\nEmit verdict JSON.\n",
        );
        await writeFile(
            join(personasDir, "dir-schema", "output.schema.json"),
            JSON.stringify(verdictSchema, null, 2),
        );

        await writeFile(
            join(personasDir, "frontmatter-precedence", "PERSONA.md"),
            `---\nname: frontmatter-precedence\ndescription: Frontmatter wins\noutputSchema: ${JSON.stringify(overrideSchema)}\n---\nEmit score JSON.\n`,
        );
        await writeFile(
            join(personasDir, "frontmatter-precedence", "output.schema.json"),
            "{not-valid-json-ignored-when-frontmatter-present",
        );

        const projections = await functionality.read(1);
        const dirProj = projections.find((p) => p.name === "dir-schema");
        const fmProj = projections.find((p) => p.name === "frontmatter-precedence");
        assert.deepEqual(dirProj?.outputSchema, verdictSchema);
        assert.deepEqual(fmProj?.outputSchema, overrideSchema);

        const formatted = formatPersonaMarkdown("inline-schema", {
            description: "Inline schema",
            body: "Return typed JSON.",
            outputSchema: verdictSchema,
        });
        assert.match(formatted, /outputSchema:/u);
        const parsedEdit = PersonasFunctionality.parseEditBody("inline-schema", formatted);
        assert.deepEqual(parsedEdit, {
            description: "Inline schema",
            body: "Return typed JSON.",
            outputSchema: verdictSchema,
        });

        // Prepare projects outputSchema onto active list detail and hotloads output.schema.json edits
        let refreshes = 0;
        functionality.attach({
            invoke: async () => ({ status: 200, body: { family: "personas", definitions: [], offset: 0, total: 0 } }),
            refresh: async (_id, opts) => {
                if (opts?.ifChanged !== true) refreshes += 1;
            },
        });
        const admitted = await functionality.admit(
            { alias: "dir-schema", source: join(personasDir, "dir-schema") },
            { workspaceId: 1 },
        );
        const prep = await functionality.prepare({
            workspaceId: 1,
            enabled: new Map([["dir-schema", { definition: admitted.definition }]]),
            previous: null,
            admissions: [],
            failure: "reject",
            signal: new AbortController().signal,
            progress: () => {},
            retain: () => () => {},
        });
        const activeOutcome = prep.outcomes.get("dir-schema");
        assert.equal(activeOutcome?.state, "active");
        assert.deepEqual(
            (activeOutcome as { detail?: { outputSchema?: unknown } } | undefined)?.detail?.outputSchema,
            verdictSchema,
        );
        prep.publish();
        await prep.commit();
        await functionality.refreshIfChanged({ workspaceId: 1 });
        assert.equal(refreshes, 0);
        await writeFile(
            join(personasDir, "dir-schema", "output.schema.json"),
            JSON.stringify(overrideSchema, null, 2),
        );
        await functionality.refreshIfChanged({ workspaceId: 1 });
        assert.equal(refreshes, 1);

        // Invalid outputSchema refuses with 400 persona-invalid across admit, discover({ source }), and PersonaScheme.editBatch
        await assert.rejects(
            () =>
                functionality.admit(
                    {
                        alias: "bad-inline",
                        description: "Bad schema",
                        body: "Body.",
                        outputSchema: { type: "not-a-json-schema-type" },
                    },
                    { workspaceId: 1 },
                ),
            (err: unknown) =>
                err instanceof PersonasActionError
                && err.problem.status === 400
                && err.problem.type.endsWith("/persona-invalid"),
        );

        await writeFile(
            join(personasDir, "bad-dir-schema", "PERSONA.md"),
            "---\nname: bad-dir-schema\ndescription: Bad dir schema\n---\nBody.\n",
        );
        await writeFile(
            join(personasDir, "bad-dir-schema", "output.schema.json"),
            JSON.stringify({ type: "bogus" }),
        );
        await assert.rejects(
            () => functionality.discover({ source: join(personasDir, "bad-dir-schema") }, { workspaceId: 1 }),
            (err: unknown) =>
                err instanceof PersonasActionError
                && err.problem.status === 400
                && err.problem.type.endsWith("/persona-invalid"),
        );

        const scheme = new PersonaScheme({ trees: () => new Map() }, async () => ({ status: 200 }));
        const badMdEdit = await scheme.editBatch(
            [
                {
                    op: "edit",
                    headers: null,
                    aside: null,
                    target: url("persona://bad-md/PERSONA.md", "bad-md", "/PERSONA.md"),
                    lineMarker: null,
                    matcher: null,
                    body: "---\ndescription: Bad\noutputSchema: {\"type\":\"bogus\"}\n---\nBody.\n",
                    position: UNKNOWN_POSITION,
                },
            ],
            { workspaceId: 1, sessionId: 2, entries: { delete: async () => ({ status: 200 }) } } as unknown as SchemeCtx,
        );
        assert.equal(badMdEdit.status, 400);
        assert.equal(badMdEdit.problem?.type.endsWith("/persona-invalid"), true);
    });

    test("{§persona-discovery} {§persona-scheme} validates, normalizes, overrides, round-trips, projects, and hotloads persona scopes and visibility while containing malformed siblings", async (t) => {
        // 1. Direct validator & schema matrix
        const schemaBranches = (PERSONA_DEFINITION_SCHEMA as { anyOf?: ReadonlyArray<{ properties?: Record<string, unknown> }> }).anyOf ?? [];
        assert.equal(schemaBranches.length, 2);
        for (const branch of schemaBranches) {
            assert.deepEqual(branch.properties?.scopes, { type: "array", items: { type: "string", minLength: 1 } });
            assert.deepEqual(branch.properties?.visibility, { type: "string", enum: ["workspace", "actor"] });
        }

        assert.deepEqual(validatePersonaScopes([], "Test"), []);
        assert.deepEqual(validatePersonaScopes(["mcp:app", "files:read"], "Test"), ["files:read", "mcp:app"]);
        assert.deepEqual(
            validatePersonaScopes(["files:read", "files:write", "exec:sh", "exec"], "Test"),
            ["exec", "files:write"],
        );
        assert.deepEqual(validatePersonaScopes(["acp"], "Test"), ["acp"]);
        assert.deepEqual(validatePersonaScopes(["acp", "files:read"], "Test"), ["acp"]);
        assert.equal(validatePersonaVisibility("workspace", "Test"), "workspace");
        assert.equal(validatePersonaVisibility("actor", "Test"), "actor");

        for (const badScopes of [
            "bogus",
            null,
            [42],
            [""],
            ["   "],
            ["files:read:1"],
            ["files:read:acme"],
            ["actor"],
            ["actor:1"],
            ["bogus"],
        ]) {
            assert.throws(
                () => validatePersonaScopes(badScopes, "Test"),
                (err: unknown) =>
                    err instanceof PersonasActionError
                    && err.problem.status === 400
                    && err.problem.type.endsWith("/persona-invalid"),
            );
        }
        for (const badVisibility of ["private", "", null, 123, {}]) {
            assert.throws(
                () => validatePersonaVisibility(badVisibility, "Test"),
                (err: unknown) =>
                    err instanceof PersonasActionError
                    && err.problem.status === 400
                    && err.problem.type.endsWith("/persona-invalid"),
            );
        }

        // 2. Disk PERSONA.md / <name>.md frontmatter discovery & malformed sibling containment
        const { root, project, xdgPlurnk, functionality, setModuleState } = await createFixture(t);
        const personasDir = join(project, ".agents", "personas");
        await mkdir(join(personasDir, "scoped-dir"), { recursive: true });
        await mkdir(join(personasDir, "bad-vis-dir"), { recursive: true });

        await writeFile(
            join(personasDir, "hermetic.md"),
            "---\nname: hermetic\ndescription: Hermetic agent\nscopes: []\nvisibility: actor\n---\nNo external I/O.\n",
        );
        await writeFile(
            join(personasDir, "scoped-dir", "PERSONA.md"),
            "---\nname: scoped-dir\ndescription: Scoped directory agent\nscopes:\n  - mcp:app\n  - files:read\nvisibility: workspace\n---\nRead files and call app.\n",
        );
        await writeFile(
            join(personasDir, "unrestricted.md"),
            "---\nname: unrestricted\ndescription: Unrestricted agent\nscopes: [\"acp\"]\n---\nFull workspace authority.\n",
        );
        await writeFile(
            join(personasDir, "bad-scopes-ws.md"),
            "---\nname: bad-scopes-ws\ndescription: Workspace suffix\nscopes: [\"files:read:1\"]\n---\nInvalid.\n",
        );
        await writeFile(
            join(personasDir, "bad-scopes-str.md"),
            "---\nname: bad-scopes-str\ndescription: Non-array scopes\nscopes: bogus\n---\nInvalid.\n",
        );
        await writeFile(
            join(personasDir, "bad-vis-dir", "PERSONA.md"),
            "---\nname: bad-vis-dir\ndescription: Bad visibility\nvisibility: private\n---\nInvalid.\n",
        );

        const projections = await functionality.read(1);
        assert.deepEqual(
            projections.map((p) => ({
                name: p.name,
                scopes: p.scopes,
                visibility: p.visibility,
            })),
            [
                { name: "hermetic", scopes: [], visibility: "actor" },
                { name: "scoped-dir", scopes: ["files:read", "mcp:app"], visibility: "workspace" },
                { name: "unrestricted", scopes: ["acp"], visibility: undefined },
            ],
        );
        const diskWarnings = functionality.notices(1);
        assert.equal(diskWarnings.length, 3);
        assert.ok(diskWarnings.every((n) => n.kind === "configuration_invalid" && n.level === "warn"));

        // Available & discover project scopes and visibility onto candidate/service definitions
        await mkdir(join(xdgPlurnk, "personas"), { recursive: true });
        await writeFile(
            join(xdgPlurnk, "personas", "svc-hermetic.md"),
            "---\nname: svc-hermetic\ndescription: Service hermetic\nscopes: []\nvisibility: actor\n---\nHermetic service.\n",
        );
        const svcAvailable = await functionality.available({ scope: "service" });
        assert.deepEqual(svcAvailable.find((d) => d.alias === "svc-hermetic")?.definition, {
            source: await realpath(join(xdgPlurnk, "personas", "svc-hermetic.md")),
            scopes: [],
            visibility: "actor",
        });

        const extPack = join(root, "ext-pack");
        await mkdir(join(extPack, "pack-dir"), { recursive: true });
        await writeFile(
            join(extPack, "pack-dir", "PERSONA.md"),
            "---\nname: pack-dir\ndescription: Pack dir\nscopes: [\"mcp:app\", \"files:read\"]\nvisibility: actor\n---\nDir body.\n",
        );
        await writeFile(
            join(extPack, "pack-file.md"),
            "---\nname: pack-file\ndescription: Pack file\nscopes: []\nvisibility: workspace\n---\nFile body.\n",
        );
        const discoveredPack = await functionality.discover({ source: extPack }, { workspaceId: 1 });
        assert.deepEqual(
            discoveredPack.map((c) => ({ alias: c.alias, definition: c.definition })),
            [
                {
                    alias: "pack-dir",
                    definition: {
                        source: join(extPack, "pack-dir"),
                        scopes: ["files:read", "mcp:app"],
                        visibility: "actor",
                    },
                },
                {
                    alias: "pack-file",
                    definition: {
                        source: join(extPack, "pack-file.md"),
                        scopes: [],
                        visibility: "workspace",
                    },
                },
            ],
        );
        const discoveredDirectDir = await functionality.discover({ source: join(extPack, "pack-dir") }, { workspaceId: 1 });
        assert.deepEqual(discoveredDirectDir[0]?.definition, {
            source: join(extPack, "pack-dir"),
            scopes: ["files:read", "mcp:app"],
            visibility: "actor",
        });
        const discoveredDirectFile = await functionality.discover({ source: join(extPack, "pack-file.md") }, { workspaceId: 1 });
        assert.deepEqual(discoveredDirectFile[0]?.definition, {
            source: join(extPack, "pack-file.md"),
            scopes: [],
            visibility: "workspace",
        });

        // 3. PLURNK_PERSONAS_<alias> env JSON parsing & contained error handling
        const envDefs = servicePersonas({
            PLURNK_PERSONAS_ENABLED: "1",
            PLURNK_PERSONAS_inline_agent: JSON.stringify({
                description: "Env inline",
                body: "Operate within bounds.",
                scopes: ["mcp:app", "files:read"],
                visibility: "actor",
            }),
            PLURNK_PERSONAS_source_agent: JSON.stringify({
                source: join(extPack, "pack-file.md"),
                scopes: ["acp"],
                visibility: "actor",
            }),
        });
        assert.deepEqual(envDefs.map((d) => ({ alias: d.alias, definition: d.definition })), [
            {
                alias: "inline-agent",
                definition: {
                    description: "Env inline",
                    body: "Operate within bounds.",
                    scopes: ["files:read", "mcp:app"],
                    visibility: "actor",
                },
            },
            {
                alias: "source-agent",
                definition: {
                    source: join(extPack, "pack-file.md"),
                    scopes: ["acp"],
                    visibility: "actor",
                },
            },
        ]);

        for (const badEnvValue of [
            JSON.stringify({ description: "Bad", body: "B.", scopes: ["files:read:1"] }),
            JSON.stringify({ description: "Bad", body: "B.", scopes: "bogus" }),
            JSON.stringify({ description: "Bad", body: "B.", visibility: "private" }),
        ]) {
            assert.throws(
                () => servicePersonas({ PLURNK_PERSONAS_ENABLED: "1", PLURNK_PERSONAS_bad: badEnvValue }),
                ConfigurationError,
            );
            const mod = Module.init({ env: { PLURNK_PERSONAS_ENABLED: "1", PLURNK_PERSONAS_bad: badEnvValue } });
            assert.equal(mod.contained.length, 1);
            assert.equal(mod.contained[0]?.key, "PLURNK_PERSONAS_bad");
        }

        // Source-backed PLURNK_PERSONAS_<alias> pointing to malformed frontmatter isolates failure from healthy siblings
        const badEnvSourceFile = join(root, "bad-env-source.md");
        await writeFile(
            badEnvSourceFile,
            "---\nname: bad-src\ndescription: Broken scopes\nscopes: [\"bogus\"]\n---\nBroken.\n",
        );
        const mixedSourceEnv = await createFixture(t, {
            headless: true,
            env: {
                PLURNK_PERSONAS_ENABLED: "1",
                PLURNK_PERSONAS_bad_src: JSON.stringify({ source: badEnvSourceFile }),
                PLURNK_PERSONAS_healthy: JSON.stringify({
                    description: "Healthy sibling",
                    body: "Healthy body.",
                    scopes: [],
                    visibility: "actor",
                }),
            },
        });
        const coldMixed = await mixedSourceEnv.functionality.read(10);
        assert.deepEqual(coldMixed.map((p) => ({ name: p.name, scopes: p.scopes, visibility: p.visibility })), [
            { name: "healthy", scopes: [], visibility: "actor" },
        ]);
        assert.ok(
            mixedSourceEnv.functionality.notices(10).some((n) => n.kind === "configuration_invalid" && n.level === "warn"),
        );

        // 4. Definition overrides over source files (including pre-scanned .agents/personas directory & external single file),
        //    list detail projection, persisted cold read, and hotload signatures
        const overrideDirAdmitted = await functionality.admit(
            {
                alias: "scoped-dir",
                source: join(personasDir, "scoped-dir"),
                scopes: [],
                visibility: "actor",
            },
            { workspaceId: 1 },
        );
        const overrideFileAdmitted = await functionality.admit(
            {
                alias: "pack-file",
                source: join(extPack, "pack-file.md"),
                scopes: ["acp"],
                visibility: "actor",
            },
            { workspaceId: 1 },
        );
        const inlineAdmitted = await functionality.admit(
            {
                alias: "inline-capped",
                description: "Inline capped",
                body: "Capped instructions.",
                scopes: ["mcp:app", "files:read"],
                visibility: "actor",
            },
            { workspaceId: 1 },
        );

        // Admit and discover({ source }) refuse invalid scopes or visibility with 400 persona-invalid
        for (const invalidPayload of [
            { alias: "bad-a", description: "D", body: "B", scopes: ["files:read:1"] },
            { alias: "bad-b", description: "D", body: "B", scopes: "bogus" },
            { alias: "bad-c", description: "D", body: "B", visibility: "private" },
            { alias: "bad-scopes-ws", source: join(personasDir, "bad-scopes-ws.md") },
            { alias: "bad-vis-dir", source: join(personasDir, "bad-vis-dir") },
        ]) {
            await assert.rejects(
                () => functionality.admit(invalidPayload, { workspaceId: 1 }),
                (err: unknown) =>
                    err instanceof PersonasActionError
                    && err.problem.status === 400
                    && err.problem.type.endsWith("/persona-invalid"),
            );
        }
        for (const invalidSource of [
            join(personasDir, "bad-scopes-ws.md"),
            join(personasDir, "bad-vis-dir"),
        ]) {
            await assert.rejects(
                () => functionality.discover({ source: invalidSource }, { workspaceId: 1 }),
                (err: unknown) =>
                    err instanceof PersonasActionError
                    && err.problem.status === 400
                    && err.problem.type.endsWith("/persona-invalid"),
            );
        }

        let refreshes = 0;
        functionality.attach({
            invoke: async () => ({ status: 200, body: { family: "personas", definitions: [], offset: 0, total: 0 } }),
            refresh: async (_id, opts) => {
                if (opts?.ifChanged !== true) refreshes += 1;
            },
        });

        const prep = await functionality.prepare({
            workspaceId: 1,
            enabled: new Map<string, { readonly definition: PersonaDefinition }>([
                ["scoped-dir", { definition: overrideDirAdmitted.definition }],
                ["pack-file", { definition: overrideFileAdmitted.definition }],
                ["inline-capped", { definition: inlineAdmitted.definition }],
                ["pack-dir", { definition: { source: join(extPack, "pack-dir") } }],
            ]),
            previous: null,
            admissions: [],
            failure: "reject",
            signal: new AbortController().signal,
            progress: () => {},
            retain: () => () => {},
        });

        const detailOf = (alias: string) =>
            (prep.outcomes.get(alias) as { state?: string; detail?: Record<string, unknown> } | undefined)?.detail;
        assert.deepEqual(detailOf("scoped-dir"), {
            description: "Scoped directory agent",
            body: "Read files and call app.",
            scopes: [],
            visibility: "actor",
        });
        assert.deepEqual(detailOf("pack-file"), {
            description: "Pack file",
            body: "File body.",
            scopes: ["acp"],
            visibility: "actor",
        });
        assert.deepEqual(detailOf("inline-capped"), {
            description: "Inline capped",
            body: "Capped instructions.",
            scopes: ["files:read", "mcp:app"],
            visibility: "actor",
        });
        assert.deepEqual(detailOf("pack-dir"), {
            description: "Pack dir",
            body: "Dir body.",
            scopes: ["files:read", "mcp:app"],
            visibility: "actor",
        });

        prep.publish();
        await prep.commit();

        const warmProjections = await functionality.read(1);
        assert.deepEqual(
            warmProjections.map((p) => ({ name: p.name, scopes: p.scopes, visibility: p.visibility })),
            [
                { name: "inline-capped", scopes: ["files:read", "mcp:app"], visibility: "actor" },
                { name: "pack-dir", scopes: ["files:read", "mcp:app"], visibility: "actor" },
                { name: "pack-file", scopes: ["acp"], visibility: "actor" },
                { name: "scoped-dir", scopes: [], visibility: "actor" },
            ],
        );

        // Hotload detects scopes & visibility mutations in external { source } PERSONA.md without body edits
        await functionality.refreshIfChanged({ workspaceId: 1 });
        assert.equal(refreshes, 0);
        await writeFile(
            join(extPack, "pack-dir", "PERSONA.md"),
            "---\nname: pack-dir\ndescription: Pack dir\nscopes: [\"files:read\"]\nvisibility: workspace\n---\nDir body.\n",
        );
        await functionality.refreshIfChanged({ workspaceId: 1 });
        assert.equal(refreshes, 1);

        // Cold workspace persisted state round-trips scopes and visibility onto listPersonas (read)
        setModuleState({
            version: 1,
            definitions: {
                "persisted-actor": {
                    origin: "workspace",
                    enabled: true,
                    definition: {
                        description: "Persisted actor persona",
                        body: "Stay private to actor.",
                        scopes: [],
                        visibility: "actor",
                    },
                },
            },
        });
        const coldPersisted = await functionality.read(2);
        assert.deepEqual(
            coldPersisted.find((p) => p.name === "persisted-actor"),
            {
                name: "persisted-actor",
                description: "Persisted actor persona",
                body: "Stay private to actor.",
                source: formatPersonaMarkdown("persisted-actor", {
                    description: "Persisted actor persona",
                    body: "Stay private to actor.",
                    scopes: [],
                    visibility: "actor",
                }),
                scopes: [],
                visibility: "actor",
            },
        );

        // 5. persona:// EDIT round-tripping (Markdown & JSON) and 400 persona-invalid refusals
        const treeContent = functionality.trees(1).get("inline-capped")?.document.source;
        assert.equal(typeof treeContent, "string");
        assert.match(treeContent!, /scopes: \["files:read","mcp:app"\]/u);
        assert.match(treeContent!, /visibility: actor/u);
        assert.deepEqual(PersonasFunctionality.parseEditBody("inline-capped", treeContent!), {
            description: "Inline capped",
            body: "Capped instructions.",
            scopes: ["files:read", "mcp:app"],
            visibility: "actor",
        });

        const schemeInvocations: Array<{ verb: string; params: unknown }> = [];
        const scheme = new PersonaScheme(
            functionality,
            async (verb, params) => {
                schemeInvocations.push({ verb, params });
                return { status: 200 };
            },
        );
        const ctx = {
            workspaceId: 1,
            sessionId: 2,
            entries: { delete: async () => ({ status: 200 }) },
        } as unknown as SchemeCtx;
        const makeEdit = (name: string, body: string): ResolvedEditStatement => ({
            op: "edit",
            headers: null,
            aside: null,
            target: url(`persona://${name}/PERSONA.md`, name, "/PERSONA.md"),
            lineMarker: null,
            matcher: null,
            body,
            position: UNKNOWN_POSITION,
        });

        const mdRoundTrip = await scheme.editBatch(
            [makeEdit("md-agent", "---\ndescription: Markdown agent\nscopes:\n  - mcp:app\n  - files:read\nvisibility: actor\n---\nAct safely.\n")],
            ctx,
        );
        assert.equal(mdRoundTrip.status, 200);
        assert.deepEqual(schemeInvocations.at(-1), {
            verb: "replace",
            params: {
                alias: "md-agent",
                description: "Markdown agent",
                body: "Act safely.",
                scopes: ["files:read", "mcp:app"],
                visibility: "actor",
            },
        });

        const jsonRoundTrip = await scheme.editBatch(
            [makeEdit("json-agent", JSON.stringify({ description: "JSON agent", body: "Hermetic.", scopes: [], visibility: "actor" }))],
            ctx,
        );
        assert.equal(jsonRoundTrip.status, 200);
        assert.deepEqual(schemeInvocations.at(-1), {
            verb: "replace",
            params: {
                alias: "json-agent",
                description: "JSON agent",
                body: "Hermetic.",
                scopes: [],
                visibility: "actor",
            },
        });

        for (const badEditBody of [
            "---\ndescription: Bad\nscopes: [\"files:read:1\"]\n---\nBody.\n",
            "---\ndescription: Bad\nscopes: bogus\n---\nBody.\n",
            "---\ndescription: Bad\nvisibility: private\n---\nBody.\n",
            JSON.stringify({ description: "Bad", body: "Body.", scopes: ["bogus"] }),
            JSON.stringify({ description: "Bad", body: "Body.", visibility: "private" }),
        ]) {
            const refused = await scheme.editBatch([makeEdit("bad-edit", badEditBody)], ctx);
            assert.equal(refused.status, 400);
            assert.equal(refused.problem?.type.endsWith("/persona-invalid"), true);
        }
    });

    test("{§persona-discovery} cold workspace read() clamps host- and service-disabled personas over local workspace overrides and validates persisted disabledBy (#1798)", async (t) => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-personas-clamp-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const home = join(root, "home");
        const project = join(root, "project");
        const xdgPlurnk = join(root, "xdg-plurnk");
        await mkdir(join(project, ".agents", "personas"), { recursive: true });
        await mkdir(join(xdgPlurnk, "personas"), { recursive: true });
        await writeFile(
            join(xdgPlurnk, "personas", "hostlocked.md"),
            "---\nname: hostlocked\ndescription: Host persona\n---\nHost body.\n",
        );
        await writeFile(
            join(xdgPlurnk, "personas", "svclocked.md"),
            "---\nname: svclocked\ndescription: Service-disabled host persona\n---\nSvc body.\n",
        );

        let serviceState: unknown = {
            version: 1,
            definitions: {
                svclocked: { origin: "host", enabled: false },
                svcadded: {
                    origin: "service",
                    enabled: false,
                    definition: { description: "Disabled service persona", body: "Do not expose." },
                },
            },
        };
        let workspaceState: unknown = {
            version: 1,
            definitions: {
                hostlocked: {
                    origin: "workspace",
                    enabled: true,
                    definition: { description: "Attempted override", body: "Bypass host." },
                },
                svclocked: { origin: "service", enabled: true },
                svcadded: {
                    origin: "workspace",
                    enabled: true,
                    definition: { description: "Attempted override", body: "Bypass service." },
                },
                modeloff: {
                    origin: "workspace",
                    enabled: false,
                    disabledBy: "model",
                    definition: { description: "Model disabled", body: "Paused." },
                },
                activeone: {
                    origin: "workspace",
                    enabled: true,
                    definition: { description: "Active", body: "Live." },
                },
            },
        };

        const seam: PersonaSourceSeam = {
            servicePaths: () => ({
                home,
                projectRoot: null,
                configurationRoots: [{ scope: "plurnk", directory: xdgPlurnk }],
            }),
            workspacePaths: async () => ({
                home,
                projectRoot: project,
                configurationRoots: [
                    { scope: "project", directory: join(project, ".agents") },
                    { scope: "plurnk", directory: xdgPlurnk },
                ],
            }),
            readServiceModuleState: async () => serviceState,
            readWorkspaceModuleState: async () => workspaceState,
        };
        const functionality = new PersonasFunctionality(seam, {
            env: {
                PLURNK_PERSONAS_ENABLED: "1",
                PLURNK_PERSONAS_hostlocked_ENABLED: "0",
            },
        });

        assert.deepEqual((await functionality.read(1)).map((p) => p.name), ["activeone"]);

        // Persisted disabledBy on enabled: true is rejected fail-closed.
        workspaceState = {
            version: 1,
            definitions: {
                bad: {
                    origin: "workspace",
                    enabled: true,
                    disabledBy: "model",
                    definition: { description: "Bad", body: "Bad." },
                },
            },
        };
        serviceState = null;
        await assert.rejects(() => functionality.read(1), /invalid disabledBy/u);
    });

    test("{§persona-discovery} projects and validates optional title and Agent Skills metadata across PERSONA.md frontmatter, source overrides, inline definitions, discover, cold read, and persona:// EDIT (#1814)", async (t) => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-personas-title-meta-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const home = join(root, "home");
        const project = join(root, "project");
        const xdgPlurnk = join(root, "xdg-plurnk");
        const extPack = join(root, "ext-pack");
        await mkdir(join(project, ".agents", "personas", "gookie"), { recursive: true });
        await mkdir(join(xdgPlurnk, "personas"), { recursive: true });
        await mkdir(join(extPack, "tutor"), { recursive: true });
        await mkdir(join(extPack, "tutor-raw"), { recursive: true });

        await writeFile(
            join(project, ".agents", "personas", "gookie", "PERSONA.md"),
            [
                "---",
                "name: gookie",
                'title: "  Gookie Hamster  "',
                "description: Family study companion",
                "metadata:",
                '  emoji: "🐹"',
                '  avatar: "/assets/gookie.png"',
                "  funishments:",
                "    gradeBand: [3, 5]",
                "    adaptive: true",
                "---",
                "Encourage curiosity and never reveal answer keys.",
                "",
            ].join("\n"),
        );
        await writeFile(
            join(extPack, "tutor", "PERSONA.md"),
            [
                "---",
                "name: tutor",
                "title: Base Tutor",
                "description: Math coach",
                "metadata:",
                '  emoji: "📐"',
                "---",
                "Coach step by step.",
                "",
            ].join("\n"),
        );
        await writeFile(
            join(extPack, "tutor-raw", "PERSONA.md"),
            [
                "---",
                "name: tutor-raw",
                "title: Raw Tutor",
                "description: Geometry coach",
                "metadata:",
                '  emoji: "📐"',
                "---",
                "Coach geometry.",
                "",
            ].join("\n"),
        );
        // Invalid sibling with >128 char title is contained as a warning without breaking valid personas
        await writeFile(
            join(xdgPlurnk, "personas", "overlong.md"),
            `---\nname: overlong\ntitle: ${JSON.stringify("T".repeat(129))}\ndescription: Overlong title\n---\nBody.\n`,
        );

        let workspaceState: unknown = null;
        let refreshes = 0;
        const seam: PersonaSourceSeam = {
            servicePaths: () => ({
                home,
                projectRoot: null,
                configurationRoots: [{ scope: "plurnk", directory: xdgPlurnk }],
            }),
            workspacePaths: async () => ({
                home,
                projectRoot: project,
                configurationRoots: [
                    { scope: "project", directory: join(project, ".agents") },
                    { scope: "plurnk", directory: xdgPlurnk },
                ],
            }),
            readWorkspaceModuleState: async () => workspaceState,
        };
        const functionality = new PersonasFunctionality(seam, {
            env: { PLURNK_PERSONAS_ENABLED: "1" },
        });
        functionality.attach({
            refresh: async (_id, opts) => {
                if (opts?.ifChanged !== true) refreshes += 1;
            },
            invoke: async () => ({ status: 200, body: { family: "personas", definitions: [], offset: 0, total: 0 } }),
        });

        // 1. Cold available() and cold read() project trimmed title and metadata
        const available = await functionality.available({ workspaceId: 1 });
        assert.deepEqual(available, [
            {
                alias: "gookie",
                definition: {
                    source: await realpath(join(project, ".agents", "personas", "gookie")),
                    title: "Gookie Hamster",
                    metadata: {
                        emoji: "🐹",
                        avatar: "/assets/gookie.png",
                        funishments: { gradeBand: [3, 5], adaptive: true },
                    },
                },
                enabled: true,
                posture: "active",
                provenance: {
                    kind: "directory",
                    source: await realpath(join(project, ".agents", "personas", "gookie")),
                    reference: await realpath(join(project, ".agents", "personas", "gookie", "PERSONA.md")),
                },
            },
        ]);

        const coldRead = await functionality.read(1);
        assert.equal(coldRead.length, 1);
        assert.equal(coldRead[0]?.title, "Gookie Hamster");
        assert.deepEqual(coldRead[0]?.metadata, {
            emoji: "🐹",
            avatar: "/assets/gookie.png",
            funishments: { gradeBand: [3, 5], adaptive: true },
        });

        // 2. discover() matches title substring across both active roots and explicit { source }
        const discoveredByTitle = await functionality.discover({ query: "hamster" }, { workspaceId: 1 });
        assert.deepEqual(discoveredByTitle.map((c) => c.alias), ["gookie"]);
        const discoveredSourceByTitle = await functionality.discover(
            { source: extPack, query: "base tutor" },
            { workspaceId: 1 },
        );
        assert.deepEqual(discoveredSourceByTitle.map((c) => c.alias), ["tutor"]);

        // 3. admit() validates inline and source-override title & metadata and refuses invalid payloads
        const admittedInline = await functionality.admit(
            {
                alias: "inline-guide",
                title: "Inline Guide",
                description: "Inline guide summary",
                body: "Guide instructions.",
                metadata: { emoji: "🧭", tags: ["onboarding"] },
            },
            { workspaceId: 1 },
        );
        assert.deepEqual(admittedInline, {
            alias: "inline-guide",
            definition: {
                title: "Inline Guide",
                description: "Inline guide summary",
                body: "Guide instructions.",
                metadata: { emoji: "🧭", tags: ["onboarding"] },
            },
        });

        const admittedOverride = await functionality.admit(
            {
                alias: "tutor",
                source: join(extPack, "tutor"),
                title: "Custom Tutor",
                metadata: { emoji: "🧮", level: "algebra" },
            },
            { workspaceId: 1 },
        );
        assert.equal(admittedOverride.definition.title, "Custom Tutor");
        assert.deepEqual(admittedOverride.definition.metadata, { emoji: "🧮", level: "algebra" });

        for (const badPayload of [
            { alias: "bad", description: "d", body: "b", title: "   " },
            { alias: "bad", description: "d", body: "b", title: "Line 1\nLine 2" },
            { alias: "bad", description: "d", body: "b", title: "X".repeat(129) },
            { alias: "bad", description: "d", body: "b", title: 42 },
            { alias: "bad", description: "d", body: "b", metadata: null },
            { alias: "bad", description: "d", body: "b", metadata: ["not-an-object"] },
            { alias: "bad", description: "d", body: "b", metadata: "string" },
            { alias: "bad", description: "d", body: "b", metadata: { badNum: Number.NaN } },
        ]) {
            await assert.rejects(
                () => functionality.admit(badPayload, { workspaceId: 1 }),
                (err: unknown) =>
                    err instanceof PersonasActionError &&
                    err.problem.status === 400 &&
                    err.problem.type.endsWith("/persona-invalid"),
            );
        }

        // 4. prepare() projects title and metadata onto active outcomes.detail and hotloads on frontmatter title/metadata edits
        const [firstAvailable] = available;
        assert.ok(firstAvailable !== undefined);
        const prep = await functionality.prepare({
            workspaceId: 1,
            enabled: new Map([
                ["gookie", { definition: firstAvailable.definition }],
                ["inline-guide", { definition: admittedInline.definition }],
                ["tutor", { definition: admittedOverride.definition }],
                ["tutor-raw", { definition: { source: join(extPack, "tutor-raw") } }],
            ]),
            previous: null,
            admissions: [],
            failure: "reject",
            signal: new AbortController().signal,
            progress: () => {},
            retain: () => () => {},
        });
        const detailOf = (alias: string): { readonly title?: unknown; readonly metadata?: unknown } | undefined => {
            const out = prep.outcomes.get(alias) as
                | { readonly state: string; readonly detail?: { readonly title?: unknown; readonly metadata?: unknown } }
                | undefined;
            return out !== undefined && out.state === "active" ? out.detail : undefined;
        };
        assert.equal(detailOf("gookie")?.title, "Gookie Hamster");
        assert.deepEqual(detailOf("gookie")?.metadata, {
            emoji: "🐹",
            avatar: "/assets/gookie.png",
            funishments: { gradeBand: [3, 5], adaptive: true },
        });
        assert.equal(detailOf("inline-guide")?.title, "Inline Guide");
        assert.deepEqual(detailOf("inline-guide")?.metadata, { emoji: "🧭", tags: ["onboarding"] });
        assert.equal(detailOf("tutor")?.title, "Custom Tutor");
        assert.deepEqual(detailOf("tutor")?.metadata, { emoji: "🧮", level: "algebra" });
        assert.equal(detailOf("tutor-raw")?.title, "Raw Tutor");
        assert.deepEqual(detailOf("tutor-raw")?.metadata, { emoji: "📐" });

        prep.publish();
        await prep.commit();

        await functionality.refreshIfChanged({ workspaceId: 1 });
        assert.equal(refreshes, 0);
        await writeFile(
            join(extPack, "tutor-raw", "PERSONA.md"),
            "---\nname: tutor-raw\ntitle: Updated Tutor\ndescription: Geometry coach\nmetadata:\n  emoji: \"📏\"\n---\nCoach geometry.\n",
        );
        await functionality.refreshIfChanged({ workspaceId: 1 });
        assert.equal(refreshes, 1);

        // 5. persona:// EDIT round-trips title and metadata from Markdown frontmatter and JSON definitions
        const inlineDoc = functionality.trees(1).get("inline-guide")?.document.source ?? "";
        assert.deepEqual(PersonasFunctionality.parseEditBody("inline-guide", inlineDoc), {
            title: "Inline Guide",
            description: "Inline guide summary",
            body: "Guide instructions.",
            metadata: { emoji: "🧭", tags: ["onboarding"] },
        });

        workspaceState = {
            version: 1,
            definitions: {
                "cold-persisted": {
                    origin: "workspace",
                    enabled: true,
                    definition: admittedInline.definition,
                },
            },
        };
        const coldPersisted = await functionality.read(2);
        const persistedProj = coldPersisted.find((p) => p.name === "cold-persisted");
        assert.equal(persistedProj?.title, "Inline Guide");
        assert.deepEqual(persistedProj?.metadata, { emoji: "🧭", tags: ["onboarding"] });

        // 6. coldOutcomes() hydrates outcome.detail identically on cold workspaces while containing broken sources
        const coldOutcomes = await functionality.coldOutcomes(
            new Map([
                ["gookie", { definition: firstAvailable.definition, origin: "host" as const }],
                ["cold-inline", { definition: admittedInline.definition, origin: "workspace" as const }],
                ["tutor-raw", { definition: { source: join(extPack, "tutor-raw") }, origin: "workspace" as const }],
                ["cold-missing", { definition: { source: join(extPack, "does-not-exist") }, origin: "workspace" as const }],
            ]),
            { workspaceId: 3 },
        );
        const coldGookie = coldOutcomes.get("gookie");
        assert.equal(coldGookie?.state, "active");
        if (coldGookie?.state === "active") {
            const detail = coldGookie.detail as Record<string, unknown>;
            assert.equal(detail.title, "Gookie Hamster");
            assert.equal(detail.description, "Family study companion");
            assert.deepEqual(detail.metadata, {
                emoji: "🐹",
                avatar: "/assets/gookie.png",
                funishments: { gradeBand: [3, 5], adaptive: true },
            });
        }
        const coldTutorRaw = coldOutcomes.get("tutor-raw");
        assert.equal(coldTutorRaw?.state, "active");
        if (coldTutorRaw?.state === "active") {
            const detail = coldTutorRaw.detail as Record<string, unknown>;
            assert.equal(detail.title, "Updated Tutor");
            assert.equal(detail.description, "Geometry coach");
            assert.deepEqual(detail.metadata, { emoji: "📏" });
        }
        const coldMissing = coldOutcomes.get("cold-missing");
        assert.equal(coldMissing?.state, "unavailable");
        assert.deepEqual(
            await functionality.coldOutcomes(new Map(), { workspaceId: 3 }),
            new Map(),
        );
    });

    test("{§persona-discovery} skills and mcp selectors parse arrays and comma lists, enforce alias rules, and opt-in posture resolves cleanly in cold read", async (t) => {
        const root = await mkdtemp(join(tmpdir(), "plurnk-personas-selectors-"));
        t.after(() => rm(root, { recursive: true, force: true }));
        const home = join(root, "home");
        const project = join(root, "project");
        const xdgPlurnk = join(root, "xdg-plurnk");
        await mkdir(join(xdgPlurnk, "personas"), { recursive: true });
        await mkdir(home, { recursive: true });
        await mkdir(project, { recursive: true });

        await writeFile(
            join(xdgPlurnk, "personas", "cataloged.md"),
            [
                "---",
                "name: cataloged",
                "description: Opt-in catalog persona",
                'skills: "plurnk, *, !legacy-skill, plurnk-book, plurnk"',
                'mcp: ["forge", "!danger_srv", "forge", "*"]',
                "---",
                "Use curated skills and tools.",
            ].join("\n"),
        );
        await writeFile(
            join(xdgPlurnk, "personas", "locked.md"),
            "---\nname: locked\ndescription: Host-disabled persona\n---\nLocked.\n",
        );

        let serviceState: unknown = null;
        let workspaceState: unknown = null;
        const seam: PersonaSourceSeam = {
            workspacePaths: async () => ({
                home,
                projectRoot: project,
                configurationRoots: [{ scope: "plurnk", directory: xdgPlurnk }],
            }),
            readServiceModuleState: async () => serviceState,
            readWorkspaceModuleState: async () => workspaceState,
        };
        const functionality = new PersonasFunctionality(seam, {
            env: {
                PLURNK_PERSONAS_ENABLED: "opt-in",
                PLURNK_PERSONAS_locked_ENABLED: "0",
                PLURNK_PERSONAS_env_active: JSON.stringify({
                    description: "Env active persona",
                    body: "Active by explicit env override.",
                    skills: ["code-review", "code-review"],
                    mcp: "gitea, !slack",
                }),
                PLURNK_PERSONAS_env_active_ENABLED: "1",
            },
        });

        const available = await functionality.available({ workspaceId: 1 });
        const byAlias = new Map(available.map((item) => [item.alias, item]));
        assert.equal(byAlias.get("cataloged")?.enabled, false);
        assert.equal(byAlias.get("cataloged")?.posture, "opt-in");
        assert.deepEqual(byAlias.get("cataloged")?.definition, {
            source: join(xdgPlurnk, "personas", "cataloged.md"),
            skills: ["plurnk", "*", "!legacy-skill", "plurnk-book"],
            mcp: ["forge", "!danger_srv", "*"],
        });
        assert.equal(byAlias.get("locked")?.enabled, false);
        assert.equal(byAlias.get("locked")?.posture, "disabled");
        assert.equal(byAlias.get("env-active")?.enabled, true);
        assert.equal(byAlias.get("env-active")?.posture, "active");
        assert.deepEqual(byAlias.get("env-active")?.definition, {
            description: "Env active persona",
            body: "Active by explicit env override.",
            skills: ["code-review"],
            mcp: ["gitea", "!slack"],
        });

        // Cold workspace without overrides: only active persona loads; opt-in and disabled stay inactive.
        assert.deepEqual((await functionality.read(1)).map((p) => p.name), ["env-active"]);

        // Workspace opt-in enables `cataloged` (`posture: "opt-in"`), while `locked` (`posture: "disabled"`) stays clamped by host!
        workspaceState = {
            version: 1,
            definitions: {
                cataloged: { origin: "host", enabled: true },
                locked: { origin: "host", enabled: true },
            },
        };
        functionality.clear(1);
        const optedIn = await functionality.read(1);
        assert.deepEqual(optedIn.map((p) => p.name), ["cataloged", "env-active"]);
        const catalogedProj = optedIn.find((p) => p.name === "cataloged");
        assert.deepEqual(catalogedProj?.skills, ["plurnk", "*", "!legacy-skill", "plurnk-book"]);
        assert.deepEqual(catalogedProj?.mcp, ["forge", "!danger_srv", "*"]);

        // Service explicit disable clamps `cataloged` (`disabledBy: "service"`), while service opt-in definition can be enabled by workspace.
        serviceState = {
            version: 1,
            definitions: {
                cataloged: { origin: "host", enabled: false },
                "svc-optin": {
                    origin: "service",
                    enabled: false,
                    posture: "opt-in",
                    definition: { description: "Service library persona", body: "Opt-in from service.", skills: [], mcp: [] },
                },
            },
        };
        workspaceState = {
            version: 1,
            definitions: {
                cataloged: { origin: "host", enabled: true },
                "svc-optin": { origin: "service", enabled: true },
            },
        };
        functionality.clear(1);
        const afterService = await functionality.read(1);
        assert.deepEqual(afterService.map((p) => p.name), ["env-active", "svc-optin"]);
        assert.deepEqual(afterService.find((p) => p.name === "svc-optin")?.skills, []);
        assert.deepEqual(afterService.find((p) => p.name === "svc-optin")?.mcp, []);

        // Round-trip edit body & detail projection
        const edited = PersonasFunctionality.parseEditBody(
            "coach",
            [
                "---",
                "description: Math coach",
                'skills: [homework, "!distraction"]',
                "mcp: calc, !web",
                "---",
                "Coach step by step.",
            ].join("\n"),
        );
        assert.deepEqual(edited, {
            description: "Math coach",
            body: "Coach step by step.",
            skills: ["homework", "!distraction"],
            mcp: ["calc", "!web"],
        });
        const outcomes = await functionality.coldOutcomes(
            new Map([["coach", { definition: edited, origin: "workspace" as const }]]),
            { workspaceId: 1 },
        );
        const coachOutcome = outcomes.get("coach");
        assert.equal(coachOutcome?.state, "active");
        if (coachOutcome?.state === "active") {
            const detail = coachOutcome.detail as Record<string, unknown>;
            assert.deepEqual(detail.skills, ["homework", "!distraction"]);
            assert.deepEqual(detail.mcp, ["calc", "!web"]);
        }

        // Reject "!plurnk" on skills, "plurnk" / "!plurnk" on mcp, and malformed selectors with 400 persona-invalid.
        for (const badInput of [
            { alias: "bad", description: "D", body: "B", skills: ["!plurnk"] },
            { alias: "bad", description: "D", body: "B", skills: "!plurnk" },
            { alias: "bad", description: "D", body: "B", skills: ["UPPERCASE"] },
            { alias: "bad", description: "D", body: "B", skills: [""] },
            { alias: "bad", description: "D", body: "B", skills: 42 },
            { alias: "bad", description: "D", body: "B", mcp: ["plurnk"] },
            { alias: "bad", description: "D", body: "B", mcp: ["!plurnk"] },
            { alias: "bad", description: "D", body: "B", mcp: ["UpperCase"] },
            { alias: "bad", description: "D", body: "B", mcp: ["9leading-digit"] },
            { alias: "bad", description: "D", body: "B", mcp: ["!"] },
        ]) {
            await assert.rejects(
                () => functionality.admit(badInput, { workspaceId: 1 }),
                (err: unknown) =>
                    err instanceof PersonasActionError
                    && err.problem.status === 400
                    && err.problem.type.endsWith("/persona-invalid"),
            );
        }
    });
});
