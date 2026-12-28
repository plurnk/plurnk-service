import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { packRecords } from "../scripts/lib/npm-json.mjs";
import {
    USAGE,
    ambiguousIssueShorthands,
    analyzeSpecReferences,
    resolveImportedSpecs,
    runSpecCheck,
    unresolvedSpecReferences,
    untaggedTests,
    unwitnessedAnchors,
    witnessViolations,
} from "./check.mjs";

const run = promisify(execFile);
const cite = (tag) => `{§${tag}}`;
const declare = (tag) => `§${tag}`;
const issueShorthand = (repository, number) => `${repository}#${number}`;

test("{§spec-check-tags} a repository issue shorthand is distinct from the valid citation forms", () => {
    const serviceReference = issueShorthand("plurnk-service", 240);
    const packageReference = issueShorthand("plurnk-mimetypes", 41);
    const files = [
        {
            name: "alpha/SPEC.md",
            text: [
                `## ${declare("current-law")} Current law`,
                `The shorthand ${serviceReference} is ambiguous.`,
                `Inline code \`${packageReference}\` is an inert example.`,
                "```md",
                packageReference,
                "```",
                "Current local work #52 and https://github.com/plurnk/plurnk-service/issues/240 are explicit.",
            ].join("\n"),
        },
        {
            name: "src/code.ts",
            text: `// ${packageReference}; response#2 is an ordinary local label.`,
        },
    ];

    assert.deepEqual(ambiguousIssueShorthands(files), [
        { name: "alpha/SPEC.md", line: 2, reference: serviceReference },
        { name: "src/code.ts", line: 1, reference: packageReference },
    ]);
});

test("{§spec-check-tags} a qualified cross-repo citation is the correct form, not an ambiguous shorthand", () => {
    const bare = issueShorthand("plurnk-bench", 38);
    const files = [
        { name: "CHANGELOG.md", text: `- http: an operator host policy (plurnk/${bare})` },
        { name: "docs/a.md", text: `bare ${bare} has no owner` },
    ];
    assert.deepEqual(ambiguousIssueShorthands(files), [
        { name: "docs/a.md", line: 1, reference: bare },
    ], "owner/repo#N resolves; the bare shorthand does not");
});

test("{§spec-check-tags} only the first semantic token of a SPEC heading declares a tag; paragraph, list, and table declarations fail", () => {
    const files = [
        {
            name: "alpha/SPEC.md",
            text: [
                `### ${declare("one-owner")} First invariant`,
                "",
                `${declare("paragraph-owner")} **Second invariant.**`,
                "",
                `- ${declare("list-owner")} **Third invariant.**`,
                "",
                "| Contract | Meaning |",
                "|---|---|",
                `| ${declare("row-owner")} one | The row may not declare a tag. |`,
            ].join("\n"),
        },
        {
            name: "beta/SPEC.md",
            text: `## ${declare("cross-package-owner")} Cross-package invariant\n\nIt cites ${cite("one-owner")}.`,
        },
        { name: "alpha/code.ts", text: `// ${cite("one-owner")} ${cite("cross-package-owner")}` },
    ];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [],
        ambiguousReferences: [],
        invalidTagUsages: [
            { name: "alpha/SPEC.md", line: 3, tag: "paragraph-owner" },
            { name: "alpha/SPEC.md", line: 5, tag: "list-owner" },
            { name: "alpha/SPEC.md", line: 9, tag: "row-owner" },
        ],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} duplicate declarations and every ambiguous citation report all locations", () => {
    const files = [
        { name: "alpha/SPEC.md", text: `### ${declare("one-owner")} First\nFirst body.` },
        { name: "beta/SPEC.md", text: `## ${declare("one-owner")} Second\nSecond body.` },
        { name: "src/code.ts", text: `// ${cite("one-owner")}` },
    ];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [{
            tag: "one-owner",
            declarations: [
                { name: "alpha/SPEC.md", line: 1 },
                { name: "beta/SPEC.md", line: 1 },
            ],
        }],
        unresolvedReferences: [],
        ambiguousReferences: [{ name: "src/code.ts", line: 1, tag: "one-owner" }],
        invalidTagUsages: [],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} unresolved citations are checked inside and outside specifications", () => {
    const files = [
        {
            name: "alpha/SPEC.md",
            text: [
                `### ${declare("known")} Stable`,
                `Missing here: ${cite("missing-in-spec")}.`,
            ].join("\n"),
        },
        {
            name: "src/code.ts",
            text: [
                `// ${cite("known")}`,
                `// ${cite("missing-in-code")}`,
            ].join("\n"),
        },
        {
            name: "alpha/CHANGELOG.md",
            text: `- historical release note citing ${cite("retired-in-changelog")}`,
        },
    ];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [
            { name: "alpha/SPEC.md", line: 2, tag: "missing-in-spec" },
            { name: "src/code.ts", line: 2, tag: "missing-in-code" },
        ],
        ambiguousReferences: [],
        invalidTagUsages: [],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} an unbraced named tag outside a heading declaration position is invalid", () => {
    const files = [
        {
            name: "alpha/SPEC.md",
            text: [
                `### ${declare("declared")} Stable`,
                `Ordinary ${declare("declared")} is not a citation.`,
                `### Heading ${declare("late-tag")}`,
                "",
                "A paragraph begins here",
                `${declare("late-paragraph")} is not a declaration.`,
                "",
                `- A list item with ${declare("late-list")} later in it.`,
                "",
                `| a cell | Later ${declare("late-table")} is not a declaration. |`,
                "```md",
                `### ${declare("example-in-fence")} Not a declaration`,
                "```",
                "Numbered section references such as §3 and §3.bis remain presentation.",
            ].join("\n"),
        },
        { name: "README.md", text: `### ${declare("outside-spec")} Not a declaration` },
    ];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [],
        ambiguousReferences: [],
        invalidTagUsages: [
            { name: "alpha/SPEC.md", line: 2, tag: "declared" },
            { name: "alpha/SPEC.md", line: 3, tag: "late-tag" },
            { name: "alpha/SPEC.md", line: 6, tag: "late-paragraph" },
            { name: "alpha/SPEC.md", line: 8, tag: "late-list" },
            { name: "alpha/SPEC.md", line: 10, tag: "late-table" },
            { name: "README.md", line: 1, tag: "outside-spec" },
        ],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} malformed named tags report the complete token instead of a valid prefix", () => {
    const files = [{
        name: "alpha/SPEC.md",
        text: [
            `## ${declare("real-owner")} Real invariant`,
            `A camel-case typo ${declare("isProposal")} must not be truncated to its lowercase prefix.`,
            `An underscore typo {${declare("old_anchor")}} is not a citation.`,
            `An uppercase typo ${declare("Imperatives")} is not a named contract tag.`,
            "Numeric presentation §3 and §3.bis remains outside the named-tag syntax.",
        ].join("\n"),
    }];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [],
        ambiguousReferences: [],
        invalidTagUsages: [
            { name: "alpha/SPEC.md", line: 2, tag: "isProposal" },
            { name: "alpha/SPEC.md", line: 3, tag: "old_anchor" },
            { name: "alpha/SPEC.md", line: 4, tag: "Imperatives" },
        ],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} a heading-looking line in a fenced block does not declare a tag", () => {
    const files = [{
        name: "alpha/SPEC.md",
        text: [
            "```md",
            `### ${declare("not-real")} Example`,
            "```",
            cite("not-real"),
        ].join("\n"),
    }];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [{ name: "alpha/SPEC.md", line: 4, tag: "not-real" }],
        ambiguousReferences: [],
        invalidTagUsages: [],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} a backtick code span at column zero does not hide subsequent declarations", () => {
    const files = [{ name: "alpha/SPEC.md", text: [
        "```await plurnk.read({ path: \"notes.md\" });```",
        "",
        `## ${declare("after-span")} The following contract remains visible`,
        "",
        cite("after-span"),
    ].join("\n") }];
    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [], unresolvedReferences: [], ambiguousReferences: [],
        invalidTagUsages: [], emptyDeclarations: [],
    });
});

test("{§spec-check-tags} inline and indented code neither declare nor cite tags", () => {
    const files = [{
        name: "alpha/SPEC.md",
        text: [
            `## ${declare("real-owner")} Real invariant`,
            `Inline \`${cite("missing-inline")} ${declare("not-a-declaration")}\` is inert.`,
            `\`code\` ${declare("late-after-code")} is not a paragraph declaration.`,
            `### \`code\` ${declare("late-heading-code")} is not a heading declaration.`,
            `- \`code\` ${declare("late-list-code")} is not a list declaration.`,
            `| \`code\` ${declare("late-table-code")} | is not a table declaration. |`,
            "",
            `    ${cite("missing-indented")} ${declare("also-not-a-declaration")}`,
            `Outside code ${cite("real-owner")} resolves.`,
        ].join("\n"),
    }];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [],
        ambiguousReferences: [],
        invalidTagUsages: [
            { name: "alpha/SPEC.md", line: 3, tag: "late-after-code" },
            { name: "alpha/SPEC.md", line: 4, tag: "late-heading-code" },
            { name: "alpha/SPEC.md", line: 5, tag: "late-list-code" },
            { name: "alpha/SPEC.md", line: 6, tag: "late-table-code" },
        ],
        emptyDeclarations: [],
    });
});

test("{§spec-check-tags} a heading declaration must share its heading with a title and own at least one non-whitespace body line", () => {
    const files = [{
        name: "alpha/SPEC.md",
        text: [
            `## ${declare("empty-heading")}`,
            "",
            `### ${declare("untitled-with-body")}`,
            "Body without a heading title still fails.",
            "",
            `## ${declare("bodyless-before-heading")} Parent without body`,
            "   ",
            `### ${declare("titled-heading")} Contract title`,
            "The section's contract continues here.",
            "",
            `## ${declare("diagram-only")} Diagram contract`,
            "```mermaid",
            "flowchart LR",
            "  A --> B",
            "```",
            "",
            `## ${declare("bodyless-before-untagged")} Another empty parent`,
            "",
            "### Untagged subsection",
            "Body owned by the untagged subsection.",
            "",
            `## ${declare("bodyless-at-eof")} Trailing empty heading`,
            "   ",
        ].join("\n"),
    }];

    assert.deepEqual(analyzeSpecReferences(files), {
        duplicateDeclarations: [],
        unresolvedReferences: [],
        ambiguousReferences: [],
        invalidTagUsages: [],
        emptyDeclarations: [
            { name: "alpha/SPEC.md", line: 1, tag: "empty-heading" },
            { name: "alpha/SPEC.md", line: 3, tag: "untitled-with-body" },
            { name: "alpha/SPEC.md", line: 6, tag: "bodyless-before-heading" },
            { name: "alpha/SPEC.md", line: 17, tag: "bodyless-before-untagged" },
            { name: "alpha/SPEC.md", line: 22, tag: "bodyless-at-eof" },
        ],
    });
});

test("{§spec-check-tags} an anchor requires both an implementation/panel witness and a test witness", () => {
    const files = [
        { name: "alpha/SPEC.md", text: [
            `## ${declare("dual-held")} Held by both implementation and test`,
            "",
            `## ${declare("test-only")} Held only by a test`,
            "",
            `## ${declare("impl-only")} Held only by a panel`,
            "",
            `## ${declare("lectured")} Mentioned only by prose (${cite("dual-held")})`,
            "",
            `## ${declare("forgotten")} Nothing mentions this at all`,
        ].join("\n") },
        { name: "alpha/src/thing.ts", text: `// ${cite("dual-held")}` },
        { name: "alpha/src/thing.test.ts", text: `// ${cite("dual-held")} ${cite("test-only")}` },
        { name: "alpha/.env.defaults", text: `# ${cite("impl-only")}\nPLURNK_X=1\n` },
        { name: "ARCHITECTURE.md", text: `The lecture cites ${cite("lectured")}.` },
    ];
    assert.deepEqual(unwitnessedAnchors(files), {
        "alpha/SPEC.md": ["forgotten", "impl-only", "lectured", "test-only"],
    });
});

test("{§spec-check-tags} deterministic test blocks must cite at least one specification tag in their title", () => {
    const callTest = (fn, title) => `${fn}(${JSON.stringify(title)}, () => {});`;
    const files = [
        {
            name: "alpha/src/unit.test.ts",
            text: [
                callTest("test", `${cite("dual-held")} tagged unit test`),
                callTest("test", "untagged unit test"),
                `    ${callTest("await t.test", "untagged nested subtest")}`,
                callTest("it", "untagged it block"),
            ].join("\n"),
        },
        {
            name: "alpha/tiers/live/smoke.test.ts",
            text: callTest("test", "live tier tests are exempt from title tag requirement"),
        },
        {
            name: "alpha/test/term/screen.test.ts",
            text: callTest("test", "term tier tests are exempt from title tag requirement"),
        },
    ];
    assert.deepEqual(untaggedTests(files), [
        { name: "alpha/src/unit.test.ts", line: 2, title: "untagged unit test" },
        { name: "alpha/src/unit.test.ts", line: 3, title: "untagged nested subtest" },
        { name: "alpha/src/unit.test.ts", line: 4, title: "untagged it block" },
    ]);
});

test("{§spec-check-tags} the witness allowance only shrinks", () => {
    const files = [
        { name: "alpha/SPEC.md", text: `## ${declare("old-debt")} Known debt\n\n## ${declare("new-debt")} Born unwitnessed\n\n## ${declare("paid")} Now held` },
        { name: "alpha/src/paid.ts", text: `// ${cite("paid")}` },
        { name: "alpha/src/paid.test.ts", text: `// ${cite("paid")}` },
    ];
    assert.deepEqual(witnessViolations(files, { "alpha/SPEC.md": ["new-debt", "old-debt"] }), []);
    assert.deepEqual(
        witnessViolations(files, { "alpha/SPEC.md": ["old-debt"] }),
        [`alpha/SPEC.md ${declare("new-debt")} is cited by no implementation, panel or test`],
    );
    assert.deepEqual(
        witnessViolations(files, { "alpha/SPEC.md": ["new-debt", "old-debt", "paid"], "gone/SPEC.md": ["moved"] }),
        [`alpha/SPEC.md ${declare("paid")} is witnessed or gone; strike it from the allowance`, `gone/SPEC.md ${declare("moved")} is witnessed or gone; strike it from the allowance`],
    );
});

test("{§spec-check-cli} packed CLI checks only the selected consumer tree", { timeout: 60_000 }, async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "plurnk-spec-check-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const consumer = path.join(directory, "consumer");
    const source = path.join(directory, "source");
    await mkdir(consumer);
    await mkdir(source);
    const { stdout } = await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", directory], { cwd: import.meta.dirname });
    const [archive] = packRecords(stdout);
    assert.ok(archive.files.some(({ path: name }) => name === "check.mjs"));
    assert.ok(!archive.files.some(({ path: name }) => name.endsWith(".test.mjs")));
    await writeFile(path.join(consumer, "package.json"), JSON.stringify({ name: "spec-check-consumer", private: true }));
    await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", path.join(directory, archive.filename)], { cwd: consumer });
    const installed = JSON.parse(await readFile(path.join(consumer, "node_modules/@plurnk/plurnk-spec-check/package.json"), "utf8"));
    assert.equal(installed.dependencies, undefined, "the CLI has no runtime dependencies");
    const bin = path.join(consumer, "node_modules/.bin/plurnk-spec-check");
    const check = (args = [source], cwd = consumer) => run(bin, args, { cwd });
    const fails = async (args, expected) => assert.rejects(check(args), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, expected);
        return true;
    });
    await run("git", ["init", "--quiet"], { cwd: source });
    const spec = `# ${declare("fixture-contract")} One real contract\n\nContract body.\n`;
    const specPath = path.join(source, "SPEC.md");
    const witnessPath = path.join(source, "witness.js");
    const witnessTestPath = path.join(source, "witness.test.js");
    const validTestText = `test("${cite("fixture-contract")} holds", () => {});\n`;
    await writeFile(specPath, spec);
    await writeFile(witnessPath, `// ${cite("fixture-contract")}\n`);
    await writeFile(witnessTestPath, validTestText);
    await writeFile(path.join(source, "removed.md"), "tracked but deleted\n");
    await run("git", ["add", "SPEC.md", "witness.js", "witness.test.js", "removed.md"], { cwd: source });
    await rm(path.join(source, "removed.md"));
    await writeFile(path.join(source, ".gitignore"), "generated/\n");
    await mkdir(path.join(source, "generated"));
    await writeFile(path.join(source, "generated/ignored.md"), cite("not-real"));
    await writeFile(path.join(source, "binary.js"), `\0${cite("not-real")}`);
    await writeFile(path.join(directory, "outside.md"), cite("not-real"));
    await symlink(path.join(directory, "outside.md"), path.join(source, "linked.md"));

    await t.test("{§spec-check-cli} explicit directory, current directory and help", async () => {
        assert.match((await check()).stdout, /spec references OK/u);
        assert.match((await check([], source)).stdout, /spec references OK/u);
        assert.match((await check(["--help"])).stdout, /^Usage: plurnk-spec-check/u);
        await fails(["--unknown"], /Unknown option/u);
        await fails([source, consumer], /Expected at most one source directory/u);
        await fails([source, "--write"], /--write requires --allowance/u);
    });

    await t.test("{§spec-check-tags} malformed, missing, bodyless and duplicate tags fail with locations", async () => {
        const cases = [
            [spec, `// ${cite("missing")}\n`, new RegExp(`witness\\.js:1 \\{${declare("missing")}\\}`, "u")],
            [`${spec}\n${spec}`, `// ${cite("fixture-contract")}\n`, /fixture-contract: SPEC\.md:1, SPEC\.md:5/u],
            [`# ${declare("fixture-contract")} Bodyless heading\n`, `// ${cite("fixture-contract")}\n`, new RegExp(`SPEC\\.md:1 ${declare("fixture-contract")}`, "u")],
            [spec, `// ${declare("bad_tag")}\n`, new RegExp(`witness\\.js:1 ${declare("bad_tag")}`, "u")],
        ];
        for (const [text, witness, diagnostic] of cases) {
            await writeFile(specPath, text);
            await writeFile(witnessPath, witness);
            await fails([source], diagnostic);
        }
        await writeFile(specPath, spec);
        await writeFile(witnessPath, `// ${cite("fixture-contract")}\n`);
    });

    await t.test("{§spec-check-cli} untracked source participates", async () => {
        const extra = path.join(source, "untracked.js");
        await writeFile(extra, `// ${cite("untracked-missing")}\n`);
        await fails([source], /untracked\.js:1/u);
        await rm(extra);
    });

    await t.test("{§spec-check-tags} allowances are explicit, validated and never silently rewritten", async () => {
        await writeFile(witnessPath, "// No citation.\n");
        await fails([source], /fixture-contract is cited by no implementation/u);
        const allowance = path.join(source, "allowance.json");
        const text = JSON.stringify({ "SPEC.md": ["fixture-contract"] });
        await writeFile(allowance, text);
        await fails([source], /fixture-contract is cited by no implementation/u);
        assert.match((await check([source, "--allowance", "allowance.json"])).stdout, /1 anchors await/u);
        assert.equal(await readFile(allowance, "utf8"), text);
        await writeFile(witnessPath, `// ${cite("fixture-contract")}\n`);
        await fails([source, "--allowance", "allowance.json"], /is witnessed or gone; strike it from the allowance/u);
        assert.equal(await readFile(allowance, "utf8"), text);
        assert.match((await check([source, "--allowance", "allowance.json", "--write"])).stdout, /spec references OK/u);
        assert.deepEqual(JSON.parse(await readFile(allowance, "utf8")), {});
        for (const value of [null, [], { "SPEC.md": "fixture-contract" }, { "SPEC.md": [1] }]) {
            await writeFile(allowance, JSON.stringify(value));
            await fails([source, "--allowance", "allowance.json"], /Witness allowance must map/u);
        }
        await fails([source, "--allowance", "missing.json"], /ENOENT/u);
    });

    assert.equal(await readFile(specPath, "utf8"), spec, "checking never modifies the contract");
});

test("{§spec-check-cli} {§spec-check-tags} --import and --witness resolve external package and file SPEC declarations, prevent shadowing, and enforce dual witnesses in-process", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "plurnk-spec-check-import-"));
    t.after(() => rm(directory, { recursive: true, force: true }));

    const repo = path.join(directory, "client-repo");
    const pkgDir = path.join(repo, "node_modules", "@plurnk", "plurnk-contracts");
    const extraSpecDir = path.join(directory, "extra-pkg");
    await mkdir(pkgDir, { recursive: true });
    await mkdir(extraSpecDir, { recursive: true });
    await run("git", ["init", "--quiet"], { cwd: repo });
    await writeFile(path.join(repo, ".gitignore"), "node_modules/\n");

    await writeFile(
        path.join(repo, "package.json"),
        JSON.stringify({ name: "client-repo", private: true }),
    );
    await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: "@plurnk/plurnk-contracts", version: "10.0.0", exports: { "./package.json": "./package.json" } }),
    );
    await writeFile(
        path.join(pkgDir, "SPEC.md"),
        [
            `# Contracts`,
            `## ${declare("server-only")} Server contract`,
            `Outgoing server citation ${cite("other-server-tag")} is not re-checked in consumers.`,
            `## ${declare("client-commands")} Shared interactive command contract`,
            `Client surface contract.`,
            `## ${declare("client-oauth")} Shared OAuth PKCE contract`,
            `OAuth contract.`,
        ].join("\n"),
    );
    await writeFile(
        path.join(extraSpecDir, "SPEC.md"),
        `# Extra\n\n## ${declare("extra-exact")} Exact imported contract\n\nBody.\n`,
    );

    // Pure unit checks on importedSpecs + witness selectors + unresolvedSpecReferences
    const localFiles = [
        { name: "SPEC.md", text: `# Client\n\n## ${declare("cli-local")} Local contract\n\nCites ${cite("server-only")}.\n` },
        { name: "src/app.ts", text: `// ${cite("cli-local")} ${cite("client-commands")} ${cite("extra-exact")}\n` },
        { name: "src/app.test.ts", text: `test("${cite("cli-local")} ${cite("client-commands")} ${cite("extra-exact")} holds", () => {});\n` },
    ];
    const imported = await resolveImportedSpecs(repo, [
        "@plurnk/plurnk-contracts",
        "@plurnk/plurnk-contracts", // deduplicated by realpath
        extraSpecDir,
        path.join(extraSpecDir, "SPEC.md"),
    ]);
    assert.equal(imported.length, 2);
    assert.equal(imported[0].name, "@plurnk/plurnk-contracts/SPEC.md");
    assert.deepEqual(unresolvedSpecReferences(localFiles, { importedSpecs: imported }), []);
    assert.deepEqual(
        unwitnessedAnchors(localFiles, { importedSpecs: imported, witness: ["client-", "extra-exact"] }),
        { "@plurnk/plurnk-contracts/SPEC.md": ["client-oauth"] },
    );

    // Shadowing an imported contract tag in local SPEC.md fails duplicateDeclarations & ambiguousReferences
    const shadowingFiles = [
        { name: "SPEC.md", text: `# Client\n\n## ${declare("client-commands")} Shadowed\n\nBody.\n` },
        { name: "src/app.ts", text: `// ${cite("client-commands")}\n` },
    ];
    const shadowVerdict = analyzeSpecReferences(shadowingFiles, { importedSpecs: imported });
    assert.equal(shadowVerdict.duplicateDeclarations.length, 1);
    assert.equal(shadowVerdict.duplicateDeclarations[0].tag, "client-commands");
    assert.equal(shadowVerdict.ambiguousReferences.length, 1);

    // In-process runSpecCheck CLI coverage (help, errors, --import, --witness, --allowance, --write, failure formatting)
    const runInRepo = async (argv) => {
        const out = [];
        const err = [];
        const { exitCode } = await runSpecCheck(argv, {
            cwd: repo,
            stdout: (line) => out.push(line),
            stderr: (line) => err.push(line),
        });
        return { exitCode, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const helpRes = await runInRepo(["--help"]);
    assert.equal(helpRes.exitCode, 0);
    assert.equal(helpRes.stdout, USAGE);
    await assert.rejects(() => runInRepo(["a", "b"]), /Expected at most one source directory/u);
    await assert.rejects(() => runInRepo(["--write"]), /--write requires --allowance/u);

    for (const f of localFiles) {
        await mkdir(path.dirname(path.join(repo, f.name)), { recursive: true });
        await writeFile(path.join(repo, f.name), f.text);
    }

    // Missing witness for client-oauth fails until witnessed or allowed via --write
    const missingWitness = await runInRepo([
        "--import", "@plurnk/plurnk-contracts",
        "--import", extraSpecDir,
        "--witness", "client-",
        "--witness", "extra-exact",
    ]);
    assert.equal(missingWitness.exitCode, 1);
    assert.match(
        missingWitness.stderr,
        new RegExp(`@plurnk/plurnk-contracts/SPEC\\.md ${declare("client-oauth")} is cited by no implementation`, "u"),
    );

    // --write records the imported allowance cleanly, and subsequent run passes with debt notice
    const writeRes = await runInRepo([
        "--import", "@plurnk/plurnk-contracts",
        "--import", extraSpecDir,
        "--witness", "client-",
        "--witness", "extra-exact",
        "--allowance", "spec-allowance.json",
        "--write",
    ]);
    assert.equal(writeRes.exitCode, 0);
    assert.match(writeRes.stdout, /1 anchors await a witness/u);

    // Adding the missing implementation + test witness and striking allowance yields clean exit 0
    await writeFile(
        path.join(repo, "src/app.ts"),
        `// ${cite("cli-local")} ${cite("client-commands")} ${cite("client-oauth")} ${cite("extra-exact")}\n`,
    );
    await writeFile(
        path.join(repo, "src/app.test.ts"),
        `test("${cite("cli-local")} ${cite("client-commands")} ${cite("client-oauth")} ${cite("extra-exact")} holds", () => {});\n`,
    );
    await writeFile(path.join(repo, "spec-allowance.json"), "{}\n");
    const cleanRes = await runInRepo([
        ".",
        "--import", "@plurnk/plurnk-contracts",
        "--import", extraSpecDir,
        "--witness", "client-",
        "--witness", "extra-exact",
        "--allowance", "spec-allowance.json",
    ]);
    assert.equal(cleanRes.exitCode, 0);
    assert.equal(cleanRes.stdout, "spec references OK");

    // Exercise all remaining failure printers in runSpecCheck in-process
    await writeFile(
        path.join(repo, "SPEC.md"),
        [
            `# Client`,
            `## ${declare("client-commands")} Duplicate with imported`,
            `Body with ${cite("client-commands")} and ${cite("totally-missing")} and unbraced ${declare("badTag")} and ${issueShorthand("plurnk-web", 9)}.`,
            `## ${declare("empty-local")}`,
        ].join("\n"),
    );
    await writeFile(path.join(repo, "src/untagged.test.ts"), `test("missing tag title", () => {});\n`);
    await writeFile(path.join(repo, "spec-allowance.json"), JSON.stringify({ "bad": "shape" }));
    await assert.rejects(
        () => runInRepo(["--allowance", "spec-allowance.json"]),
        /Witness allowance must map specification paths/u,
    );
    await rm(path.join(repo, "spec-allowance.json"));
    const allViolations = await runInRepo(["--import", "@plurnk/plurnk-contracts"]);
    assert.equal(allViolations.exitCode, 1);
    assert.match(allViolations.stderr, /Duplicate specification-tag declarations/u);
    assert.match(allViolations.stderr, /Unresolved specification-tag citations/u);
    assert.match(allViolations.stderr, /Ambiguous specification-tag citations/u);
    assert.match(allViolations.stderr, /Invalid specification-tag usages/u);
    assert.match(allViolations.stderr, /Specification-tag declarations without an owning contract/u);
    assert.match(allViolations.stderr, /Deterministic test blocks without a specification-tag citation/u);
    assert.match(allViolations.stderr, /Ambiguous issue shorthands/u);
});

test("{§spec-check-cli} {§spec-check-tags} --include-live and --test-witness enforce live/demo title tags and test-only external contract witnesses", async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), "plurnk-spec-check-live-"));
    t.after(() => rm(directory, { recursive: true, force: true }));

    const benchRepo = path.join(directory, "bench-repo");
    const serviceSpecDir = path.join(directory, "service-pkg");
    await mkdir(path.join(benchRepo, "tiers/live"), { recursive: true });
    await mkdir(path.join(benchRepo, "tiers/demo"), { recursive: true });
    await mkdir(path.join(benchRepo, "test/term"), { recursive: true });
    await mkdir(serviceSpecDir, { recursive: true });
    await run("git", ["init", "--quiet"], { cwd: benchRepo });
    await writeFile(path.join(benchRepo, "package.json"), JSON.stringify({ name: "bench-repo", private: true }));
    await writeFile(
        path.join(serviceSpecDir, "SPEC.md"),
        [
            `# Service`,
            `## ${declare("service-quiescence")} Hibernation contract`,
            `Body.`,
            `## ${declare("acp-actor-session")} Actor session contract`,
            `Body.`,
            `## ${declare("internal-sql")} Internal SQL contract`,
            `Body.`,
        ].join("\n"),
    );

    const liveFiles = [
        {
            name: "tiers/live/hibernation.test.ts",
            text: [
                `liveTest("${cite("service-quiescence")} hibernates cleanly", () => {});`,
                `liveTest("untagged live drill", () => {});`,
            ].join("\n"),
        },
        {
            name: "tiers/demo/actors.test.ts",
            text: `test("untagged demo drill", () => {});\n`,
        },
        {
            name: "test/term/screen.test.ts",
            text: `test("term screen remains exempt even with --include-live", () => {});\n`,
        },
    ];
    assert.deepEqual(untaggedTests(liveFiles), []);
    assert.deepEqual(untaggedTests(liveFiles, { includeLive: true }), [
        { name: "tiers/demo/actors.test.ts", line: 1, title: "untagged demo drill" },
        { name: "tiers/live/hibernation.test.ts", line: 2, title: "untagged live drill" },
    ]);

    for (const f of liveFiles) {
        await writeFile(path.join(benchRepo, f.name), f.text);
    }
    const runInBench = async (argv) => {
        const out = [];
        const err = [];
        const { exitCode } = await runSpecCheck(argv, {
            cwd: benchRepo,
            stdout: (line) => out.push(line),
            stderr: (line) => err.push(line),
        });
        return { exitCode, stdout: out.join("\n"), stderr: err.join("\n") };
    };

    const failUntaggedLive = await runInBench([
        "--include-live",
        "--import", serviceSpecDir,
        "--test-witness", "*",
    ]);
    assert.equal(failUntaggedLive.exitCode, 1);
    assert.match(failUntaggedLive.stderr, /Test blocks without a specification-tag citation/u);
    assert.match(failUntaggedLive.stderr, /tiers\/live\/hibernation\.test\.ts:2 untagged live drill/u);
    assert.match(failUntaggedLive.stderr, /tiers\/demo\/actors\.test\.ts:1 untagged demo drill/u);
    assert.match(failUntaggedLive.stderr, /acp-actor-session is cited by no implementation, panel or test/u);

    // Fix the live/demo titles and witness acp-actor-session; allow internal-sql via --write
    await writeFile(
        path.join(benchRepo, "tiers/live/hibernation.test.ts"),
        `liveTest("${cite("service-quiescence")} hibernates cleanly", () => {});\n`,
    );
    await writeFile(
        path.join(benchRepo, "tiers/demo/actors.test.ts"),
        `test("${cite("acp-actor-session")} isolates actors", () => {});\n`,
    );
    const writeAllowance = await runInBench([
        "--include-live",
        "--import", serviceSpecDir,
        "--test-witness", "*",
        "--allowance", "tiers/allowance.json",
        "--write",
    ]);
    assert.equal(writeAllowance.exitCode, 0);
    assert.match(writeAllowance.stdout, /1 anchors await a witness/u);
    const writtenAllowance = JSON.parse(await readFile(path.join(benchRepo, "tiers/allowance.json"), "utf8"));
    assert.deepEqual(writtenAllowance, { "../service-pkg/SPEC.md": ["internal-sql"] });

    // Prefix and exact --test-witness selectors work without requiring implementation files in benchRepo
    const prefixCheck = await runInBench([
        "--include-live",
        "--import", serviceSpecDir,
        "--test-witness", "service-",
        "--test-witness", "acp-actor-session",
    ]);
    assert.equal(prefixCheck.exitCode, 0);
    assert.equal(prefixCheck.stdout, "spec references OK");
});
