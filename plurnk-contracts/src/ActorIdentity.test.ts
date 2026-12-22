import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
    SCIM_CORE_USER_SCHEMA,
    actorsMatch,
    extractActor,
    extractExteriorActorId,
    formatExteriorActorInput,
    isDefaultExteriorActor,
    isValidActorPhotoUrl,
    normalizeExteriorActorProfiles,
    normalizeScimUserInput,
    parseExteriorActor,
    primaryScimPhotoUrl,
    projectPublicScimUser,
    sanitizeActorDisplayName,
    sanitizeActorHandle,
    scimUserToActorProfile,
} from "./ActorIdentity.ts";

describe("{§contract-representations} ActorIdentity", () => {
    it("{§contract-representations}: parseExteriorActor normalizes bare IDs, exterior URIs, and { id, handle, name } objects while refusing internal or malformed actors", () => {
        assert.deepEqual(parseExteriorActor("hazool17"), {
            id: "hazool17",
            handle: "hazool17",
            scheme: "acp",
            uri: "acp://hazool17",
        });
        assert.deepEqual(parseExteriorActor("scoutproxy", "mcp"), {
            id: "scoutproxy",
            handle: "scoutproxy",
            scheme: "mcp",
            uri: "mcp://scoutproxy",
        });
        assert.deepEqual(parseExteriorActor("acp://AngryJessieLou625"), {
            id: "AngryJessieLou625",
            handle: "AngryJessieLou625",
            scheme: "acp",
            uri: "acp://AngryJessieLou625",
        });
        assert.deepEqual(parseExteriorActor("mcp://bridge-1/", "acp"), {
            id: "bridge-1",
            handle: "bridge-1",
            scheme: "mcp",
            uri: "mcp://bridge-1",
        });
        assert.deepEqual(parseExteriorActor("auth0|507f1f77"), {
            id: "auth0|507f1f77",
            handle: "auth0|507f1f77",
            scheme: "acp",
            uri: "acp://auth0%7C507f1f77",
        });
        assert.deepEqual(parseExteriorActor("agent/7f3d9as3"), {
            id: "agent/7f3d9as3",
            handle: "agent_7f3d9as3",
            scheme: "acp",
            uri: "acp://agent%2F7f3d9as3",
        });
        assert.deepEqual(parseExteriorActor("mcp://agent%2F7f3d9as3"), {
            id: "agent/7f3d9as3",
            handle: "agent_7f3d9as3",
            scheme: "mcp",
            uri: "mcp://agent%2F7f3d9as3",
        });
        assert.deepEqual(
            parseExteriorActor({ id: "agent/7f3d9as3", handle: "claude_worker", name: "Claude Worker" }),
            {
                id: "agent/7f3d9as3",
                handle: "claude_worker",
                name: "Claude Worker",
                scheme: "acp",
                uri: "acp://agent%2F7f3d9as3",
            },
        );
        assert.deepEqual(
            parseExteriorActor({ id: "auth0|507f1f77", handle: "alice", name: "Alice Smith" }),
            {
                id: "auth0|507f1f77",
                handle: "alice",
                name: "Alice Smith",
                scheme: "acp",
                uri: "acp://auth0%7C507f1f77",
            },
        );
        assert.deepEqual(
            parseExteriorActor({ id: "mcp://U12345", name: "Alice Smith" }),
            {
                id: "U12345",
                handle: "alice_smith",
                name: "Alice Smith",
                scheme: "mcp",
                uri: "mcp://U12345",
            },
        );
        assert.equal(sanitizeActorHandle("@Alice Smith", { lowercase: true }), "alice_smith");
        assert.equal(sanitizeActorHandle("operator"), undefined);
        assert.equal(sanitizeActorDisplayName("  Alice\nSmith  "), "Alice Smith");
        assert.equal(formatExteriorActorInput("alice"), "alice");
        assert.equal(formatExteriorActorInput({ id: "123" }), '{"id":"123"}');

        for (const bad of [
            "",
            "   ",
            "_plurnk",
            "acp://_plurnk",
            "mcp://_plurnk",
            ".",
            "..",
            "has space",
            "/leading",
            "trailing/",
            "empty//segment",
            "dot/./segment",
            "dot/../segment",
            "agent/_plurnk",
            "bad?query",
            "bad#frag",
            "session://worker",
            "message://gookie/00",
            "https://example.com",
            "schedule://daily",
            "acp://scoutproxy/sessions/1/messages/m1",
            "acp://user:pass@host",
            "acp://host:1066",
            "acp://%ZZ",
            null,
            [],
            {},
            { id: "" },
            { id: "123", handle: "operator" },
            { id: "123", handle: "bad handle" },
            { id: "123", handle: "bad/handle" },
            { id: "123", unknown: "x" },
        ]) {
            assert.equal(parseExteriorActor(bad), null, `expected '${JSON.stringify(bad)}' to be rejected`);
        }
    });

    it("{§contract-representations}: actorsMatch compares normalized exterior principals across bare, URI, and object spellings", () => {
        assert.equal(actorsMatch("scoutproxy", "scoutproxy"), true);
        assert.equal(actorsMatch("acp://scoutproxy", "scoutproxy"), true);
        assert.equal(actorsMatch("mcp://scoutproxy", "acp://scoutproxy"), true);
        assert.equal(actorsMatch("auth0|123", "auth0|123"), true);
        assert.equal(actorsMatch("acp://auth0%7C123", "auth0|123"), true);
        assert.equal(actorsMatch("agent/7f3d9as3", "agent/7f3d9as3"), true);
        assert.equal(actorsMatch("acp://agent%2F7f3d9as3", "agent/7f3d9as3"), true);
        assert.equal(actorsMatch({ id: "agent/7f3d9as3", handle: "worker" }, "agent/7f3d9as3"), true);
        assert.equal(actorsMatch({ id: "auth0|123", handle: "alice", name: "Alice" }, "auth0|123"), true);
        assert.equal(actorsMatch({ id: "auth0|456", handle: "alice" }, "auth0|123"), false);
        assert.equal(actorsMatch("hazool17", "scoutproxy"), false);
        assert.equal(actorsMatch("", "scoutproxy"), false);
    });

    it("{§contract-representations} {§client-session-status}: extractActor prefers actorProfile.handle and extracts non-default exterior, session, and schedule actors uniformly", () => {
        assert.equal(
            extractActor("acp://auth0%7C123/sessions/1%23main/messages/m1", { id: "auth0|123", handle: "alice" }),
            "alice",
        );
        assert.equal(extractActor("acp://hazool17/sessions/1%23gookie/messages/m1"), "hazool17");
        assert.equal(extractActor("acp://hazool17"), "hazool17");
        assert.equal(extractActor("acp://auth0%7C123/sessions/1%23main/messages/m1"), "auth0|123");
        assert.equal(extractActor("mcp://bridge-1"), "bridge-1");
        assert.equal(extractActor("session://worker"), "worker");
        assert.equal(extractActor("message://gookie/scoutproxy_00"), "scoutproxy");
        assert.equal(extractActor("message://gookie/auth0%7C123_01"), "auth0|123");
        assert.equal(extractActor("schedule:///nightly"), "nightly");
        assert.equal(extractActor("schedule:///rules/nightly"), "nightly");
        assert.equal(extractActor("schedule:///auth0%7Cbot"), "auth0|bot");

        for (const omitted of [
            null,
            undefined,
            "",
            "acp://operator/sessions/1%23main/messages/m1",
            "acp://operator",
            "acp://anonymous",
            "acp://client",
            "acp://owner",
            "mcp:///owner",
            "mcp://client",
            "mcp://owner",
            "session://_plurnk",
            "message://gookie/00",
            "message://gookie/operator_00",
            "schedule:///rules",
            "schedule:///rules/",
            "schedule:///_plurnk",
        ]) {
            assert.equal(extractActor(omitted), undefined, `expected '${String(omitted)}' to yield undefined`);
        }
        assert.equal(isDefaultExteriorActor("operator"), true);
        assert.equal(isDefaultExteriorActor("client"), true);
        assert.equal(isDefaultExteriorActor("hazool17"), false);

        assert.equal(extractExteriorActorId("acp://auth0%7C123/sessions/1%23main/messages/m1"), "auth0|123");
        assert.equal(extractExteriorActorId("mcp://tg%3A12345"), "tg:12345");
        assert.equal(extractExteriorActorId("session://worker"), undefined);
        assert.equal(extractExteriorActorId("message://room/alice_00"), undefined);
        assert.equal(extractExteriorActorId("acp://operator/sessions/1%23main/messages/m1"), undefined);

        assert.deepEqual(
            normalizeExteriorActorProfiles([
                { id: "user-123", handle: "alice", name: "Alice" },
                { id: "user-123", handle: "alice_dup" },
                { id: "operator", handle: "operator" },
                { id: "user-456", handle: "bob", name: "  " },
                null,
            ]),
            [
                { id: "user-123", handle: "alice", name: "Alice" },
                { id: "user-456", handle: "bob" },
            ],
        );
    });

    it("{§contract-representations}: isValidActorPhotoUrl admits https, loopback http, and single-slash root-relative URLs while rejecting unsafe schemes and characters", () => {
        for (const valid of [
            "https://avatars.example.com/u/123?v=4",
            "http://127.0.0.1:1066/avatars/alice.png",
            "http://localhost:5173/avatar.svg",
            "http://[::1]:1066/avatar.webp",
            "/avatars/alice.png",
            "/a",
        ]) {
            assert.equal(isValidActorPhotoUrl(valid), true, valid);
        }

        for (const invalid of [
            "",
            "/",
            "//evil.example.com/avatar.png",
            "/\\evil.example.com/avatar.png",
            "http://example.com/avatar.png",
            "https://user:pass@example.com/avatar.png",
            "javascript:alert(1)",
            "data:image/png;base64,AAAA",
            "vbscript:msgbox(1)",
            "file:///etc/passwd",
            "https://example.com/has space.png",
            "https://example.com/ctrl\n.png",
            "https://example.com/slash\\a.png",
            `https://example.com/${"a".repeat(2040)}`,
            null,
            undefined,
            42,
        ]) {
            assert.equal(isValidActorPhotoUrl(invalid), false, JSON.stringify(invalid));
        }
    });

    it("{§contract-representations}: normalizeScimUserInput normalizes SCIM 2.0 Core User records, ergonomic shorthands, URI extensions, and upsertClaims preservation (#694)", () => {
        const enterpriseUri = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
        const customUri = "https://plurnk.xyz/scim/actor";
        const now1 = "2026-12-21T01:00:00.000Z";
        const now2 = "2026-12-21T02:00:00.000Z";

        const replaced = normalizeScimUserInput(
            {
                id: "auth0|507f1f77",
                handle: "alice",
                name: "Alice Smith",
                picture: "https://avatars.example.com/alice.png",
                zoneinfo: "America/New_York",
                locale: "en-US",
                title: "Principal Engineer",
                roles: [{ value: "steward", primary: true }],
                entitlements: [{ value: "deploy" }],
                emails: [{ value: "alice@example.com", type: "work", primary: true }],
                [enterpriseUri]: { department: "Platform" },
                [customUri]: { badge: "founder" },
            },
            { now: now1 },
        );
        if (!replaced.ok) assert.fail(replaced.detail);

        assert.deepEqual(replaced.user.schemas, [SCIM_CORE_USER_SCHEMA, customUri, enterpriseUri]);
        assert.equal(replaced.user.id, "auth0|507f1f77");
        assert.equal(replaced.user.userName, "alice");
        assert.equal(replaced.user.displayName, "Alice Smith");
        assert.equal(replaced.user.timezone, "America/New_York");
        assert.equal(replaced.user.active, true);
        assert.equal(primaryScimPhotoUrl(replaced.user), "https://avatars.example.com/alice.png");
        assert.deepEqual(scimUserToActorProfile(replaced.user), {
            id: "auth0|507f1f77",
            handle: "alice",
            name: "Alice Smith",
        });
        assert.deepEqual(replaced.user.meta, {
            resourceType: "User",
            created: now1,
            lastModified: now1,
        });

        // Operator deactivates Alice in replace mode
        const deactivated = normalizeScimUserInput(
            {
                ...replaced.user,
                active: false,
            },
            { existing: replaced.user, now: now1, mode: "replace" },
        );
        if (!deactivated.ok) assert.fail(deactivated.detail);
        assert.equal(deactivated.user.active, false);

        // Subsequent OIDC upsertClaims NEVER re-activates deactivated user and preserves extensions, roles, entitlements, and curated fields
        const upserted = normalizeScimUserInput(
            {
                id: "auth0|507f1f77",
                handle: "@alice_new",
                active: true,
                avatarUrl: "/avatars/alice-v2.png",
                roles: [{ value: "untrusted-claim-role" }],
                [customUri]: { badge: "attempt-overwrite", extra: "kept" },
            },
            { existing: deactivated.user, now: now2, mode: "upsertClaims" },
        );
        if (!upserted.ok) assert.fail(upserted.detail);
        assert.equal(upserted.user.active, false);
        assert.equal(upserted.user.userName, "alice_new");
        assert.equal(upserted.user.displayName, "Alice Smith");
        assert.equal(upserted.user.title, "Principal Engineer");
        assert.equal(upserted.user.timezone, "America/New_York");
        assert.equal(primaryScimPhotoUrl(upserted.user), "/avatars/alice-v2.png");
        assert.deepEqual(upserted.user.roles, [{ value: "steward", primary: true }]);
        assert.deepEqual(upserted.user.entitlements, [{ value: "deploy" }]);
        assert.deepEqual(upserted.user[enterpriseUri], { department: "Platform" });
        assert.deepEqual(upserted.user[customUri], { badge: "founder", extra: "kept" });
        assert.equal(upserted.user.meta?.created, now1);
        assert.equal(upserted.user.meta?.lastModified, now2);

        // Full RFC 7643 structured attributes (ScimName, addresses, groups, phoneNumbers, ims, x509Certificates, meta)
        const fullScim = normalizeScimUserInput(
            {
                schemas: [SCIM_CORE_USER_SCHEMA],
                id: "agent/7f3d9as3",
                externalId: "ext-99",
                name: { formatted: "Dr. Bob Vance", givenName: "Bob", familyName: "Vance", honorificPrefix: "Dr." },
                displayName: "Bob Vance",
                nickName: "bobby",
                profileUrl: "https://example.com/profiles/bob",
                userType: "Contractor",
                preferredLanguage: "en-US",
                timezone: "UTC",
                phoneNumbers: [{ value: "+1-555-0100", type: "work", primary: true }],
                ims: [{ value: "@bob:matrix.org", type: "matrix" }],
                addresses: [{ locality: "Scranton", region: "PA", country: "US", type: "work", primary: true }],
                groups: [{ value: "eng", display: "Engineering", $ref: "https://example.com/Groups/eng", type: "direct" }],
                x509Certificates: [{ value: "MIIB...", type: "pem" }],
                meta: { resourceType: "User", created: now1, location: "https://example.com/Users/bob", version: 'W/"1"' },
            },
            { now: now2 },
        );
        if (!fullScim.ok) assert.fail(fullScim.detail);
        assert.equal(fullScim.user.userName, "agent_7f3d9as3");
        assert.equal(fullScim.user.name?.familyName, "Vance");
        assert.equal(fullScim.user.groups?.[0]?.value, "eng");
        assert.equal(fullScim.user.addresses?.[0]?.locality, "Scranton");
        assert.equal(fullScim.user.meta?.version, 'W/"1"');

        // Rejections: unnamespaced keys, core URI as extension, non-object extension, invalid timezone, bad photo URL, default actors
        for (const bad of [
            null,
            "alice",
            { id: "operator", userName: "alice" },
            { id: "_plurnk", userName: "alice" },
            { id: "u1", userName: "operator" },
            { id: "u1", foo: "bar" },
            { id: "u1", password: "secret" },
            { id: "u1", [SCIM_CORE_USER_SCHEMA]: { bad: true } },
            { id: "u1", "urn:ietf:params:scim:schemas:core:2.0:Group": { bad: true } },
            { id: "u1", [customUri]: "not-an-object" },
            { id: "u1", [customUri]: ["not-an-object"] },
            { id: "u1", timezone: "Mars/Olympus_Mons" },
            { id: "u1", picture: "javascript:alert(1)" },
            { id: "u1", profileUrl: "http://evil.example.com/u1" },
            { id: "u1", displayName: "Bad\u0000Control" },
            {
                id: "u1",
                photos: [
                    { value: "https://example.com/1.png", primary: true },
                    { value: "https://example.com/2.png", primary: true },
                ],
            },
            { id: "u1", meta: { resourceType: "Group" } },
        ]) {
            const res = normalizeScimUserInput(bad);
            assert.equal(res.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
        }

        // projectPublicScimUser strips custom URI extensions and private PII/credential fields while preserving public directory fields (#698)
        const publicAlice = projectPublicScimUser(replaced.user);
        assert.deepEqual(publicAlice.schemas, [SCIM_CORE_USER_SCHEMA]);
        assert.equal(publicAlice.id, "auth0|507f1f77");
        assert.equal(publicAlice.userName, "alice");
        assert.equal(publicAlice.displayName, "Alice Smith");
        assert.equal(publicAlice.locale, "en-US");
        assert.equal(publicAlice.timezone, "America/New_York");
        assert.equal(publicAlice.active, true);
        assert.deepEqual(publicAlice.roles, [{ value: "steward", primary: true }]);
        assert.equal(primaryScimPhotoUrl(publicAlice), "https://avatars.example.com/alice.png");
        assert.equal(publicAlice.emails, undefined);
        assert.equal(publicAlice.entitlements, undefined);
        assert.equal(publicAlice[enterpriseUri], undefined);
        assert.equal(publicAlice[customUri], undefined);

        const publicBob = projectPublicScimUser(fullScim.user);
        assert.equal(publicBob.externalId, undefined);
        assert.equal(publicBob.phoneNumbers, undefined);
        assert.equal(publicBob.ims, undefined);
        assert.equal(publicBob.addresses, undefined);
        assert.equal(publicBob.x509Certificates, undefined);
        assert.equal(publicBob.name?.familyName, "Vance");
        assert.equal(publicBob.groups?.[0]?.value, "eng");

        // Steward partial SCIM merge (`mode: "merge"`): preserves omitted fields & extensions, updates active/roles/extension keys, and clears explicit null/empty fields (#700)
        const now3 = "2026-12-21T03:00:00.000Z";
        const mergedDeactivate = normalizeScimUserInput(
            { id: "auth0|507f1f77", active: false },
            { existing: replaced.user, now: now3, mode: "merge" },
        );
        if (!mergedDeactivate.ok) assert.fail(mergedDeactivate.detail);
        assert.equal(mergedDeactivate.user.active, false);
        assert.equal(mergedDeactivate.user.displayName, "Alice Smith");
        assert.equal(mergedDeactivate.user.timezone, "America/New_York");
        assert.equal(mergedDeactivate.user.locale, "en-US");
        assert.equal(mergedDeactivate.user.title, "Principal Engineer");
        assert.equal(primaryScimPhotoUrl(mergedDeactivate.user), "https://avatars.example.com/alice.png");
        assert.deepEqual(mergedDeactivate.user.roles, [{ value: "steward", primary: true }]);
        assert.deepEqual(mergedDeactivate.user[enterpriseUri], { department: "Platform" });
        assert.deepEqual(mergedDeactivate.user[customUri], { badge: "founder" });

        // Steward merge can re-activate (`active: true`), overwrite extension keys & roles, and clear photos (`[]`) / title (`null`) / an extension namespace (`null`)
        const now4 = "2026-12-21T04:00:00.000Z";
        const mergedUpdateAndClear = normalizeScimUserInput(
            {
                id: "auth0|507f1f77",
                active: true,
                photos: [],
                title: null,
                roles: [{ value: "parent", primary: true }],
                [customUri]: { badge: "mentor", points: 10 },
                [enterpriseUri]: null,
            },
            { existing: mergedDeactivate.user, now: now4, mode: "merge" },
        );
        if (!mergedUpdateAndClear.ok) assert.fail(mergedUpdateAndClear.detail);
        assert.equal(mergedUpdateAndClear.user.active, true);
        assert.equal(mergedUpdateAndClear.user.photos, undefined);
        assert.equal(mergedUpdateAndClear.user.title, undefined);
        assert.equal(mergedUpdateAndClear.user.timezone, "America/New_York");
        assert.deepEqual(mergedUpdateAndClear.user.roles, [{ value: "parent", primary: true }]);
        assert.deepEqual(mergedUpdateAndClear.user[customUri], { badge: "mentor", points: 10 });
        assert.equal(mergedUpdateAndClear.user[enterpriseUri], undefined);
        assert.deepEqual(mergedUpdateAndClear.user.schemas, [SCIM_CORE_USER_SCHEMA, customUri]);
    });
});
