import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import {
    changesetFixedGroupViolations,
    clientNativeWebSocketViolations,
    versionRangePolicyViolations,
    watchedDependencyViolations,
} from "./dependency-policy.mjs";

const loadState = async () => {
    const rootManifest = JSON.parse(await fs.readFile("package.json", "utf8"));
    const workspaceManifests = await Promise.all(
        rootManifest.workspaces.map(async (dir) => ({
            file: path.join(dir, "package.json"),
            manifest: JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")),
        })),
    );
    const policy = JSON.parse(await fs.readFile("deps-waivers.json", "utf8"));
    const lockfile = JSON.parse(await fs.readFile("package-lock.json", "utf8"));
    const changesetConfig = JSON.parse(await fs.readFile(".changeset/config.json", "utf8"));
    return { rootManifest, workspaceManifests, policy, lockfile, changesetConfig };
};

test("{§package-release-contract} {§release-candidate-graph} committed manifests satisfy product-image, workspace caret, and watched dependency policies", async () => {
    const { rootManifest, workspaceManifests, policy, lockfile, changesetConfig } = await loadState();
    assert.deepEqual(watchedDependencyViolations({ policy, workspaceManifests, lockfile }), []);
    assert.deepEqual(versionRangePolicyViolations({ rootManifest, workspaceManifests, policy }), []);
    assert.deepEqual(changesetFixedGroupViolations({ workspaceManifests, changesetConfig }), []);
});

test("{§package-release-contract} changesetFixedGroupViolations enforces sorted runtime workspace lockstep excluding @plurnk/plurnk-spec-check", async () => {
    const { workspaceManifests, changesetConfig } = await loadState();
    assert.equal(changesetConfig.fixed[0].length, workspaceManifests.length - 1);
    assert.equal(changesetConfig.fixed[0].includes("@plurnk/plurnk-spec-check"), false);

    assert.ok(
        changesetFixedGroupViolations({ workspaceManifests, changesetConfig: { ...changesetConfig, fixed: [] } })
            .some((v) => v.includes("fixed must contain exactly one lockstep runtime workspace group")),
    );
    assert.ok(
        changesetFixedGroupViolations({
            workspaceManifests,
            changesetConfig: { ...changesetConfig, fixed: [changesetConfig.fixed[0].slice(1)] },
        }).some((v) => v.includes("missing runtime workspace(s): @plurnk/plurnk-acp")),
    );
    assert.ok(
        changesetFixedGroupViolations({
            workspaceManifests,
            changesetConfig: { ...changesetConfig, fixed: [[...changesetConfig.fixed[0], "@plurnk/plurnk-spec-check"]] },
        }).some((v) => v.includes("includes unexpected entry/entries: @plurnk/plurnk-spec-check")),
    );
    assert.ok(
        changesetFixedGroupViolations({
            workspaceManifests,
            changesetConfig: { ...changesetConfig, fixed: [changesetConfig.fixed[0].toReversed()] },
        }).some((v) => v.includes("must be sorted alphabetically")),
    );
});

test("{§package-release-contract} {§release-candidate-graph} versionRangePolicyViolations enforces product-image vs surface module, workspace caret, and external range matrix", async () => {
    const { rootManifest, workspaceManifests, policy } = await loadState();

    // 1. Co-released monorepo edge on plurnk-core must be exact, while standalone UI surface modules must be caret.
    const caretOnCore = structuredClone(workspaceManifests);
    caretOnCore.find((w) => w.file === "plurnk-core/package.json").manifest.dependencies["@plurnk/plurnk-acp"] = "^5.1.0";
    caretOnCore.find((w) => w.file === "plurnk-core/package.json").manifest.optionalDependencies["@plurnk/plurnk-web"] = "6.0.6";
    const vCore = versionRangePolicyViolations({ rootManifest, workspaceManifests: caretOnCore, policy });
    assert.ok(vCore.some((v) => v.includes("plurnk-core/package.json: dependencies.@plurnk/plurnk-acp on @plurnk/plurnk-service must be pinned exact")));
    assert.ok(vCore.some((v) => v.includes("plurnk-core/package.json: optionalDependencies.@plurnk/plurnk-web is a standalone optional HTTP surface module and must use '^x.y.z'")));

    // 2. Non-core workspace @plurnk/* dependency and peerDependency must use single-major caret.
    const exactInWorkspace = structuredClone(workspaceManifests);
    exactInWorkspace.find((w) => w.file === "plurnk-acp/package.json").manifest.dependencies["@plurnk/plurnk-contracts"] = "12.0.0";
    exactInWorkspace.find((w) => w.file === "plurnk-acp/package.json").manifest.peerDependencies["@plurnk/plurnk-modules"] = "^5.0.0 || ^6.0.0";
    const vWs = versionRangePolicyViolations({ rootManifest, workspaceManifests: exactInWorkspace, policy });
    assert.ok(vWs.some((v) => v.includes("plurnk-acp/package.json: dependencies.@plurnk/plurnk-contracts must use single-major caret range")));
    assert.ok(vWs.some((v) => v.includes("plurnk-acp/package.json: peerDependencies.@plurnk/plurnk-modules must use single-major caret range")));

    // 3. Grammar devDependencies in plurnk-mimetypes must remain exact.
    const caretGrammar = structuredClone(workspaceManifests);
    caretGrammar.find((w) => w.file === "plurnk-mimetypes/package.json").manifest.devDependencies["@plurnk/plurnk-mimetypes-grammar-bash"] = "^2.0.0";
    const vGrammar = versionRangePolicyViolations({ rootManifest, workspaceManifests: caretGrammar, policy });
    assert.ok(vGrammar.some((v) => v.includes("plurnk-mimetypes/package.json: devDependencies.@plurnk/plurnk-mimetypes-grammar-bash must be pinned exact")));

    // 4. Unwatched external exact pin or union is rejected unless validly waived and not in ownerVeto.
    const unwatchedExact = structuredClone(workspaceManifests);
    unwatchedExact.find((w) => w.file === "plurnk-mcp/package.json").manifest.devDependencies.zod = "4.6.7";
    const vExt = versionRangePolicyViolations({ rootManifest, workspaceManifests: unwatchedExact, policy });
    assert.ok(vExt.some((v) => v.includes("plurnk-mcp/package.json: devDependencies.zod must use caret range '^x.y.z'")));

    const waivedPolicy = {
        ...policy,
        waivers: {
            ...policy.waivers,
            zod: { reason: "pinned for test", issue: "https://repo.possumtech.com/plurnk/plurnk-service/issues/1659", lane: "mcp" },
        },
    };
    assert.deepEqual(versionRangePolicyViolations({ rootManifest, workspaceManifests: unwatchedExact, policy: waivedPolicy }), []);

    const vetoedPolicy = {
        ...waivedPolicy,
        ownerVeto: [...policy.ownerVeto, "zod"],
    };
    assert.ok(
        versionRangePolicyViolations({ rootManifest, workspaceManifests: unwatchedExact, policy: vetoedPolicy })
            .some((v) => v.includes("plurnk-mcp/package.json: devDependencies.zod")),
    );
});

test("{§acp-daemon-client} clientNativeWebSocketViolations forbids ws imports in client-kit and PlurnkAcpClient SDK sources and tests (#1818)", () => {
    assert.deepEqual(
        clientNativeWebSocketViolations([
            { name: "plurnk-acp/src/Module.ts", content: 'import { WebSocketServer } from "ws";\n' },
            { name: "plurnk-acp/src/PlurnkAcpClient.test.ts", content: '// from "ws" in comment is inert\n' },
        ]),
        [],
    );
    const violations = clientNativeWebSocketViolations([
        { name: "plurnk-acp/src/PlurnkAcpClient.test.ts", content: 'import { WebSocket } from "ws";\n' },
        { name: "plurnk-acp/test/intg/runtime-client-sdk.test.ts", content: 'const ws = await import("ws");\n' },
        { name: "plurnk-client-kit/src/NotificationsClient.test.ts", content: 'import WebSocket from "ws";\n' },
    ]);
    assert.equal(violations.length, 3);
    assert.ok(violations.every((v) => v.includes("globalThis.WebSocket")));
});
