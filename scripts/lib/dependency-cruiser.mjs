// {§lint-gate} {§core-extension-composition} — Runtime import-direction gate over built dist output.
// Enforces cross-package framework/leaf/parser boundaries and the intra-plurnk-core downward VM organ DAG.
const FRAMEWORKS = "schemes|execs|mimetypes|providers";

export const CORE_ORGAN_LAYERS = [
    { name: "paths", entry: "Paths.ts", pattern: "Paths\\.js$" },
    { name: "observe", entry: "observe", pattern: "observe/" },
    { name: "sql", entry: "sql", pattern: "sql/" },
    { name: "config", entry: "config", pattern: "config/" },
    { name: "build-info", entry: "build-info.ts", pattern: "build-info\\.js$" },
    { name: "content", entry: "content", pattern: "content/" },
    { name: "launch", entry: "launch", pattern: "launch/" },
    { name: "teaching", entry: "teaching", pattern: "teaching/" },
    { name: "session", entry: "session", pattern: "session/" },
    { name: "schemes", entry: "schemes", pattern: "schemes/" },
    { name: "packet", entry: "packet", pattern: "packet/" },
    { name: "loop", entry: "loop", pattern: "loop/" },
    { name: "evidence", entry: "evidence", pattern: "evidence/" },
    { name: "server", entry: "server", pattern: "server/" },
    { name: "service", entry: "service.ts", pattern: "service\\.js$" },
];

const coreOrganRules = CORE_ORGAN_LAYERS.slice(0, -1).map((layer, index) => {
    const higher = CORE_ORGAN_LAYERS.slice(index + 1).map((above) => above.pattern).join("|");
    return {
        name: `no-core-organ-upward-from-${layer.name}`,
        comment: `plurnk-core/${layer.entry} sits below higher VM organs and must not import upward into them`,
        severity: "error",
        from: { path: `^plurnk-core/dist/(?:${layer.pattern})` },
        to: { path: `^plurnk-core/dist/(?:${higher})` },
    };
});

export default {
    forbidden: [
        {
            name: "no-unresolved",
            comment: "an unresolved runtime import is not evidence of a clean graph",
            severity: "error",
            from: {},
            to: { couldNotResolve: true },
        },
        {
            name: "no-leaf-to-core",
            comment: "a leaf never reaches the service; it is discovered by it",
            severity: "error",
            from: { path: `^plurnk-(${FRAMEWORKS})-[^/]+/` },
            to: { path: "^plurnk-core/" },
        },
        {
            name: "no-framework-to-own-leaf",
            comment: "a framework owns its contract and discovery, never a runtime edge to an extension of its kind",
            severity: "error",
            from: { path: `^plurnk-(${FRAMEWORKS})/` },
            to: { path: "^plurnk-$1-[^/]+/" },
        },
        {
            name: "parser-only-where-declared",
            comment: "the language is parsed by the service's execution path, plurnk-acp and plurnk-execs; nowhere else",
            severity: "error",
            from: { pathNot: "^plurnk-(core|acp|execs|parser)/" },
            to: { path: "^plurnk-parser/" },
        },
        {
            name: "no-circular",
            comment: "runtime cycles only; the build has erased type-only edges",
            severity: "error",
            from: {},
            to: { circular: true },
        },
        ...coreOrganRules,
    ],
    options: {
        doNotFollow: { path: "node_modules" },
        exclude: { path: ["node_modules", "/test/", "\\.test\\.js$", "/generated/"] },
        enhancedResolveOptions: {
            conditionNames: ["import", "node", "default"],
            extensions: [".mjs", ".cjs", ".js", ".json"],
            mainFields: ["module", "main"],
            exportsFields: ["exports"],
            modules: ["node_modules"],
            symlinks: true,
        },
    },
};
