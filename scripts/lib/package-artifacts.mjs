const projections = new Map([
    ["plurnk-models", {
        required: [
            "dist/catalog.db",
            "dist/sql/read/catalog.sql",
            "dist/sql/overlay/attach.sql",
            "dist/sql/write/catalog.sql",
        ],
        forbiddenPrefixes: [],
    }],
    ["plurnk-mcp", {
        required: [
            "dist/mcp-watchdog.mjs",
            "docs/mcp.md",
        ],
        forbiddenPrefixes: [],
    }],
    ["plurnk-core", {
        required: [
            "dist/core/content_weight.js",
            "dist/server/share-worker.js",
            // {§startup-admission} — the candidate driver loads the pinned runtime's launcher by exact path.
            "dist/launch/Launch.js",
            "dist/evidence/EvidenceReader.js",
            "dist/evidence/digest.sql",
            "INSTALL.md",
            // {§operator-config-precedence} {§operator-config-precedence} — available to npm consumers, not only source checkouts.
            "plurnk.service",
            "plurnk.socket",
            "plurnk.plist",
            "plurnk.nginx.conf",
            "docs/configuration.md",
            "docs/copy-move.md",
            "docs/env.md",
            "docs/members.md",
            "docs/notifications.md",
            // {§operator-config-precedence} — generated from executable help during the build.
            "dist/man/plurnk-service.1",
            "dist/completions/plurnk-service.bash",
            "dist/completions/_plurnk-service",
            "dist/completions/plurnk-service.fish",
        ],
        forbiddenPrefixes: [
            "dist/core/resource-state.",
            "dist/core/zero-pin.",
        ],
    }],
    ["plurnk-execs-common", {
        required: ["docs/js.md", "docs/python3.md", "docs/sh.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-meta", {
        required: ["skills/plurnk/SKILL.md", "skills/plurnk/extensibility.md", "docs/session.md", "docs/pattern.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-providers", {
        required: ["docs/models.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-schedule", {
        required: ["docs/schedule.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-schemes-http", {
        required: ["docs/https.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-skills", {
        required: ["docs/skills.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-personas", {
        required: ["docs/personas.md"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-digest", {
        required: ["dist/index.js", "dist/share.sql"],
        forbiddenPrefixes: [],
    }],
    ["plurnk-mimetypes", {
        required: [
            "queries/bash.scm",
            "queries/c.scm",
            "queries/cpp.scm",
            "queries/dart.scm",
            "queries/elixir.scm",
            "queries/fsharp-signature.scm",
            "queries/fsharp.scm",
            "queries/go.scm",
            "queries/haskell.scm",
            "queries/java.scm",
            "queries/javascript.scm",
            "queries/julia.scm",
            "queries/kotlin.scm",
            "queries/lua.scm",
            "queries/make.scm",
            "queries/ocaml.scm",
            "queries/odin.scm",
            "queries/php.scm",
            "queries/python.scm",
            "queries/ruby.scm",
            "queries/rust.scm",
            "queries/scala.scm",
            "queries/tsx.scm",
            "queries/typescript.scm",
            "queries/zig.scm",
        ],
        forbiddenPrefixes: [],
    }],
    ["plurnk-mimetypes-application-pdf", {
        required: [],
        forbiddenPrefixes: [
            "dist/buildPdf.",
        ],
    }],
]);

export const packageArtifactViolations = (dir, paths) => {
    const projection = projections.get(dir);
    if (projection === undefined) return [];

    const packed = new Set(paths);
    const violations = projection.required
        .filter((required) => !packed.has(required))
        .map((required) => `${dir}: required runtime artifact is absent: ${required}`);
    for (const path of [...packed].toSorted()) {
        if (projection.forbiddenPrefixes.some((prefix) => path.startsWith(prefix))) {
            violations.push(`${dir}: test-only artifact leaked into package: ${path}`);
        }
    }
    return violations;
};
