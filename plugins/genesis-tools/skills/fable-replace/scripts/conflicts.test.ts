import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { listConflicts, resolveConflicts } from "./conflicts";
import { run } from "./sweep-many-files";
import type { FileEdit } from "./types";

// listConflicts and resolveConflicts on real repositories: merge, rebase, cherry-pick, revert and stash pop. The
// listing comes from the three git stages; resolving plans FileEdits that the engine writes, so git add stays with the
// caller. The tests build each conflict with git itself, so the markers are the ones git really writes.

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
const merged = (base: Contents, ours: Contents, theirs: Contents, setup?: (r: Repo) => void): Repo => {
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
        const r = merged({ "a.ts": BASE }, { "a.ts": OURS }, { "a.ts": THEIRS });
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
        const r = merged(
            { "a.txt": lines("top", "end"), "b.txt": lines("top", "old", "end") },
            { "a.txt": lines("top", "mine", "end"), "b.txt": lines("top", "end") },
            { "a.txt": lines("top", "yours", "end"), "b.txt": lines("top", "old changed", "end") }
        );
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
        const r = merged({ "k.txt": "k\n" }, { "new.txt": "mine\n" }, { "new.txt": "yours\n" });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect([c.file, c.kind, c.ours, c.theirs]).toEqual(["new.txt", "both-insert", "mine", "yours"]);
    });

    test("inside names the enclosing declaration", () => {
        const fn = (v: string): string => lines("export function total(x: number) {", `    return x ${v};`, "}");
        const r = merged({ "a.ts": fn("+ 0") }, { "a.ts": fn("+ 1") }, { "a.ts": fn("+ 2") });
        expect(listConflicts({ cwd: r.dir }).conflicts[0].inside).toBe("function total");
    });

    test("a block over 60 lines is cut in the middle with a count", () => {
        const many = (p: string): string => lines("top", ...Array.from({ length: 100 }, (_, i) => p + i), "end");
        const r = merged({ "a.txt": lines("top", "end") }, { "a.txt": many("o") }, { "a.txt": many("t") });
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
        const r = merged(
            { "sub dir/a.txt": "x\n", "b.txt": "x\n" },
            { "sub dir/a.txt": "o\n", "b.txt": "o\n" },
            { "sub dir/a.txt": "t\n", "b.txt": "t\n" }
        );
        const list = listConflicts({ cwd: path.join(r.dir, "sub dir") });
        expect(list.conflicts.map((c) => c.file).sort()).toEqual([path.join("..", "b.txt"), "a.txt"]);
    });

    test("delete on one side, binary, lockfile and generated files have no blocks, only a reason", () => {
        const bin = (n: number): Buffer => Buffer.from([0, 1, n, 0]);
        const gen = (v: string): string => lines("// @generated", `export const v = ${v};`);
        const r = merged(
            { "gone.txt": "x\n", "bun.lock": "a\n", "g.ts": gen("0"), "i.bin": bin(1) },
            { "gone.txt": null, "bun.lock": "o\n", "g.ts": gen("1"), "i.bin": bin(2) },
            { "gone.txt": "changed\n", "bun.lock": "t\n", "g.ts": gen("2"), "i.bin": bin(3) }
        );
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
        const r = merged({ "a.txt": file("1", "2") }, { "a.txt": file("o1", "o2") }, { "a.txt": file("t1", "t2") });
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
        const r = merged({ "a.txt": "x\n" }, { "a.txt": "o\n" }, { "a.txt": "t\n" }, (x) => {
            x.put(".gitattributes", "a.txt -merge\n");
        });
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("ours");
        expect(list.files[0].reason).toContain("git add");
    });

    test("an unmerged file that is missing from disk is named", () => {
        const r = merged({ "a.txt": "x\n" }, { "a.txt": "o\n" }, { "a.txt": "t\n" });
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
        const r = merged({ "a.txt": "x\n" }, { "a.txt": "o\n" }, { "a.txt": "t\n" });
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
        const r = merged({ "a.txt": two("1", "2") }, { "a.txt": two("o1", "o2") }, { "a.txt": two("t1", "t2") });
        expect(listConflicts({ cwd: r.dir }).conflicts).toHaveLength(2);
        r.put("a.txt", r.read("a.txt").replace(/<<<<<<<[^\n]*\no1\n=======\nt1\n>>>>>>>[^\n]*\n/, "by hand\n"));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts.map((c) => [c.ours.includes("o2"), c.line])).toEqual([[true, 8]]);
        expect(list.files).toEqual([]);
    });

    test("an edit inside the markers is not listed and not overwritten", () => {
        const r = merged({ "a.txt": BASE }, { "a.txt": OURS }, { "a.txt": THEIRS });
        r.put("a.txt", r.read("a.txt").replace("const b = 20;\n", "const b = 21; // mine\n"));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("line 2");
    });

    test("a whole side deleted inside the markers is noticed", () => {
        const r = merged({ "a.txt": BASE }, { "a.txt": OURS }, { "a.txt": THEIRS });
        r.put("a.txt", r.read("a.txt").replace("const b = 20;\n", ""));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files).toHaveLength(1);
    });

    test("a line removed from one side inside the markers is noticed", () => {
        const many = (p: string): string => lines("top", `${p}1`, `${p}2`, "end");
        const r = merged({ "a.txt": many("b") }, { "a.txt": many("o") }, { "a.txt": many("t") });
        r.put("a.txt", r.read("a.txt").replace("o1\n", ""));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files).toHaveLength(1);
    });

    test("an unclosed block puts the whole file aside", () => {
        const r = merged({ "a.txt": BASE }, { "a.txt": OURS }, { "a.txt": THEIRS });
        r.put("a.txt", r.read("a.txt").replace(/>>>>>>>[^\n]*\n/, ""));
        const list = listConflicts({ cwd: r.dir });
        expect(list.conflicts).toEqual([]);
        expect(list.files[0].reason).toContain("line 2");
    });

    test("an edit outside the markers survives the resolve", async () => {
        const r = merged({ "a.txt": BASE }, { "a.txt": OURS }, { "a.txt": THEIRS });
        r.put("a.txt", `// note\n${r.read("a.txt")}`);
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        await write(r.dir, resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "theirs" } }).edits);
        expect(r.read("a.txt")).toBe(`// note\n${THEIRS}`);
    });
});

describe("resolving", () => {
    const one = (ours = OURS, theirs = THEIRS): Repo => merged({ "a.ts": BASE }, { "a.ts": ours }, { "a.ts": theirs });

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
            const r = merged({ "a.txt": BASE }, { "a.txt": OURS }, { "a.txt": THEIRS });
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
        const r = merged({ "a.test.ts": added() }, { "a.test.ts": added("ours") }, { "a.test.ts": added("theirs") });
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        expect(c.kind).toBe("both-insert");
        expect(c.ours.split("\n").at(-1)).toBe("        ours();");

        const plan = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours-then-theirs" } });
        expect(plan.joined).toEqual([{ id: c.id, lines: ["    });"] }]);
        await write(r.dir, plan.edits);
        expect(r.read("a.test.ts")).toBe(added("ours", "theirs"));
    });

    test("lines go between two sides only when they close what both sides open", () => {
        const joinedOf = (file: string, base: string, ours: string, theirs: string) => {
            const r = merged({ [file]: base }, { [file]: ours }, { [file]: theirs });
            const [c] = listConflicts({ cwd: r.dir }).conflicts;
            return resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours-then-theirs" } }).joined;
        };
        // Whole statements, a file that is no code, and one side that opens more than the other.
        expect(
            joinedOf("a.ts", lines("a();", "z();"), lines("a();", "o();", "z();"), lines("a();", "t();", "z();"))
        ).toEqual([]);
        expect(joinedOf("a.txt", added(), added("ours"), added("theirs"))).toEqual([]);
        expect(
            joinedOf(
                "a.ts",
                lines("a();", "});"),
                lines("a();", "o(() => {", "  x();", "});"),
                lines("a();", "t(() => { if (y) {", "  x();", "});")
            )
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
        const r = merged({ "a.txt": two("1", "2") }, { "a.txt": two("o1", "o2") }, { "a.txt": two("t1", "t2") });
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
        const r = merged(
            { "b.txt": lines("top", "old", "end") },
            { "b.txt": lines("top", "end") },
            { "b.txt": lines("top", "new", "end") }
        );
        const [c] = listConflicts({ cwd: r.dir }).conflicts;
        const plan = resolveConflicts({ cwd: r.dir, resolve: { [c.id]: "ours" } });
        await write(r.dir, plan.edits);
        expect(r.read("b.txt")).toBe(lines("top", "end"));
        expect(plan.lost).toEqual([{ id: c.id, side: "theirs", lines: ["new"] }]);
    });
});

describe("bytes stay as they are", () => {
    const check = async (
        base: string,
        ours: string,
        theirs: string,
        choice: "ours" | "theirs" | "ours-then-theirs" | { text: string },
        expected: string,
        setup?: (r: Repo) => void
    ): Promise<void> => {
        const r = merged({ "a.txt": base }, { "a.txt": ours }, { "a.txt": theirs }, setup);
        const list = listConflicts({ cwd: r.dir });
        expect(list.files).toEqual([]);
        expect(list.conflicts).toHaveLength(1);
        const plan = resolveConflicts({ cwd: r.dir, resolve: { [list.conflicts[0].id]: choice } });
        await write(r.dir, plan.edits);
        expect(r.read("a.txt")).toBe(expected);
    };

    test("CRLF", async () => {
        await check("a\r\nb\r\nc\r\n", "a\r\no\r\nc\r\n", "a\r\nt\r\nc\r\n", "theirs", "a\r\nt\r\nc\r\n");
        await check("a\r\nb\r\nc\r\n", "a\r\no\r\nc\r\n", "a\r\nt\r\nc\r\n", { text: "x\ny" }, "a\r\nx\r\ny\r\nc\r\n");
    });

    test("no final newline on the sides", async () => {
        await check("a\nb", "a\no", "a\nt", "ours", "a\no");
        await check("a\nb", "a\no", "a\nt", "ours-then-theirs", "a\no\nt");
        await check("a\nb", "a\no", "a\nt", { text: "z" }, "a\nz");
        await check("a\r\nb", "a\r\no", "a\r\nt", "theirs", "a\r\nt");
        await check("a\nb", "a", "a\nt", "ours", "a");
    });

    test("a BOM on the first line", async () => {
        const bom = "\uFEFF";
        await check(`${bom}b\nz\n`, `${bom}o\nz\n`, `${bom}t\nz\n`, "theirs", `${bom}t\nz\n`);
        await check(`${bom}b\nz\n`, `${bom}o\nz\n`, `${bom}t\nz\n`, "ours-then-theirs", `${bom}o\nt\nz\n`);
        await check(`${bom}b\nz\n`, `${bom}o\nz\n`, `${bom}t\nz\n`, { text: "w" }, `${bom}w\nz\n`);
    });

    test("a file with ======= and <<<<<<< in its own text", async () => {
        const doc = (v: string): string =>
            lines("Title", "=======", "<<<<<<< HEAD", "keep", v, "=======", "tail", ">>>>>>> x", "end");
        const conflicted = (v: string): string => lines("Title", "=======", v, "=======", "end");
        await check(conflicted("b"), conflicted("o"), conflicted("t"), "theirs", conflicted("t"));
        await check(doc("b"), doc("o"), doc("t"), "ours", doc("o"));
    });

    test("conflict-marker-size from the attributes", async () => {
        await check("a\nb\n", "a\no\n", "a\nt\n", "theirs", "a\nt\n", (r) => {
            r.put(".gitattributes", "*.txt conflict-marker-size=12\n");
        });
    });

    test("diff3 style markers in the working file", async () => {
        await check("a\nb\nc\n", "a\no\nc\n", "a\nt\nc\n", "ours", "a\no\nc\n", (r) => {
            r.git("config", "merge.conflictStyle", "diff3");
        });
        await check("a\nb\nc\n", "a\no\nc\n", "a\nt\nc\n", "theirs", "a\nt\nc\n", (r) => {
            r.git("config", "merge.conflictStyle", "zdiff3");
        });
    });

    test("an emptied file, and a side that is an empty file", async () => {
        const r = merged({ "a.txt": "b\n" }, { "a.txt": "" }, { "a.txt": "t\n" });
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
