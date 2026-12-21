import assert from "node:assert/strict";
import test from "node:test";
import { Validator } from "@plurnk/plurnk-contracts";
import {
    DEFINITION_SCHEMA,
    DefinitionError,
    extractHookToolCalls,
    extractTriggerEvents,
    isDeclarativeDefinition,
    isPromptDefinition,
    isScriptDefinition,
    isUntimedRule,
    readDefinition,
    targetSessionName,
} from "./definition.ts";

const definition = (target: string) => ({ rule: "FREQ=HOURLY;COUNT=1", target, prompt: "Check in." });

test("{§schedule-family} {§schedule-rule} scheduled targets retain shared session identifiers and support manual/once rules and structured run arrays", () => {
    for (const name of ["a", "A", "0", "approach_a", "Approach_A", "trail-", "trail_", "01abcdef", "0f25c39a-a85d-46c8-b073-7f61a477e807", "A".repeat(63)]) {
        const target = `session://${name}`;
        assert.deepEqual(readDefinition(definition(target)), definition(target));
        assert.equal(targetSessionName(target), name);
    }
    const defaultedManualPrompt = readDefinition({
        target: "session://worker",
        prompt: "Audit module.",
        persona: "reviewer",
    });
    assert.equal(isPromptDefinition(defaultedManualPrompt), true);
    assert.equal(isScriptDefinition(defaultedManualPrompt), false);
    assert.equal(isDeclarativeDefinition(defaultedManualPrompt), false);
    assert.equal(defaultedManualPrompt.rule, "manual");
    assert.equal(isUntimedRule(defaultedManualPrompt.rule), true);

    const oncePrompt = readDefinition({
        rule: "once",
        target: "session://worker",
        prompt: "Run once.",
    });
    assert.equal(oncePrompt.rule, "once");
    assert.equal(isUntimedRule(oncePrompt.rule), true);

    const scripted = readDefinition({
        run: [
            { server: "plurnk", tool: "sh", arguments: { command: "echo ok" }, aside: "echo" },
        ],
        catchup: false,
    });
    assert.equal(isScriptDefinition(scripted), true);
    if (!isScriptDefinition(scripted)) throw new Error("expected script definition");
    assert.equal(scripted.rule, "manual");
    assert.equal(scripted.run.length, 1);
    assert.equal(scripted.run[0].server, "plurnk");
    assert.equal(scripted.run[0].tool, "sh");
});

test("{§schedule-family} {§schedule-rule} scheduled definitions reject invalid identities, null rule, string or empty run, mixed prompt+run, and non-actor paths", () => {
    for (const target of [
        "session://", "session://_plurnk", "session://-a", `session://${"a".repeat(64)}`,
        "session://dot.name", "session://a b", "session://a\n", "session://a%62", "session://é",
        "session://alice/file.md", "session://alice?message=12345678", "session://alice#results",
        "session://user@alice", "session://alice:123", "https://alice",
    ]) {
        assert.throws(() => readDefinition(definition(target)), DefinitionError, target);
        assert.throws(() => targetSessionName(target), { name: "TypeError", message: `'${target}' is not a session:// target.` });
    }
    assert.throws(
        () => readDefinition({ rule: null, target: "session://bot", prompt: "hi" }),
        DefinitionError,
        "null rule is rejected",
    );
    assert.throws(
        () => readDefinition({ rule: "manual", run: "not-an-array" }),
        DefinitionError,
        "non-array run is rejected",
    );
    assert.throws(
        () => readDefinition({ rule: "manual", run: [] }),
        DefinitionError,
        "empty run array is rejected",
    );
    assert.throws(
        () => readDefinition({
            rule: "once",
            target: "session://bot",
            prompt: "hi",
            run: [{ server: "plurnk", tool: "note", arguments: { text: "hi" } }],
        }),
        DefinitionError,
        "mixed prompt and run is rejected",
    );
    assert.throws(
        () => readDefinition({ rule: "once", prompt: "missing target" }),
        DefinitionError,
        "prompt without target is rejected",
    );
    assert.throws(
        () => readDefinition({ rule: "once", target: "session://bot" }),
        DefinitionError,
        "target without prompt or run is rejected",
    );
    assert.throws(
        () => readDefinition({ rule: "once", title: "Task", outputSchema: { type: "object" } }),
        DefinitionError,
        "outputSchema without prompt is rejected",
    );
});

test("{§schedule-family} {§schedule-principals} {§schedule-triggers} generalized RFC 8984 Task obligations, vendor/URI extension properties, principal URIs, and on triggers/hooks", () => {
    const declarative = readDefinition({
        rule: "DTSTART;VALUE=DATE:20261221\nRRULE:FREQ=DAILY",
        title: "Math Chapter 4",
        description: "Upload worksheet to workspace:///submissions/ch4.jpg",
        owner: "session://coach",
        persona: "tutor",
        assignee: "acp://kid-1",
        sticky: true,
        "funishments:points": 15,
        "https://example.com/ext": { category: "homework", bonus: true },
        "urn:example:task:tier": "gold",
    });
    assert.equal(isDeclarativeDefinition(declarative), true);
    assert.equal(isPromptDefinition(declarative), false);
    assert.equal(isScriptDefinition(declarative), false);
    assert.equal(declarative.title, "Math Chapter 4");
    assert.equal(declarative.owner, "session://coach");
    assert.equal(declarative.assignee, "acp://kid-1");
    assert.equal(declarative.sticky, true);
    assert.equal(declarative["funishments:points"], 15);
    assert.deepEqual(declarative["https://example.com/ext"], { category: "homework", bonus: true });
    assert.equal(declarative["urn:example:task:tier"], "gold");

    assert.equal(
        Validator.validateJsonSchemaInstance(DEFINITION_SCHEMA, {
            title: "Read 20 minutes",
            owner: "acp://parent@example.com",
            assignee: "acp://roblox%2F1003",
            "funishments:points": 10,
        }).valid,
        true,
    );
    const slashEncoded = readDefinition({
        title: "Build obstacle course",
        owner: "acp://roblox%2F1003",
        assignee: "acp://discord%2F9988",
    });
    assert.equal(slashEncoded.owner, "acp://roblox%2F1003");
    assert.equal(slashEncoded.assignee, "acp://discord%2F9988");

    // Bare unnamespaced unknown keys are strictly rejected across all 3 definition branches!
    for (const invalidVendor of [
        { title: "Chore", points: 15 },
        { title: "Chore", foo: "bar" },
        { target: "session://bot", prompt: "Hi", points: 15 },
        { run: [{ server: "plurnk", tool: "note", arguments: { text: "ok" } }], foo: "bar" },
    ]) {
        assert.equal(Validator.validateJsonSchemaInstance(DEFINITION_SCHEMA, invalidVendor).valid, false);
        assert.throws(() => readDefinition(invalidVendor), DefinitionError);
    }

    // Declarative persona requires session://<name> owner (rejected when owner is omitted or acp://<id>).
    assert.throws(
        () => readDefinition({ title: "Chore", persona: "tutor" }),
        DefinitionError,
    );
    assert.throws(
        () => readDefinition({ title: "Chore", owner: "acp://mom", persona: "tutor" }),
        DefinitionError,
    );

    // Invalid principal URIs rejected (including unencoded slash, encoded _plurnk, and malformed percent-encoding).
    for (const badPrincipal of [
        "bob",
        "acp://",
        "acp://_plurnk",
        "acp://%5Fplurnk",
        "acp://a/b",
        "acp://roblox/1003",
        "acp://bad%2G",
        "acp://bad%2",
        "session://_plurnk",
        "https://alice",
    ]) {
        assert.throws(() => readDefinition({ title: "Chore", owner: badPrincipal }), DefinitionError, badPrincipal);
        assert.throws(() => readDefinition({ title: "Chore", assignee: badPrincipal }), DefinitionError, badPrincipal);
    }

    // `on` trigger forms: single URI, URI array, and structured hook map.
    const singleOn = readDefinition({
        on: "github:///events/push?branch=main",
        target: "session://ci",
        prompt: "Check push.",
    });
    assert.deepEqual(extractTriggerEvents(singleOn.on), ["github:///events/push?branch=main"]);

    const multiOn = readDefinition({
        on: ["workspace:///inbox/**", "src/**/*.ts"],
        run: [{ server: "plurnk", tool: "note", arguments: { text: "changed" } }],
    });
    assert.deepEqual(extractTriggerEvents(multiOn.on), ["workspace:///inbox/**", "src/**/*.ts"]);

    const mapOn = readDefinition({
        title: "Deploy checklist",
        on: {
            events: ["schedule:///rules/build-*#done"],
            review: { target: "session://lead", prompt: "Review checklist.", persona: "lead" },
            done: { run: [{ server: "plurnk", tool: "note", arguments: { text: "done" } }] },
            fail: { target: "session://lead", prompt: "Investigate failure." },
            due: { run: [{ server: "plurnk", tool: "note", arguments: { text: "due" } }] },
        },
    });
    assert.deepEqual(extractTriggerEvents(mapOn.on), ["schedule:///rules/build-*#done"]);
    assert.equal(extractHookToolCalls(mapOn.on).length, 2);

    for (const badOn of ["", [], { unknownHook: { target: "session://a", prompt: "x" } }, { review: { prompt: "no-target" } }]) {
        assert.throws(() => readDefinition({ title: "Bad trigger", on: badOn }), DefinitionError);
    }
});
