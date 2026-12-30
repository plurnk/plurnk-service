import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import PathGlob from "./PathGlob.ts";

test("{§find} traversal and matching select the same literal names and shell patterns", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "plurnk-path-glob-"));
    const root = join(temporary, String.raw`base\[1]`);
    const names = [
        String.raw`dir\name/a.txt`, "dir/name/a.txt", "dirname/a.txt",
        "a*.txt", "a/b.txt", "a?.txt", "abc.txt", "a[1].txt", "a{b}.txt",
        "#name.txt", "!name.txt", ".hidden.txt", "src/.hidden.ts",
        "src/a.ts", "src/b.js", "src/deep/c.ts", "range/1.txt", "range/2.txt", "range/3.txt",
    ];
    const cases: Array<[string, string[]]> = [
        [String.raw`dir\\name/*.txt`, [String.raw`dir\name/a.txt`]],
        [String.raw`a\*.txt`, ["a*.txt"]],
        [String.raw`a\?.txt`, ["a?.txt"]],
        [String.raw`a\[1\].txt`, ["a[1].txt"]],
        [String.raw`a\{b\}.txt`, ["a{b}.txt"]],
        ["#*.txt", ["#name.txt"]],
        ["!*.txt", ["!name.txt"]],
        ["src/*.{ts,js}", ["src/a.ts", "src/b.js"]],
        ["src/@(a|b).*", ["src/a.ts", "src/b.js"]],
        ["src/[ab].*", ["src/a.ts", "src/b.js"]],
        ["src/**/*.ts", ["src/a.ts", "src/deep/c.ts"]],
        ["src/.hidden.*", ["src/.hidden.ts"]],
        ["range/{1..2}.txt", ["range/1.txt", "range/2.txt"]],
    ];
    const scan = async (pattern: string): Promise<string[]> => {
        const paths: string[] = [];
        for await (const path of PathGlob.iterate(pattern, root)) paths.push(path);
        return paths;
    };
    try {
        for (const name of names) {
            await mkdir(dirname(join(root, name)), { recursive: true });
            await writeFile(join(root, name), name);
        }
        for (const [pattern, expected] of cases) {
            const traversed = await scan(pattern);
            assert.deepEqual(traversed.toSorted(), expected.toSorted(), `scan ${pattern}`);
            assert.deepEqual(names.filter((name) => PathGlob.matches(name, pattern)).toSorted(), expected.toSorted(), `match ${pattern}`);
        }
        for (const name of names) {
            const escaped = PathGlob.escape(name);
            assert.deepEqual(await scan(escaped), [name], `literal scan ${name}`);
            assert.deepEqual(names.filter((candidate) => PathGlob.matches(candidate, escaped)), [name], `literal match ${name}`);
        }
    } finally { await rm(temporary, { recursive: true, force: true }); }
});

test("{§find} {§membership-auto-add} relative traversal crossing filesystem root yields canonical relative keys matching PathGlob.matches (#1717)", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "plurnk-root-cross-"));
    const targetFile = join(temporary, "probe.log");
    await writeFile(targetFile, "ok\n");
    try {
        const cwd = process.cwd();
        const exactPattern = relative(cwd, targetFile).replaceAll("\\", "/");
        const globPattern = relative(cwd, join(temporary, "*.log")).replaceAll("\\", "/");
        for (const pattern of [exactPattern, globPattern]) {
            const found: string[] = [];
            for await (const entry of PathGlob.iterate(pattern, cwd)) found.push(entry);
            assert.deepEqual(found, [exactPattern], `pattern ${pattern} must emit canonical cwd-relative key`);
            assert.equal(PathGlob.matches(found[0], pattern), true, `PathGlob.matches agrees with PathGlob.iterate for ${pattern}`);
        }
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
});

test("{§membership} {§find} hierarchical .ignore parsing, evaluation, directory pruning, explicit staticDir targeting, and symlink-loop traversal (#1866)", async () => {
    const root = await mkdtemp(join(tmpdir(), "plurnk-dotignore-unit-"));
    try {
        await mkdir(join(root, "src", "nested"), { recursive: true });
        await mkdir(join(root, "build", "sub"), { recursive: true });
        await mkdir(join(root, ".git", "objects"), { recursive: true });
        await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
        await symlink("..", join(root, "src", "loop-up"));

        await writeFile(
            join(root, ".ignore"),
            [
                "# comment line",
                String.raw`\#literal-hash.txt`,
                String.raw`\!literal-bang.txt`,
                String.raw`trailing-space.txt\ `,
                "untrimmed.txt   ",
                "*.log",
                "/only-root.tmp",
                "build/",
                "!build/sub/never.js",
            ].join("\n") + "\n",
        );
        await writeFile(
            join(root, "src", ".ignore"),
            [
                "!keep.log",
                "nested/*.ts",
                "!nested/public.ts",
            ].join("\n") + "\n",
        );

        const files = [
            "#literal-hash.txt",
            "!literal-bang.txt",
            "trailing-space.txt ",
            "untrimmed.txt",
            "root.log",
            "only-root.tmp",
            "src/only-root.tmp",
            "src/drop.log",
            "src/keep.log",
            "src/nested/keep.log",
            "src/nested/private.ts",
            "src/nested/public.ts",
            "build/out.js",
            "build/sub/never.js",
            ".git/objects/pack",
            "node_modules/pkg/index.js",
        ];
        for (const rel of files) {
            await mkdir(dirname(join(root, rel)), { recursive: true });
            await writeFile(join(root, rel), rel);
        }

        const scanned: string[] = [];
        for await (const entry of PathGlob.iterate("**", root, root, { respectIgnore: true })) {
            scanned.push(entry);
        }
        assert.deepEqual(
            scanned.toSorted(),
            [
                ".",
                "src",
                "src/keep.log",
                "src/loop-up",
                "src/nested",
                "src/nested/keep.log",
                "src/nested/public.ts",
                "src/only-root.tmp",
            ],
            "hierarchical .ignore filters literals, anchored/unanchored globs, pruned directories, .git, node_modules, and symlink loops while honoring nested ! re-inclusions",
        );

        // Explicit staticDir inside a pruned directory inspects that directory while honoring rules beneath it:
        const explicitBuild: string[] = [];
        for await (const entry of PathGlob.iterate("build/**", root, join(root, "build"), { respectIgnore: true })) {
            explicitBuild.push(entry);
        }
        assert.ok(explicitBuild.includes("build/out.js"));
        assert.ok(explicitBuild.includes("build/sub/never.js"));

        const loaded = await PathGlob.loadIgnoreAncestors(root, [
            "#literal-hash.txt",
            "!literal-bang.txt",
            "trailing-space.txt ",
            "src/keep.log",
            "src/nested/private.ts",
            "build/sub/never.js",
        ]);
        assert.deepEqual(PathGlob.evaluateIgnoreSync("#literal-hash.txt", false, loaded), {
            ignored: true,
            source: { file: ".ignore", line: 2 },
        });
        assert.deepEqual(PathGlob.evaluateIgnoreSync("!literal-bang.txt", false, loaded), {
            ignored: true,
            source: { file: ".ignore", line: 3 },
        });
        assert.deepEqual(PathGlob.evaluateIgnoreSync("trailing-space.txt ", false, loaded), {
            ignored: true,
            source: { file: ".ignore", line: 4 },
        });
        assert.deepEqual(PathGlob.evaluateIgnoreSync("src/keep.log", false, loaded), {
            ignored: false,
            source: { file: "src/.ignore", line: 1 },
        });
        assert.deepEqual(PathGlob.evaluateIgnoreSync("src/nested/private.ts", false, loaded), {
            ignored: true,
            source: { file: "src/.ignore", line: 2 },
        });
        assert.deepEqual(PathGlob.evaluateIgnoreSync("build/sub/never.js", false, loaded), {
            ignored: true,
            source: { file: ".ignore", line: 8 },
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
