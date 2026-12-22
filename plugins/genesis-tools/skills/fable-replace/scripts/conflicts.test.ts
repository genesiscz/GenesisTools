import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type ConflictChoice, listConflicts, resolveConflicts } from "./conflicts";
import { run } from "./sweep-many-files";
import type { FileEdit } from "./types";

// listConflicts and resolveConflicts on real repositories: merge, rebase, cherry-pick, revert and stash pop. The
// listing comes from the three git stages; resolving plans FileEdits that the engine writes, so git add stays with the
// caller. The tests build each conflict with git itself, so the markers are the ones git really writes.

// Most cases run a dozen git processes; a loaded machine needs more than the default five seconds.
setDefaultTimeout(60_000);

const ENV_KEYS = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"];
const saved = new Map<string, string | undefined>();
let root = "";
let count = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "conflicts test-"));
    for (const key of ENV_KEYS) {
        saved.set(key, process.env[key]);
        delete process.env[key];
    }

    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_SYSTEM = "/dev/null";
});

afterAll(() => {
    for (const [key, value] of saved) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    fs.rmSync(root, { recursive: true, force: true });
});

interface Repo {
    dir: string;
    git: (...args: string[]) => number;
    put: (rel: string, content: string | Buffer) => void;
    read: (rel: string) => string;
    commit: (message: string) => void;
}

const repo = (): Repo => {
    count += 1;
    const dir = path.join(root, `repo čeština ${count}`);
    fs.mkdirSync(dir);
    const git = (...args: string[]): number => {
        const done = spawnSync("git", ["-c", "user.name=Alice", "-c", "user.email=alice@example.com", ...args], {
            cwd: dir,
            env: process.env,
            encoding: "utf8",
        });
        return done.status ?? -1;
    };
    const put = (rel: string, content: string | Buffer): void => {
        fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, rel), content);
    };
    const read = (rel: string): string => fs.readFileSync(path.join(dir, rel), "utf8");
    const commit = (message: string): void => {
        git("add", "-A");
        expect(git("commit", "-q", "-m", message)).toBe(0);
    };
    git("init", "-q", "-b", "main");
    return { dir, git, put, read, commit };
};

type Contents = Record<string, string | Buffer | null>;

const apply = (r: Repo, files: Contents): void => {
    for (const [rel, content] of Object.entries(files)) {
        if (content === null) {
            fs.unlinkSync(path.join(r.dir, rel));
        } else {
            r.put(rel, content);
        }
    }
};

/** A base commit on main, "theirs" on branch feature, "ours" on main; then feature is merged into main. */
const merged = ({
    base,
    ours,
    theirs,
    setup,
}: {
    base: Contents;
    ours: Contents;
    theirs: Contents;
    setup?: (r: Repo) => void;
}): Repo => {
    const r = repo();
    setup?.(r);
    apply(r, base);
    r.commit("base");
    r.git("checkout", "-q", "-b", "feature");
    apply(r, theirs);
    r.commit("theirs change");
    r.git("checkout", "-q", "main");
    apply(r, ours);
    r.commit("ours change");
    expect(r.git("merge", "feature")).not.toBe(0);
    return r;
};

const write = async (dir: string, edits: FileEdit[]): Promise<void> => {
    const report = await run({ edits, cwd: dir, backupDir: path.join(root, `backup-${++count}`) });
    expect(report.ok).toBe(true);
};

const lines = (...l: string[]): string => l.map((x) => `${x}\n`).join("");
const BASE = lines("const a = 1;", "const b = 2;", "const c = 3;");
const OURS = lines("const a = 1;", "const b = 20;", "const c = 3;");
const THEIRS = lines("const a = 1;", "const b = 200;", "const c = 3;");

describe("listing", () => {
    test("a merge with an edit-edit block: kind, line, diffs against the base, named sides", () => {
        const r = merged({ base: { "a.ts": BASE }, ours: { "a.ts": OURS }, theirs: { "a.ts": THEIRS } });
        const list = listConflicts({ cwd: r.dir });
        expect(list.operation).toBe("merge");
        expect(list.ours).toContain("main");
        expect(list.theirs).toContain("feature");
        expect(list.files).toEqual([]);
        expect(list.conflicts).toHaveLength(1);
        const [c] = list.conflicts;
        expect(c.id).toMatch(/^c1-[0-9a-f]{4}$/);
        expect([c.file, c.line, c.kind]).toEqual(["a.ts", 2, "edit-edit"]);
        expect(c.ours).toContain("- const b = 2;");
        expect(c.ours).toContain("+ const b = 20;");
        expect(c.theirs).toContain("+ const b = 200;");
        expect(c.base).toBeNull();
        expect(listConflicts({ cwd: r.dir }).conflicts[0].id).toBe(c.id);
    });

    test("both-insert has an empty base, delete-edit is named, and ids count across files", () => {
        const r = merged({
            base: { "a.txt": lines("top", "end"), "b.txt": lines("top", "old", "end") },
            ours: { "a.txt": lines("top", "mine", "end"), "b.txt": lines("top", "end") },
            theirs: { "a.txt": lines("top", "yours", "end"), "b.txt": lines("top", "old changed", "end") },
        });
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts.map((c) => [c.file, c.kind])).toEqual([
            ["a.txt", "both-insert"],
            ["b.txt", "delete-edit"],
        ]);
        expect(list.conflicts[0].base).toBe("");
        expect(list.conflicts[0].ours).toBe("mine");
        expect(list.conflicts.map((c) => c.id.split("-")[0])).toEqual(["c1", "c2"]);
    });

    test("a file added on both sides is a both-insert", () => {
        const r = merged({ base: { "k.txt": "k\n" }, ours: { "new.txt": "mine\n" }, theirs: { "new.txt": "yours\n" } });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect([c.file, c.kind, c.ours, c.theirs]).toEqual(["new.txt", "both-insert", "mine", "yours"]);
    });

    test("inside names the enclosing declaration", () => {
        const fn = (v: string): string => lines("export function total(x: number) {", `    return x ${v};`, "}");
        const r = merged({ base: { "a.ts": fn("+ 0") }, ours: { "a.ts": fn("+ 1") }, theirs: { "a.ts": fn("+ 2") } });
        expect(listConflicts({ cwd: r.dir }).conflicts[0].inside).toBe("function total");
    });

    test("a block over 60 lines is cut in the middle with a count", () => {
        const many = (p: string): string => lines("top", ...Array.from({ length: 100 }, (_, i) => p + i), "end");
        const r = merged({
            base: { "a.txt": lines("top", "end") },
            ours: { "a.txt": many("o") },
            theirs: { "a.txt": many("t") },
        });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        const shown = c.ours.split("\n");
        expect(shown.length).toBeLessThan(62);
        expect(c.ours).toContain("40 lines cut");
        expect([shown[0], shown.at(-1)]).toEqual(["o0", "o99"]);

        const [whole] = listConflicts({ cwd: r.dir, only: [c.id] }).conflicts;
        expect(whole.ours.split("\n")).toHaveLength(100);
        expect(whole.id).toBe(c.id);
        expect(() => listConflicts({ cwd: r.dir, only: ["c9-0000"] })).toThrow(
            `no open conflict c9-0000; open: ${c.id}`
        );
    });

    test("a cwd below the root: paths are relative to it, and the whole repository is listed", () => {
        const r = merged({
            base: { "sub dir/a.txt": "x\n", "b.txt": "x\n" },
            ours: { "sub dir/a.txt": "o\n", "b.txt": "o\n" },
            theirs: { "sub dir/a.txt": "t\n", "b.txt": "t\n" },
        });
        const list = listConflicts({ cwd: path.join(r.dir, "sub dir") });
        expect(list.conflicts.map((c) => c.file).sort()).toEqual([path.join("..", "b.txt"), "a.txt"]);
    });

    test("delete on one side, binary, lockfile and generated files have no blocks, only a reason", () => {
        const bin = (n: number): Buffer => Buffer.from([0, 1, n, 0]);
        const gen = (v: string): string => lines("// @generated", `export const v = ${v};`);
        const r = merged({
            base: { "gone.txt": "x\n", "bun.lock": "a\n", "g.ts": gen("0"), "i.bin": bin(1) },
            ours: { "gone.txt": null, "bun.lock": "o\n", "g.ts": gen("1"), "i.bin": bin(2) },
            theirs: { "gone.txt": "changed\n", "bun.lock": "t\n", "g.ts": gen("2"), "i.bin": bin(3) },
        });
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        const why = new Map(list.files.map((f) => [f.file, f.reason]));
        expect(why.get("gone.txt")).toContain("deleted by ours");
        expect(why.get("gone.txt")).toContain("git rm");
        expect(why.get("bun.lock")).toContain("lockfile");
        expect(why.get("g.ts")).toContain("generated");
        expect(why.get("i.bin")).toContain("binary");
    });

    test("a mode change on both sides is a file entry", () => {
        const r = repo();
        r.put("s.sh", "echo 0\n");
        r.commit("base");
        r.git("checkout", "-q", "-b", "feature");
        r.put("s.sh", "echo 1\n");
        r.commit("theirs");
        r.git("checkout", "-q", "main");
        fs.rmSync(path.join(r.dir, "s.sh"));
        fs.symlinkSync("elsewhere", path.join(r.dir, "s.sh"));
        r.commit("ours");
        r.git("merge", "feature");
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files.length).toBeGreaterThan(0);
    });

    test("two links with different targets are a link entry, not a missing file", () => {
        const r = repo();
        r.put("k.txt", "k\n");
        r.commit("base");
        r.git("checkout", "-q", "-b", "feature");
        fs.symlinkSync("nowhere-t", path.join(r.dir, "l"));
        r.commit("theirs");
        r.git("checkout", "-q", "main");
        fs.symlinkSync("nowhere-o", path.join(r.dir, "l"));
        r.commit("ours");
        r.git("merge", "feature");
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("symbolic link");
    });

    test("two different modes on an added file are a file entry", () => {
        const r = repo();
        r.put("k.txt", "k\n");
        r.commit("base");
        r.git("checkout", "-q", "-b", "feature");
        r.put("s.sh", "echo t\n");
        fs.chmodSync(path.join(r.dir, "s.sh"), 0o755);
        r.commit("theirs");
        r.git("checkout", "-q", "main");
        r.put("s.sh", "echo o\n");
        r.commit("ours");
        r.git("merge", "feature");
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("modes");
    });

    test("conflicts that git splits around shared lines are each listed and resolved alone", async () => {
        const file = (a: string, b: string): string => lines("s", "{", a, "}", "", "{", b, "}", "e");
        const r = merged({
            base: { "a.txt": file("1", "2") },
            ours: { "a.txt": file("o1", "o2") },
            theirs: { "a.txt": file("t1", "t2") },
        });
        const list = listConflicts({ cwd: r.dir });
        expect(list.files).toEqual([]);
        const resolve: Record<string, "ours" | "theirs"> = {};
        list.conflicts.forEach((c, i) => {
            resolve[c.id] = i === 0 ? "ours" : "theirs";
        });
        await write(r.dir, resolveConflicts({ cwd: r.dir, resolve }).edits);
        expect(r.read("a.txt")).toBe(list.conflicts.length === 2 ? file("o1", "t2") : file("o1", "o2"));
    });

    test("a file that git merged without markers is never called resolved", () => {
        const r = merged({
            base: { "a.txt": "x\n" },
            ours: { "a.txt": "o\n" },
            theirs: { "a.txt": "t\n" },
            setup: (x) => {
                x.put(".gitattributes", "a.txt -merge\n");
            },
        });
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("ours");
        expect(list.files[0].reason).toContain("git add");
    });

    test("an unmerged file that is missing from disk is named", () => {
        const r = merged({ base: { "a.txt": "x\n" }, ours: { "a.txt": "o\n" }, theirs: { "a.txt": "t\n" } });
        fs.unlinkSync(path.join(r.dir, "a.txt"));
        expect(listConflicts({ cwd: r.dir }).files[0].reason).toContain("missing");
    });

    test("no unmerged path: nothing listed, and no operation in a clean repository", () => {
        const r = repo();
        r.put("a.txt", "x\n");
        r.commit("base");
        expect(listConflicts({ cwd: r.dir })).toMatchObject({ operation: null, conflicts: [], files: [] });
    });

    test("a folder that is no git repository is an error, never an empty list", () => {
        const plain = fs.mkdtempSync(path.join(root, "plain-"));
        expect(() => listConflicts({ cwd: plain })).toThrow("not a git repository");
        expect(() => resolveConflicts({ cwd: plain, resolve: {} })).toThrow("not a git repository");
    });

    test("a missing git binary is an error, never an empty list", () => {
        const r = merged({ base: { "a.txt": "x\n" }, ours: { "a.txt": "o\n" }, theirs: { "a.txt": "t\n" } });
        const before = process.env.PATH;
        process.env.PATH = path.join(root, "nothing");
        try {
            expect(() => listConflicts({ cwd: r.dir })).toThrow("git");
        } finally {
            process.env.PATH = before;
        }
    });
});

describe("the working file decides what is open", () => {
    const two = (a: string, b: string): string => lines("s", a, "m1", "m2", "m3", "m4", "m5", b, "e");

    test("a block answered by hand is not listed, and the other keeps its own place", () => {
        const r = merged({
            base: { "a.txt": two("1", "2") },
            ours: { "a.txt": two("o1", "o2") },
            theirs: { "a.txt": two("t1", "t2") },
        });
        expect(listConflicts({ cwd: r.dir }).conflicts).toHaveLength(2);
        r.put("a.txt", r.read("a.txt").replace(/<<<<<<<[^\n]*\no1\n=======\nt1\n>>>>>>>[^\n]*\n/, "by hand\n"));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts.map((c) => [c.ours.includes("o2"), c.line])).toEqual([[true, 8]]);
        expect(list.files).toEqual([]);
    });

    test("an edit inside the markers is not listed and not overwritten", () => {
        const r = merged({ base: { "a.txt": BASE }, ours: { "a.txt": OURS }, theirs: { "a.txt": THEIRS } });
        r.put("a.txt", r.read("a.txt").replace("const b = 20;\n", "const b = 21; // mine\n"));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("line 2");
    });

    test("a whole side deleted inside the markers is noticed", () => {
        const r = merged({ base: { "a.txt": BASE }, ours: { "a.txt": OURS }, theirs: { "a.txt": THEIRS } });
        r.put("a.txt", r.read("a.txt").replace("const b = 20;\n", ""));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files).toHaveLength(1);
    });

    test("a line removed from one side inside the markers is noticed", () => {
        const many = (p: string): string => lines("top", `${p}1`, `${p}2`, "end");
        const r = merged({
            base: { "a.txt": many("b") },
            ours: { "a.txt": many("o") },
            theirs: { "a.txt": many("t") },
        });
        r.put("a.txt", r.read("a.txt").replace("o1\n", ""));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files).toHaveLength(1);
    });

    test("an unclosed block puts the whole file aside", () => {
        const r = merged({ base: { "a.txt": BASE }, ours: { "a.txt": OURS }, theirs: { "a.txt": THEIRS } });
        r.put("a.txt", r.read("a.txt").replace(/>>>>>>>[^\n]*\n/, ""));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("line 2");
    });

    test("an edit outside the markers survives the resolve", async () => {
        const r = merged({ base: { "a.txt": BASE }, ours: { "a.txt": OURS }, theirs: { "a.txt": THEIRS } });
        r.put("a.txt", `// note\n${r.read("a.txt")}`);
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        await write(r.dir, resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "theirs" } }).edits);
        expect(r.read("a.txt")).toBe(`// note\n${THEIRS}`);
    });
});

describe("a block that was edited by hand stays closed", () => {
    const two = (a: string, b: string): string => lines("s", a, "m1", "m2", "m3", "m4", "m5", b, "e");
    const twoBlocks = (): Repo =>
        merged({
            base: { "a.txt": two("1", "2") },
            ours: { "a.txt": two("o1", "o2") },
            theirs: { "a.txt": two("t1", "t2") },
        });

    test("a side copied from another block is not accepted because each line is somewhere in its stage", () => {
        const r = twoBlocks();
        r.put("a.txt", r.read("a.txt").replace("o1\n", "o2\n"));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts.map((c) => c.theirs.includes("t2"))).toEqual([true]);
        expect(list.files[0]?.reason).toContain("does not match the git stages");

        const block = (side: string): string => lines("{", side, "}", "gap1", "gap2", "gap3", "gap4");
        const file = (a: string, b: string): string => block(a) + block(b);
        const same = merged({
            base: { "a.txt": file("1", "2") },
            ours: { "a.txt": file("o1", "o2") },
            theirs: { "a.txt": file("t1", "t2") },
        });
        same.put("a.txt", same.read("a.txt").replace("o1\n", "o2\n"));
        expect(listConflicts({ cwd: same.dir }).conflicts.map((c) => c.theirs.includes("t2"))).toEqual([true]);
    });

    test("an edit of the diff3 base alone closes the block, and an untouched one stays open", () => {
        const diff3 = (): Repo =>
            merged({
                base: { "a.txt": "a\nb\nc\n" },
                ours: { "a.txt": "a\no\nc\n" },
                theirs: { "a.txt": "a\nt\nc\n" },
                setup: (r) => {
                    r.git("config", "merge.conflictStyle", "diff3");
                },
            });
        expect(listConflicts({ cwd: diff3().dir }).conflicts).toHaveLength(1);
        for (const written of ["B, edited\n", ""]) {
            const r = diff3();
            r.put("a.txt", r.read("a.txt").replace("\nb\n=", `\n${written}=`));
            expect(listConflicts({ cwd: r.dir }).conflicts).toEqual([]);
        }
    });

    test("a repeated answer for one of two equal blocks is refused, not given to the other", async () => {
        const r = merged({
            base: { "a.txt": two("x", "x") },
            ours: { "a.txt": two("o", "o") },
            theirs: { "a.txt": two("t", "t") },
        });
        const [first] = listConflicts({ cwd: r.dir }).conflicts;
        const answer = { [first.id]: "ours" as const };
        await write(r.dir, resolveConflicts({ cwd: r.dir, resolve: answer }).edits);
        expect(() => resolveConflicts({ cwd: r.dir, resolve: answer })).toThrow("no open conflict");
    });
});

describe("resolving", () => {
    const one = (ours = OURS, theirs = THEIRS): Repo =>
        merged({ base: { "a.ts": BASE }, ours: { "a.ts": ours }, theirs: { "a.ts": theirs } });

    test("a choice that leaves code that does not parse is refused, although the file with markers never parsed", async () => {
        const r = one();
        const before = r.read("a.ts");
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        const { edits } = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours-then-theirs" } });
        const refused = await run({ edits, cwd: r.dir }).catch((err) => err);
        expect(refused.report.files[0].postConditionFailures[0]).toContain("already been declared");
        expect(r.read("a.ts")).toBe(before);
    });

    test("each choice writes exactly its lines, and nothing is staged", async () => {
        const wanted: [Parameters<typeof resolveConflicts>[0]["resolve"][string], string][] = [
            ["ours", OURS],
            ["theirs", THEIRS],
            ["ours-then-theirs", lines("const a = 1;", "const b = 20;", "const b = 200;", "const c = 3;")],
            ["theirs-then-ours", lines("const a = 1;", "const b = 200;", "const b = 20;", "const c = 3;")],
            [{ text: "const b = 7;" }, lines("const a = 1;", "const b = 7;", "const c = 3;")],
            [{ text: "" }, lines("const a = 1;", "const c = 3;")],
        ];
        for (const [choice, expected] of wanted) {
            const r = merged({ base: { "a.txt": BASE }, ours: { "a.txt": OURS }, theirs: { "a.txt": THEIRS } });
            const [c] = listConflicts({ cwd: r.dir }).conflicts;
            const plan = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: choice } });
            expect(plan.open).toEqual([]);
            await write(r.dir, plan.edits);
            expect(r.read("a.txt")).toBe(expected);
            expect(r.git("diff", "--name-only", "--diff-filter=U", "--exit-code")).not.toBe(0);
        }
    });

    // git puts the last lines of both added tests under the block, once.
    const added = (...names: string[]): string =>
        lines(
            'describe("all", () => {',
            '    test("first", () => {',
            "        one();",
            "    });",
            ...names.flatMap((name) => [
                "",
                `    test("${name} {[(", () => {`,
                `        // ${name}: }}`,
                `        ${name}();`,
                "    });",
            ]),
            "});"
        );

    test("two added functions that share their closing lines both get them", async () => {
        const r = merged({
            base: { "a.test.ts": added() },
            ours: { "a.test.ts": added("ours") },
            theirs: { "a.test.ts": added("theirs") },
        });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect(c.kind).toBe("both-insert");
        expect(c.ours.split("\n").at(-1)).toBe("        ours();");

        const plan = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours-then-theirs" } });
        expect(plan.joined).toEqual([{ id: c.id, lines: ["    });"] }]);
        await write(r.dir, plan.edits);
        expect(r.read("a.test.ts")).toBe(added("ours", "theirs"));
    });

    test("lines go between two sides only when they close what both sides open", () => {
        const joinedOf = ({ file, base, ours, theirs }: Record<"file" | "base" | "ours" | "theirs", string>) => {
            const r = merged({ base: { [file]: base }, ours: { [file]: ours }, theirs: { [file]: theirs } });
            const [c] = listConflicts({ cwd: r.dir }).conflicts;
            return resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours-then-theirs" } }).joined;
        };
        // Whole statements, a file that is no code, and one side that opens more than the other.
        expect(
            joinedOf({
                file: "a.ts",
                base: lines("a();", "z();"),
                ours: lines("a();", "o();", "z();"),
                theirs: lines("a();", "t();", "z();"),
            })
        ).toEqual([]);
        expect(joinedOf({ file: "a.txt", base: added(), ours: added("ours"), theirs: added("theirs") })).toEqual([]);
        expect(
            joinedOf({
                file: "a.ts",
                base: lines("a();", "});"),
                ours: lines("a();", "o(() => {", "  x();", "});"),
                theirs: lines("a();", "t(() => { if (y) {", "  x();", "});"),
            })
        ).toEqual([]);
    });

    test("lost names every dropped line of a side", () => {
        const r = one();
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect(resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours" } }).lost).toEqual([
            { id: c.id, side: "theirs", lines: ["const b = 200;"] },
        ]);
        expect(resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours-then-theirs" } }).lost).toEqual([]);
        expect(resolveConflicts({ cwd: r.dir, resolve: { [c.id]: { text: "const b = 7;" } } }).lost).toEqual([
            { id: c.id, side: "ours", lines: ["const b = 20;"] },
            { id: c.id, side: "theirs", lines: ["const b = 200;"] },
        ]);
    });

    test("an unanswered block stays open while the answered one is written", async () => {
        const two = (a: string, b: string): string => lines("s", a, "m1", "m2", "m3", "m4", "m5", b, "e");
        const r = merged({
            base: { "a.txt": two("1", "2") },
            ours: { "a.txt": two("o1", "o2") },
            theirs: { "a.txt": two("t1", "t2") },
        });
        const [first, second] = listConflicts({ cwd: r.dir }).conflicts;
        const plan = resolveConflicts({ cwd: r.dir, resolve: { [second.id]: "theirs" } });
        expect(plan.open).toEqual([first.id]);
        await write(r.dir, plan.edits);
        const after = listConflicts({ cwd: r.dir }).conflicts;
        expect(after.map((c) => c.id)).toEqual([first.id]);
        expect(r.read("a.txt")).toContain("t2\ne\n");
    });

    test("a stale or invented id and a bad choice are refused with the open ids", () => {
        const r = one();
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect(() => resolveConflicts({ cwd: r.dir, resolve: { "c9-ffff": "ours" } })).toThrow(c.id);
        const bad: unknown = "both";
        expect(() => resolveConflicts({ cwd: r.dir, resolve: { [c.id]: bad as "ours" } })).toThrow("both");
    });

    test("a file that changed after the plan is a miss, not an overwrite", async () => {
        const r = one();
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        const plan = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours" } });
        r.put("a.ts", `${r.read("a.ts")}later\n`);
        const miss = run({ edits: plan.edits, cwd: r.dir, throwOnFailure: true, backupDir: path.join(root, "b-miss") });
        await expect(miss).rejects.toThrow();
        expect(r.read("a.ts")).toContain("later");
    });

    test("delete-edit: taking the deleting side removes the lines", async () => {
        const r = merged({
            base: { "b.txt": lines("top", "old", "end") },
            ours: { "b.txt": lines("top", "end") },
            theirs: { "b.txt": lines("top", "new", "end") },
        });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        const plan = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours" } });
        await write(r.dir, plan.edits);
        expect(r.read("b.txt")).toBe(lines("top", "end"));
        expect(plan.lost).toEqual([{ id: c.id, side: "theirs", lines: ["new"] }]);
    });
});

describe("bytes stay as they are", () => {
    const check = async ({
        base,
        ours,
        theirs,
        choice,
        expected,
        setup,
    }: {
        base: string;
        ours: string;
        theirs: string;
        choice: ConflictChoice;
        expected: string;
        setup?: (r: Repo) => void;
    }): Promise<void> => {
        const r = merged({ base: { "a.txt": base }, ours: { "a.txt": ours }, theirs: { "a.txt": theirs }, setup });
        const list = listConflicts({ cwd: r.dir });
        expect(list.files).toEqual([]);
        expect(list.conflicts).toHaveLength(1);
        const plan = resolveConflicts({ cwd: r.dir, resolve: { [list.conflicts[0].id]: choice } });
        await write(r.dir, plan.edits);
        expect(r.read("a.txt")).toBe(expected);
    };

    test("CRLF", async () => {
        await check({
            base: "a\r\nb\r\nc\r\n",
            ours: "a\r\no\r\nc\r\n",
            theirs: "a\r\nt\r\nc\r\n",
            choice: "theirs",
            expected: "a\r\nt\r\nc\r\n",
        });
        await check({
            base: "a\r\nb\r\nc\r\n",
            ours: "a\r\no\r\nc\r\n",
            theirs: "a\r\nt\r\nc\r\n",
            choice: { text: "x\ny" },
            expected: "a\r\nx\r\ny\r\nc\r\n",
        });
    });

    test("no final newline on the sides", async () => {
        await check({ base: "a\nb", ours: "a\no", theirs: "a\nt", choice: "ours", expected: "a\no" });
        await check({ base: "a\nb", ours: "a\no", theirs: "a\nt", choice: "ours-then-theirs", expected: "a\no\nt" });
        await check({ base: "a\nb", ours: "a\no", theirs: "a\nt", choice: { text: "z" }, expected: "a\nz" });
        await check({ base: "a\r\nb", ours: "a\r\no", theirs: "a\r\nt", choice: "theirs", expected: "a\r\nt" });
        await check({ base: "a\nb", ours: "a", theirs: "a\nt", choice: "ours", expected: "a" });
    });

    test("a BOM on the first line", async () => {
        const bom = "\uFEFF";
        await check({
            base: `${bom}b\nz\n`,
            ours: `${bom}o\nz\n`,
            theirs: `${bom}t\nz\n`,
            choice: "theirs",
            expected: `${bom}t\nz\n`,
        });
        await check({
            base: `${bom}b\nz\n`,
            ours: `${bom}o\nz\n`,
            theirs: `${bom}t\nz\n`,
            choice: "ours-then-theirs",
            expected: `${bom}o\nt\nz\n`,
        });
        await check({
            base: `${bom}b\nz\n`,
            ours: `${bom}o\nz\n`,
            theirs: `${bom}t\nz\n`,
            choice: { text: "w" },
            expected: `${bom}w\nz\n`,
        });
    });

    test("a U+FEFF inside the first line is content and stays", async () => {
        const inner = "o\uFEFFo\nz\n";
        await check({ base: "b\nz\n", ours: inner, theirs: "t\nz\n", choice: "ours", expected: inner });
    });

    test("a file with ======= and <<<<<<< in its own text", async () => {
        const doc = (v: string): string =>
            lines("Title", "=======", "<<<<<<< HEAD", "keep", v, "=======", "tail", ">>>>>>> x", "end");
        const conflicted = (v: string): string => lines("Title", "=======", v, "=======", "end");
        await check({
            base: conflicted("b"),
            ours: conflicted("o"),
            theirs: conflicted("t"),
            choice: "theirs",
            expected: conflicted("t"),
        });
        await check({ base: doc("b"), ours: doc("o"), theirs: doc("t"), choice: "ours", expected: doc("o") });
    });

    test("conflict-marker-size from the attributes", async () => {
        await check({
            base: "a\nb\n",
            ours: "a\no\n",
            theirs: "a\nt\n",
            choice: "theirs",
            expected: "a\nt\n",
            setup: (r) => {
                r.put(".gitattributes", "*.txt conflict-marker-size=12\n");
            },
        });
    });

    test("diff3 style markers in the working file", async () => {
        await check({
            base: "a\nb\nc\n",
            ours: "a\no\nc\n",
            theirs: "a\nt\nc\n",
            choice: "ours",
            expected: "a\no\nc\n",
            setup: (r) => {
                r.git("config", "merge.conflictStyle", "diff3");
            },
        });
        await check({
            base: "a\nb\nc\n",
            ours: "a\no\nc\n",
            theirs: "a\nt\nc\n",
            choice: "theirs",
            expected: "a\nt\nc\n",
            setup: (r) => {
                r.git("config", "merge.conflictStyle", "zdiff3");
            },
        });
    });

    test("an emptied file, and a side that is an empty file", async () => {
        const r = merged({ base: { "a.txt": "b\n" }, ours: { "a.txt": "" }, theirs: { "a.txt": "t\n" } });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect(c.kind).toBe("delete-edit");
        await write(r.dir, resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours" } }).edits);
        expect(r.read("a.txt")).toBe("");
    });
});

describe("other operations", () => {
    const branches = (): Repo => {
        const r = repo();
        r.put("a.ts", BASE);
        r.commit("base");
        r.git("checkout", "-q", "-b", "feature");
        r.put("a.ts", THEIRS);
        r.commit("feature change");
        r.git("checkout", "-q", "main");
        r.put("a.ts", OURS);
        r.commit("main change");
        return r;
    };

    const finish = async (r: Repo, expected: string): Promise<void> => {
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toHaveLength(1);
        await write(r.dir, resolveConflicts({ cwd: r.dir, resolve: { [list.conflicts[0].id]: "theirs" } }).edits);
        expect(r.read("a.ts")).toBe(expected);
    };

    test("rebase: ours is the branch you rebase onto, theirs is your commit", async () => {
        const r = branches();
        r.git("checkout", "-q", "feature");
        expect(r.git("rebase", "main")).not.toBe(0);
        const list = listConflicts({ cwd: r.dir });
        expect(list.operation).toBe("rebase");
        expect(list.ours).toContain("rebase onto");
        expect(list.ours).toContain("main change");
        expect(list.theirs).toContain("feature change");
        await finish(r, THEIRS);
    });

    test("rebase with the apply backend", () => {
        const r = branches();
        r.git("checkout", "-q", "feature");
        expect(r.git("rebase", "--apply", "main")).not.toBe(0);
        expect(listConflicts({ cwd: r.dir }).operation).toBe("rebase");
    });

    test("cherry-pick", async () => {
        const r = branches();
        expect(r.git("cherry-pick", "feature")).not.toBe(0);
        const list = listConflicts({ cwd: r.dir });
        expect(list.operation).toBe("cherry-pick");
        expect(list.theirs).toContain("feature change");
        await finish(r, THEIRS);
    });

    test("revert", () => {
        const r = branches();
        r.put("a.ts", lines("const a = 1;", "const b = 30;", "const c = 3;"));
        r.commit("later");
        expect(r.git("revert", "--no-edit", "HEAD~1")).not.toBe(0);
        const list = listConflicts({ cwd: r.dir });
        expect(list.operation).toBe("revert");
        expect(list.theirs).toContain("main change");
    });

    test("stash pop", async () => {
        const r = repo();
        r.put("a.ts", BASE);
        r.commit("base");
        r.put("a.ts", THEIRS);
        r.git("stash");
        r.put("a.ts", OURS);
        r.commit("moved on");
        expect(r.git("stash", "pop")).not.toBe(0);
        const list = listConflicts({ cwd: r.dir });
        expect(list.operation).toBe("stash");
        expect(list.theirs).toContain("stash");
        await finish(r, THEIRS);
    });
});
