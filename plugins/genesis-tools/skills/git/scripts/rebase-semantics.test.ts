import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedGitEnv, TestRepo } from "@genesiscz/utils/git/test-repo";
import {
    matchUnit,
    resolveSpec,
    scanRefs,
    type TreeView,
    type Unit,
    withoutTrailingCommas,
} from "./rebase-semantics/adapters";
import { rootLockVersions } from "./rebase-semantics/ambient";
import type { Finding } from "./rebase-semantics/analyze";
import { factoryNames, keptInOrder } from "./rebase-semantics/forward";
import { commonDir } from "./rebase-semantics/git";
import { type Doc, type GateView, renderRows, renderText } from "./rebase-semantics/report";
import { loadLedger, releaseGuard, takeGuard, updateLedger, writeJson } from "./rebase-semantics/state";

const SCRIPT = join(import.meta.dir, "rebase-semantics.ts");
/** This checkout's own launcher: a CI runner has no `tools` on its PATH, and a Mac's one runs another checkout. */
const TOOLS = join(import.meta.dir, "..", "..", "..", "..", "..", "tools");

/** Each case builds a repository and runs the CLI two to five times as real processes. */
setDefaultTimeout(30_000);

type Files = Record<string, string | null>;

interface Fx {
    repo: TestRepo;
    O: string;
    B: string;
    T: string;
    M: string;
    R: string | null;
}

interface FindingJson {
    id: string;
    tier: number;
    class: string;
    kind: string | null;
    unit: string | null;
    path: string;
    movedTo: string[];
    sites: Array<{ path: string; line?: number }>;
    prints: { O: string | null; B: string | null; T: string | null; R: string | null };
    settledBy: string;
    causeLinks: string[];
    verdict: unknown;
    inheritedFrom: string | null;
}

interface DocJson {
    verdict: string;
    exit: number;
    tree: string;
    findings: FindingJson[];
    groups: Array<{ id: string; class: string; findings: string[] }>;
    gates: Array<{ id: string; paths: string[]; mandatory: boolean; placeholder: boolean }>;
    counts: { tier0: number; tier1: number; settled: number };
    line: string;
    watch: string[];
    route: { take: string };
    blind: { unparsed: string[]; nameOnly: number };
    refs: { O: string; B: string; T: string; M: string; R: string };
}

const repos: TestRepo[] = [];

// The cases run beside each other, so no case may remove the repositories of another one.
afterAll(() => {
    for (const r of repos.splice(0)) {
        r.cleanup();
    }
});

async function commitFiles(repo: TestRepo, files: Files, message: string): Promise<string> {
    for (const [file, content] of Object.entries(files)) {
        if (content === null) {
            await repo.git(["rm", "-q", "--", file]);
        } else {
            repo.write({ file, content });
        }
    }

    await repo.git(["add", "-A"]);
    await repo.git(["commit", "-q", "--allow-empty", "-m", message], { epoch: repo.tick() });

    return repo.sha();
}

/** O on master; T on `feat` from O; B on master; R on `result`: M with `r` written over it. */
async function build(spec: { o: Files; b: Files; t: Files; r?: Files; t2?: Files }): Promise<Fx> {
    const repo = await TestRepo.create();
    repos.push(repo);
    const O = await commitFiles(repo, spec.o, "O");
    await repo.git(["checkout", "-q", "-b", "feat"]);
    let T = await commitFiles(repo, spec.t, "T");

    if (spec.t2) {
        T = await commitFiles(repo, spec.t2, "T2");
    }

    await repo.git(["checkout", "-q", "master"]);
    const B = await commitFiles(repo, spec.b, "B");
    const M = (await repo.git(["merge-tree", "--write-tree", `--merge-base=${O}`, B, T], { allowFail: true }))
        .split("\n")[0]!
        .trim();
    let R: string | null = null;

    if (spec.r) {
        await repo.git(["checkout", "-q", "-b", "result", B]);
        await repo.git(["read-tree", "-u", "--reset", M]);
        R = await commitFiles(repo, spec.r, "R");
        await repo.git(["checkout", "-q", "master"]);
    }

    return { repo, O, B, T, M, R };
}

async function run(
    repo: TestRepo,
    args: string[],
    extraEnv: Record<string, string> = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const env: Record<string, string | undefined> = { ...isolatedGitEnv(), GT_SEMANTICS_TOOLS: TOOLS, ...extraEnv };
    delete env.GT_SEMANTICS_STATE_DIR;
    const proc = Bun.spawn([process.execPath, SCRIPT, ...args, "-C", repo.dir], {
        env,
        cwd: repo.dir,
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);

    return { exitCode, stdout, stderr };
}

async function doc(
    repo: TestRepo,
    args: string[],
    extraEnv: Record<string, string> = {}
): Promise<DocJson & { exitCode: number }> {
    const r = await run(repo, [...args, "--json"], extraEnv);

    if (!r.stdout.startsWith("{")) {
        throw new Error(`no JSON (exit ${r.exitCode}): ${r.stderr}`);
    }

    return { ...(JSON.parse(r.stdout) as DocJson), exitCode: r.exitCode };
}

const verifyArgs = (fx: Fx): string[] => [
    "verify",
    "--base",
    "master",
    "--branch",
    "feat",
    "--old",
    fx.T,
    "--result",
    "result",
];
const classes = (d: DocJson): string[] => d.findings.map((f) => `${f.class}:${f.path}`).sort();

const SRC = "export const a = 1;\nexport function f(): number {\n    return 2;\n}\n";

describe.concurrent("plan: a move with no overlap", () => {
    test("prints PASS, zero findings, exit 0", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "b.ts": `${SRC}// branch\n` },
        });
        const d = await doc(fx.repo, ["plan", "--base", "master", "--branch", "feat"]);

        expect(d.exitCode).toBe(0);
        expect(d.verdict).toBe("PASS");
        expect(d.findings).toEqual([]);
        expect(d.route.take).toBe("replay");
        const baseBlob = (await fx.repo.git(["rev-parse", "master:a.ts"])).trim();
        const parsed = readdirSync(join(fx.repo.dir, ".git", "gt-semantics", fx.B, "blobs"));

        expect(parsed.some((f) => f.startsWith(baseBlob))).toBe(false);
    });
});

describe.concurrent("3.A the file table on R", () => {
    test("the clean twin: R equals M prints no rows", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "b.ts": `${SRC}// branch\n` },
            r: {},
        });
        const d = await doc(fx.repo, verifyArgs(fx));

        expect(d.findings).toEqual([]);
        expect(d.verdict).toBe("REVIEW");
    });

    test("REVERT, LOST, INVENTED, and the base's new file missing", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC, "c.ts": SRC },
            b: { "a.ts": `${SRC}// base\n`, "new.ts": "export const n = 1;\n" },
            t: { "b.ts": `${SRC}// branch\n` },
            r: { "a.ts": SRC, "b.ts": SRC, "c.ts": `${SRC}// invented\n`, "new.ts": null },
        });
        const d = await doc(fx.repo, verifyArgs(fx));

        expect(classes(d)).toEqual(["INVENTED:c.ts", "LOST:b.ts", "REVERT:a.ts", "REVERT:new.ts"]);
        expect(d.findings.every((f) => f.tier === 0)).toBe(true);
        expect(d.exitCode).toBe(2);
        expect(d.verdict).toBe("FAIL");
    });

    test("the two exact-blob drops of a clean join are tier 0", async () => {
        const o = "line one here\nline two here\nline three here\nline four here\nline five here\n";
        const b = o.replace("line one here", "line one base");
        const t = o.replace("line five here", "line five branch");
        const fx = await build({
            o: { "j.ts": o, "k.ts": o },
            b: { "j.ts": b, "k.ts": b },
            t: { "j.ts": t, "k.ts": t },
            r: { "j.ts": t, "k.ts": b },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const byPath = new Map(d.findings.filter((f) => f.kind !== "unit").map((f) => [f.path, f]));

        expect(byPath.get("j.ts")?.class).toBe("REVERT");
        expect(byPath.get("k.ts")?.class).toBe("LOST");
    });

    test("a path where R equals M is never tier 0 (identical change, both deleted)", async () => {
        const fx = await build({
            o: { "same.ts": SRC, "gone.ts": SRC, "x.ts": SRC },
            b: { "same.ts": `${SRC}// same\n`, "gone.ts": null, "x.ts": `${SRC}// base\n` },
            t: { "same.ts": `${SRC}// same\n`, "gone.ts": null },
            r: {},
        });
        const d = await doc(fx.repo, verifyArgs(fx));

        expect(d.findings).toEqual([]);
    });

    test("the line rule: a deviation that re-adds a base-removed line is REVERT; its twin is ADAPTED", async () => {
        const o = "const legacy = 1;\nexport const keep = 2;\nexport const tail = 3;\n";
        const b = "export const keep = 2;\nexport const tail = 3;\n";
        const t = "const legacy = 1;\nexport const keep = 2;\nexport const tail = 4;\n";
        const fx = await build({
            o: { "l.ts": o, "m.ts": o },
            b: { "l.ts": b, "m.ts": b },
            t: { "l.ts": t, "m.ts": t },
            r: {
                "l.ts": `const legacy = 1;\n${b.replace("3", "4")}// fix\n`,
                "m.ts": `${b.replace("3", "4")}// fix\n`,
            },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const byPath = new Map(d.findings.filter((f) => f.kind !== "unit").map((f) => [f.path, f]));

        expect(byPath.get("l.ts")?.class).toBe("REVERT");
        expect(byPath.get("l.ts")?.kind).toBe("re-added");
        expect(byPath.get("m.ts")?.class).toBe("ADAPTED");
        expect(byPath.get("m.ts")?.tier).toBe(1);
    });

    test("a conflict marker left in R is MARKER, tier 0", async () => {
        const fx = await build({
            o: { "a.ts": SRC },
            b: { "a.ts": SRC.replace("2", "3") },
            t: { "a.ts": SRC.replace("2", "4") },
            r: { "a.ts": "<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n" },
        });
        const d = await doc(fx.repo, verifyArgs(fx));

        expect(classes(d)).toEqual(["MARKER:a.ts"]);
    });

    test("plan: a content conflict is COLLISION, a modify/delete is ORPHANED, both tier 1", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "d.ts": SRC },
            b: { "a.ts": SRC.replace("2", "3"), "d.ts": `${SRC}// base edit\n` },
            t: { "a.ts": SRC.replace("2", "4"), "d.ts": null },
            t2: { "z.ts": "export const z = 1;\n" },
        });
        const d = await doc(fx.repo, ["plan", "--base", "master", "--branch", "feat"]);

        expect(classes(d)).toEqual(["COLLISION:a.ts", "ORPHANED:d.ts"]);
        expect(d.findings.every((f) => f.tier === 1)).toBe(true);
        expect(d.route.take).toBe("tree-first");
        expect(d.exitCode).toBe(1);
    });
});

describe.concurrent("run file and the layer invariant", () => {
    async function stack(
        leak: boolean,
        withOldBase = true
    ): Promise<{ repo: TestRepo; runFile: string; base: string }> {
        const repo = await TestRepo.create();
        repos.push(repo);
        const O = await commitFiles(repo, { "p1.ts": SRC, "p2.ts": SRC, "z.ts": SRC }, "O");
        await repo.git(["checkout", "-q", "-b", "l1"]);
        await commitFiles(repo, { "p1.ts": `${SRC}// l1\n` }, "l1");
        await repo.git(["checkout", "-q", "-b", "l2"]);
        await commitFiles(repo, { "p2.ts": `${SRC}// l2\n` }, "l2");
        await repo.git(["checkout", "-q", "master"]);
        const B = await commitFiles(repo, { "z.ts": `${SRC}// base\n` }, "B");
        const runFile = join(repo.root, "run.json");
        writeFileSync(
            runFile,
            JSON.stringify({
                base: "master",
                oldBase: withOldBase ? O : null,
                branches: [
                    { name: "l1", ref: "l1", parent: null },
                    { name: "l2", ref: "l2", parent: "l1" },
                ],
                order: ["l1", "l2"],
            })
        );
        const planned = await run(repo, ["plan", "--base", "master", "--run", runFile, "--layer", "l2"]);
        expect(planned.exitCode).toBe(0);
        await repo.git(["checkout", "-q", "l1"]);
        await repo.git(["rebase", "-q", B]);
        await repo.git(["checkout", "-q", "l2"]);
        await repo.git(["rebase", "-q", "--onto", "l1", "HEAD~1"]);

        if (leak) {
            await commitFiles(repo, { "p1.ts": `${SRC}// l1\n// leaked into l2\n` }, "leak");
        }

        await repo.git(["checkout", "-q", "master"]);

        return { repo, runFile, base: B };
    }

    test("the recorded old tip survives the move; a layer that edits its parent's path leaks", async () => {
        const { repo, runFile } = await stack(true);
        const d = await doc(repo, ["verify", "--base", "master", "--run", runFile, "--layer", "l2"]);
        const leak = d.findings.filter((f) => f.class === "LAYER_LEAK");

        expect(leak.map((f) => f.path)).toEqual(["p1.ts"]);
        expect(leak[0]!.tier).toBe(0);
    });

    test("the twin without the leak has no LAYER_LEAK", async () => {
        const { repo, runFile } = await stack(false);
        const d = await doc(repo, ["verify", "--base", "master", "--run", runFile, "--layer", "l2"]);

        expect(d.findings.filter((f) => f.class === "LAYER_LEAK")).toEqual([]);
        expect(d.findings.filter((f) => f.tier === 0)).toEqual([]);
    });

    test("a run file without oldBase still checks the layer against its parent", async () => {
        const { repo, runFile } = await stack(true, false);
        const d = await doc(repo, ["verify", "--base", "master", "--run", runFile, "--layer", "l2"]);

        expect(d.findings.filter((f) => f.class === "LAYER_LEAK").map((f) => f.path)).toEqual(["p1.ts"]);
    });

    test("a relative --run is read from the -C directory, not the launch directory", async () => {
        const { repo } = await stack(false);
        const proc = Bun.spawn(
            [
                process.execPath,
                SCRIPT,
                "verify",
                "--base",
                "master",
                "--run",
                "../run.json",
                "--layer",
                "l2",
                "--json",
                "-C",
                repo.dir,
            ],
            {
                env: { ...isolatedGitEnv(), GT_SEMANTICS_TOOLS: TOOLS, GT_SEMANTICS_STATE_DIR: "" },
                cwd: import.meta.dir,
                stdout: "pipe",
                stderr: "pipe",
            }
        );
        const [stdout, stderr] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        await proc.exited;

        expect(stderr).not.toContain("does not exist");
        expect(stdout.startsWith("{")).toBe(true);
    });
});

describe.concurrent("exit 3: bad input", () => {
    test("an unknown ref", async () => {
        const fx = await build({ o: { "a.ts": SRC }, b: {}, t: {} });
        const r = await run(fx.repo, ["plan", "--base", "nope", "--branch", "feat"]);

        expect(r.exitCode).toBe(3);
    });

    test("verify with no recorded old tip", async () => {
        const fx = await build({ o: { "a.ts": SRC }, b: {}, t: {} });
        const r = await run(fx.repo, ["verify", "--base", "master", "--branch", "feat"]);

        expect(r.exitCode).toBe(3);
        expect(r.stderr).toContain("no recorded old tip");
    });
});

describe.concurrent("3.B reverse lookups (plan)", () => {
    const plan = ["plan", "--base", "master", "--branch", "feat"];

    test("RELIED_ON module-gone: a base-added import and jest.mock of a module the branch moved, with movedTo", async () => {
        const old = "export const x = 1;\nexport function helper(): number {\n    return x;\n}\n";
        const fx = await build({
            o: { "lib/old.ts": old, "lib/keep.ts": "export const k = 1;\n" },
            t: { "lib/old.ts": null, "lib/new.ts": old },
            b: {
                "app/use.ts": 'import { x } from "../lib/old";\nexport const y = x;\n',
                "app/use.test.ts": 'jest.mock("../lib/old");\ntest("y", () => {});\n',
                "app/twin.ts": 'import { k } from "../lib/keep";\nexport const z = k;\n',
            },
        });
        const d = await doc(fx.repo, plan);
        const rows = d.findings.filter((f) => f.class === "RELIED_ON");

        expect(rows.map((f) => f.path).sort()).toEqual(["app/use.test.ts", "app/use.ts"]);
        expect(rows.every((f) => f.tier === 1 && f.kind === "module-gone")).toBe(true);
        expect(rows[0]!.movedTo).toContain("lib/new.ts");
        expect(d.findings.some((f) => f.class === "STALE_TEST" && f.path === "app/use.test.ts")).toBe(true);
    });

    test("RELIED_ON name: a removed export and enum member with import proof; a name-only use is counted, not listed", async () => {
        const actions =
            'export enum Actions {\n    A_ONE = "a",\n    B_TWO = "b",\n}\nexport function load(): number {\n    return 1;\n}\nexport const stay = 2;\n';
        const fx = await build({
            o: { "lib/actions.ts": actions },
            t: {
                "z.test.ts": "export {};\n",
                "lib/actions.ts": 'export enum Actions {\n    A_ONE = "a",\n}\nexport const stay = 2;\n',
            },
            b: {
                "app/x.ts":
                    'import { Actions, load } from "../lib/actions";\nexport const y = Actions.B_TWO;\nexport const z = load();\n',
                "app/other.ts": "declare function load(): number;\nexport const w = load();\n",
            },
        });
        const d = await doc(fx.repo, plan);
        const rows = d.findings.filter((f) => f.class === "RELIED_ON" && f.kind === "name");
        const changed = d.findings.filter((f) => f.class === "RELIED_ON" && f.kind === "changed");

        expect(changed.map((f) => `${f.tier} ${f.unit}`)).toEqual(["2 lib/actions.ts#Actions"]);
        expect(rows.map((f) => f.unit).sort()).toEqual(["lib/actions.ts#Actions.B_TWO", "lib/actions.ts#load"]);
        expect(rows.every((f) => f.path === "app/x.ts" && f.tier === 1)).toBe(true);
        expect(d.blind.nameOnly).toBe(1);
    });

    test("RELIED_ON name: an import of other names from the changed file does not prove a same-named local function", async () => {
        const fx = await build({
            o: { "lib/actions.ts": "export function load(): number {\n    return 1;\n}\nexport const stay = 2;\n" },
            t: { "z.test.ts": "export {};\n", "lib/actions.ts": "export const stay = 2;\n" },
            b: {
                "app/local.ts":
                    'import { stay } from "../lib/actions";\nfunction load(): number {\n    return stay;\n}\nexport const z = load();\n',
            },
        });
        const d = await doc(fx.repo, plan);

        expect(d.findings.filter((f) => f.class === "RELIED_ON" && f.path === "app/local.ts")).toEqual([]);
        expect(d.blind.nameOnly).toBe(1);
    });

    test("RELIED_ON name: a removed enum member used through an import alias is found", async () => {
        const fx = await build({
            o: { "lib/actions.ts": 'export enum Actions {\n    A_ONE = "a",\n    B_TWO = "b",\n}\n' },
            t: {
                "z.test.ts": "export {};\n",
                "lib/actions.ts": 'export enum Actions {\n    A_ONE = "a",\n}\n',
            },
            b: { "app/x.ts": 'import { Actions as A } from "../lib/actions";\nexport const y = A.B_TWO;\n' },
        });
        const d = await doc(fx.repo, plan);
        const rows = d.findings.filter((f) => f.class === "RELIED_ON" && f.kind === "name");

        expect(rows.map((f) => f.unit)).toEqual(["lib/actions.ts#Actions.B_TWO"]);
    });

    test("RELIED_ON name through an export list: each entry is its own name, also multi-line and renamed", async () => {
        const fx = await build({
            o: {
                "src/lib.ts": "const a = 1;\nconst b = 2;\nexport { a, b };\n",
                "src/multi.ts": "const c = 1;\nconst e = 2;\nexport {\n    c as d,\n    e,\n};\n",
                "src/user.ts": 'import { a } from "./lib";\nexport const useA = () => a;\n',
            },
            t: {
                "src/lib.ts": "const a = 1;\nconst b = 2;\nexport { a };\n",
                "src/multi.ts": "const c = 1;\nconst e = 2;\nexport {\n    e,\n};\n",
            },
            b: {
                "src/newBase.ts": 'import { b } from "./lib";\nexport const useB = () => b + 1;\n',
                "src/newMulti.ts": 'import { d, e } from "./multi";\nexport const useD = () => d + e;\n',
                "src/keepsA.ts": 'import { a } from "./lib";\nexport const useA2 = () => a + 2;\n',
            },
        });
        const d = await doc(fx.repo, plan);
        const rows = d.findings.filter((f) => f.class === "RELIED_ON");

        expect(rows.map((f) => `${f.tier} ${f.kind} ${f.unit} ${f.path}`).sort()).toEqual([
            "1 name src/lib.ts#b src/newBase.ts",
            "1 name src/multi.ts#d src/newMulti.ts",
        ]);
    });

    test("HOLLOW: the base keys on a name the branch stopped using everywhere but its declaring file; the twin is silent", async () => {
        const keys = 'export const KEY_X = "x";\nexport const local = KEY_X;\n';
        const use = (n: string) => `import { KEY_X } from "../lib/keys";\nexport const ${n} = KEY_X;\n`;
        const o = { "lib/keys.ts": keys, "feature/handler.ts": use("h"), "feature/other.ts": use("o") };
        const b = { "app/new.ts": use("n") };
        const fx = await build({
            o,
            b,
            t: { "feature/handler.ts": "export const h = 1;\n", "feature/other.ts": "export const o = 1;\n" },
        });
        const twin = await build({ o, b, t: { "feature/handler.ts": "export const h = 1;\n" } });
        const d = await doc(fx.repo, plan);
        const t = await doc(twin.repo, plan);

        expect(d.findings.filter((f) => f.class === "HOLLOW").map((f) => f.path)).toEqual(["app/new.ts"]);
        expect(t.findings.filter((f) => f.class === "HOLLOW")).toEqual([]);
    });
});

describe.concurrent("3.E the triple store and transfer", () => {
    const C_O = "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n";
    const OLD = "export const x = 1;\n";

    async function fleet(): Promise<{ repo: TestRepo; B: string; storeDir: string }> {
        const repo = await TestRepo.create();
        repos.push(repo);
        await commitFiles(
            repo,
            {
                "c.ts": C_O,
                "d.ts": C_O,
                "lib/old.ts": OLD,
                "comp.ts": "export const comp = 1;\n",
                "comp.test.ts": 'import { comp } from "./comp";\ntest("c", () => comp);\n',
            },
            "O"
        );
        const branchChange = {
            "c.ts": C_O.replace("two = 2", "two = 22"),
            "lib/old.ts": null,
            "lib/new.ts": OLD,
        };
        await repo.git(["checkout", "-q", "-b", "src"]);
        await commitFiles(repo, { ...branchChange, "d.ts": C_O.replace("two = 2", "two = 23") }, "src");
        await repo.git(["checkout", "-q", "master"]);
        await repo.git(["checkout", "-q", "-b", "dst"]);
        await commitFiles(repo, { ...branchChange, "d.ts": C_O.replace("two = 2", "two = 24") }, "dst");
        await repo.git(["checkout", "-q", "master"]);
        const B = await commitFiles(
            repo,
            {
                "c.ts": C_O.replace("two = 2", "two = 20"),
                "d.ts": C_O.replace("two = 2", "two = 20"),
                "app/use.ts": 'import { x } from "../lib/old";\nexport const y = x;\n',
                "app/other.ts": "export const other = 1;\n",
            },
            "B"
        );
        const planned = await run(repo, ["plan", "--base", "master", "--branch", "dst"]);
        expect(planned.exitCode).toBe(1);

        return { repo, B, storeDir: join(repo.dir, ".git", "gt-semantics", B) };
    }

    async function entry(repo: TestRepo, ref: string, path: string): Promise<string | null> {
        const out = (await repo.git(["ls-tree", ref, "--", path])).trim();

        return out ? `${out.split(/\s+/)[0]} ${out.split(/\s+/)[2]}` : null;
    }

    async function blob(repo: TestRepo, content: string): Promise<string> {
        const file = join(repo.root, "blob.txt");
        writeFileSync(file, content);

        return `100644 ${(await repo.git(["hash-object", "-w", file])).trim()}`;
    }

    async function storeFromSrc(repo: TestRepo, storeDir: string, B: string): Promise<void> {
        const O = (await repo.git(["merge-base", "src", B])).trim();
        const triple = async (p: string) => [
            await entry(repo, O, p),
            await entry(repo, B, p),
            await entry(repo, "src", p),
        ];
        const rec = async (path: string, content: string, conflict: boolean, causes: string[]) => ({
            layer: "src",
            path,
            triple: await triple(path),
            result: await blob(repo, content),
            conflict,
            causes,
        });
        const records = [
            await rec("c.ts", C_O.replace("two = 2", "two = 2022"), true, []),
            await rec("d.ts", C_O.replace("two = 2", "two = 2023"), true, []),
            await rec("app/use.ts", 'import { x } from "../lib/new";\nexport const y = x;\n', false, ["someid"]),
            await rec("app/other.ts", "export const other = 2;\n", false, []),
            await rec("comp.ts", "export const comp = 2;\n", false, ["c.ts"]),
            await rec("comp.test.ts", 'import { comp } from "./comp";\ntest("c", () => comp + 1);\n', false, []),
        ];
        writeFileSync(join(storeDir, "store.json"), JSON.stringify({ records }));
    }

    test("copies conflicts, finding sites, companions and their tests; not a fix whose cause the target lacks, not another triple", async () => {
        const { repo, B, storeDir } = await fleet();
        await storeFromSrc(repo, storeDir, B);
        const r = await run(repo, ["transfer", "--from", "src", "--to", "dst", "--json"]);
        const out = JSON.parse(r.stdout) as {
            tree: string;
            copied: Array<{ path: string; why: string }>;
            unmatched: Array<{ path: string; why: string }>;
        };

        expect(r.exitCode).toBe(0);
        expect(out.copied.map((c) => `${c.path} ${c.why}`).sort()).toEqual([
            "app/use.ts finding site",
            "c.ts conflict",
            "comp.test.ts test of a copied path",
            "comp.ts companion of a copied path",
        ]);
        expect(out.unmatched.map((u) => `${u.path} ${u.why}`).sort()).toEqual([
            "app/other.ts the target does not hold the cause",
            "d.ts a conflict with no stored result: resolve it by hand",
            "d.ts the input triple differs",
        ]);
        expect(await repo.git(["show", `${out.tree}:c.ts`])).toContain("two = 2022");
    });

    test("verify: a conflict resolved otherwise than a stored identical triple is RESOLUTION_DIVERGES, tier 1", async () => {
        const { repo, B, storeDir } = await fleet();
        await storeFromSrc(repo, storeDir, B);
        await repo.git(["checkout", "-q", "-b", "result", B]);
        await repo.git(["merge", "-q", "--no-edit", "-X", "theirs", "dst"]);
        await repo.git(["checkout", "-q", "master"]);
        const d = await doc(repo, ["verify", "--base", "master", "--branch", "dst", "--result", "result"]);

        expect(d.findings.filter((f) => f.class === "RESOLUTION_DIVERGES").map((f) => `${f.tier} ${f.path}`)).toEqual([
            "1 c.ts",
        ]);
    });
});

describe.concurrent("4 tiers, the ledger, gates and exit codes", () => {
    const o =
        "export const keep = 2;\nexport const gap1 = 0;\nexport const gap2 = 0;\nexport const gap3 = 0;\nexport const tail = 3;\n";
    const b = o.replace("keep = 2", "keep = 20");
    const t = o.replace("tail = 3", "tail = 30");

    async function adapted(extra: string): Promise<Fx> {
        return build({
            o: { "m.ts": o },
            b: { "m.ts": b },
            t: { "m.ts": t },
            r: { "m.ts": `${b.replace("tail = 3", "tail = 30")}${extra}` },
        });
    }

    async function log(repo: TestRepo): Promise<string> {
        const file = join(repo.root, "gate.log");
        writeFileSync(file, "ok\n");

        return file;
    }

    test("PASS needs the mandatory gate green on R's tree; a red gate is FAIL", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "b.ts": `${SRC}// branch\n` },
            r: {},
        });
        const before = await doc(fx.repo, verifyArgs(fx));

        expect(before.exitCode).toBe(1);
        expect(before.gates.map((g) => g.id)).toEqual(["typecheck"]);
        expect(before.gates[0]!.placeholder).toBe(true);
        expect(before.line).toContain("gates are placeholders (no git.semantics config)");
        const file = await log(fx.repo);
        expect(
            (await run(fx.repo, ["ack", "gate:typecheck", "--exit", "0", "--tree", before.tree, "--log", file]))
                .exitCode
        ).toBe(0);
        const pass = await doc(fx.repo, verifyArgs(fx));

        expect(pass.verdict).toBe("PASS");
        expect(pass.exitCode).toBe(0);
        await run(fx.repo, ["ack", "gate:typecheck", "--exit", "1", "--tree", before.tree, "--log", file]);
        const red = await doc(fx.repo, verifyArgs(fx));

        expect(red.exitCode).toBe(2);
    });

    test("a gate receipt counts only for the command it was recorded for", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "b.ts": `${SRC}// branch\n` },
            r: {},
        });
        const before = await doc(fx.repo, verifyArgs(fx));
        const file = await log(fx.repo);
        const ack = ["ack", "gate:typecheck", "--exit", "0", "--tree", before.tree, "--log", file];
        expect((await run(fx.repo, ack)).exitCode).toBe(0);
        // The receipt closes the gate for its own command; without this the last line would pass with no receipt.
        expect((await doc(fx.repo, verifyArgs(fx))).verdict).not.toBe("REVIEW");
        updateLedger(join(fx.repo.dir, ".git", "gt-semantics", fx.B), (ledger) => {
            for (const gate of ledger.gates) {
                gate.cmd = "another command";
            }
        });

        expect((await doc(fx.repo, verifyArgs(fx))).verdict).toBe("REVIEW");
    });

    test("ack refuses ok on tier 0 and a tier 1 --why without path:line", async () => {
        const fx = await build({
            o: { "a.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "z.ts": SRC },
            r: { "a.ts": SRC },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const revert = d.findings.find((f) => f.class === "REVERT")!;
        const refused = await run(fx.repo, ["ack", revert.id, "--verdict", "ok", "--why", "a.ts:1 fine"]);

        expect(refused.exitCode).toBe(3);
        const fx2 = await adapted("// fix\n");
        const d2 = await doc(fx2.repo, verifyArgs(fx2));
        const row = d2.findings.find((f) => f.class === "ADAPTED")!;

        expect((await run(fx2.repo, ["ack", row.id, "--verdict", "ok", "--why", "looks fine"])).exitCode).toBe(3);
        expect((await run(fx2.repo, ["ack", row.id, "--verdict", "ok", "--why", "m.ts:7 a comment"])).exitCode).toBe(0);
    });

    test("ack --verdict fixed on a tier 0 row is refused while the newest verify holds it with the same R print", async () => {
        const fx = await build({
            o: { "a.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "z.ts": SRC },
            r: { "a.ts": SRC },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const revert = d.findings.find((f) => f.class === "REVERT")!;
        const refused = await run(fx.repo, ["ack", revert.id, "--verdict", "fixed", "--why", "a.ts:1 restored"]);

        expect(refused.exitCode).toBe(3);
        expect(refused.stderr).toContain("a fix must change R");
        expect(
            (await run(fx.repo, ["ack", revert.id, "--verdict", "intended", "--why", "a.ts:1 dropped on purpose"]))
                .exitCode
        ).toBe(0);
        expect((await doc(fx.repo, verifyArgs(fx))).verdict).not.toBe("FAIL");
    });

    test("the summary line and counts hold the open rows; a settled row moves to settled", async () => {
        const fx = await adapted("// fix\n");
        const before = await doc(fx.repo, verifyArgs(fx));
        const row = before.findings.find((f) => f.class === "ADAPTED")!;
        await run(fx.repo, ["ack", row.id, "--verdict", "ok", "--why", "m.ts:6 a comment"]);
        const after = await doc(fx.repo, verifyArgs(fx));

        expect(before.counts.tier1).toBe(1);
        expect(before.line).toContain("open: tier 0 0, tier 1 1,");
        expect(after.counts.tier1).toBe(0);
        expect(after.counts.settled).toBe(before.counts.settled + 1);
        expect(after.line).toContain("open: tier 0 0, tier 1 0,");
        expect(after.line).toContain(`${after.counts.settled} settled`);
    });

    test("G0 and the typecheck are mandatory whatever the config says; a missing one is a printed placeholder", async () => {
        const config = JSON.stringify({
            git: { semantics: { gates: [{ id: "tc", cmd: "tsc --noEmit", sees: ["interface"] }] } },
        });
        const fx = await build({
            o: { "a.ts": SRC, "genesis-tools.config.json": config },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "x.test.ts": 'test("x", () => {});\n' },
            r: {},
        });
        const first = await doc(fx.repo, verifyArgs(fx));
        const file = await log(fx.repo);

        expect(first.gates.map((g) => `${g.id} ${g.mandatory} ${g.placeholder} ${g.paths.join(",")}`)).toEqual([
            "tests true true x.test.ts",
            "tc true false ",
        ]);
        expect((await run(fx.repo, verifyArgs(fx))).stdout).toContain("placeholders: tests have no command");
        await run(fx.repo, ["ack", "gate:tc", "--exit", "0", "--tree", first.tree, "--log", file]);

        expect((await doc(fx.repo, verifyArgs(fx))).verdict).toBe("REVIEW");
        await run(fx.repo, ["ack", "gate:tests", "--exit", "0", "--tree", first.tree, "--log", file]);

        expect((await doc(fx.repo, verifyArgs(fx))).verdict).toBe("PASS");
    });

    test("GENERATED: the regenerate gate is mandatory; until it is green the merged file is an open group", async () => {
        const config = JSON.stringify({ git: { semantics: { generated: { globs: ["gen/*.txt"] } } } });
        const fx = await build({
            o: { "gen/out.txt": "1\n2\n3\n4\n5\n", "genesis-tools.config.json": config },
            b: { "gen/out.txt": "10\n2\n3\n4\n5\n" },
            t: { "gen/out.txt": "1\n2\n3\n4\n50\n" },
            r: {},
        });
        const plan = await doc(fx.repo, ["plan", "--base", "master", "--branch", "feat"]);

        expect(plan.findings.filter((f) => f.class === "GENERATED").map((f) => f.tier)).toEqual([3]);
        const first = await doc(fx.repo, verifyArgs(fx));
        const regenerate = first.gates.find((g) => g.id === "regenerate")!;

        expect(first.findings.filter((f) => f.class === "GENERATED").map((f) => f.tier)).toEqual([2]);
        expect(first.groups.map((g) => g.class)).toEqual(["GENERATED"]);
        expect([regenerate.mandatory, regenerate.placeholder]).toEqual([true, true]);
        const file = await log(fx.repo);
        await run(fx.repo, ["ack", "gate:typecheck", "--exit", "0", "--tree", first.tree, "--log", file]);

        expect((await doc(fx.repo, verifyArgs(fx))).verdict).toBe("REVIEW");
        await run(fx.repo, ["ack", "gate:regenerate", "--exit", "0", "--tree", first.tree, "--log", file]);

        expect((await doc(fx.repo, verifyArgs(fx))).verdict).toBe("PASS");
    });

    test("3.B rows rank as gate-blind whatever gate covers the file", () => {
        const finding = (id: string, cls: string, uses: number): Finding => ({
            id,
            tier: 1,
            class: cls,
            kind: null,
            unit: `lib.ts#${id}`,
            path: `${id}.ts`,
            sites: [{ path: `${id}.ts`, line: 1 }],
            prints: { O: null, B: null, T: null, R: null },
            cause: null,
            causeLinks: [],
            movedTo: [],
            successors: [],
            settledBy: "read it",
            inheritedFrom: null,
            verdict: null,
            group: null,
            gateKind: "gone",
            importProved: true,
            uses,
        });
        const gate: GateView = {
            id: "typecheck",
            cmd: "tsc",
            mandatory: true,
            closes: ["uses", "relied"],
            ran: null,
            paths: [],
            placeholder: false,
        };
        const d = {
            findings: [finding("uses", "USES_CHANGED", 9), finding("relied", "RELIED_ON", 1)],
            groups: [],
            gates: [gate],
        } as unknown as Doc;

        expect(renderRows(d, 25)[0]).toContain(" RELIED_ON ");
        expect(renderText({ ...d, line: "REVIEW" } as Doc, 25)).toContain("[ ] typecheck (mandatory): tsc");
    });

    test("a verdict holds while the R print matches and dies when it changes", async () => {
        const fx = await adapted("// fix\n");
        const d = await doc(fx.repo, verifyArgs(fx));
        const row = d.findings.find((f) => f.class === "ADAPTED")!;
        await run(fx.repo, ["ack", row.id, "--verdict", "ok", "--why", "m.ts:6 a comment"]);
        const kept = await doc(fx.repo, verifyArgs(fx));

        const retained = kept.findings.find((f) => f.id === row.id);

        expect(retained).toBeDefined();
        expect(retained?.verdict).toMatchObject({ verdict: "ok" });
        await fx.repo.git(["checkout", "-q", "result"]);
        await commitFiles(fx.repo, { "m.ts": `${b.replace("tail = 3", "tail = 30")}// other fix\n` }, "R2");
        await fx.repo.git(["checkout", "-q", "master"]);
        const died = await doc(fx.repo, verifyArgs(fx));

        expect(died.findings.find((f) => f.id === row.id)?.verdict).toBeNull();
    });

    test("ack --because links a companion edit: the deviation drops to tier 3", async () => {
        const fx = await adapted("// fix\n");
        await doc(fx.repo, verifyArgs(fx));
        await run(fx.repo, ["ack", "m.ts", "--because", "x.ts"]);
        const d = await doc(fx.repo, verifyArgs(fx));
        const row = d.findings.find((f) => f.class === "ADAPTED")!;

        expect(row.tier).toBe(3);
        expect(row.causeLinks).toEqual(["x.ts"]);
    });

    test("the id stays equal from plan to verify; show <id> and show --file print the conflict", async () => {
        const fx = await build({
            o: { "a.ts": SRC },
            b: { "a.ts": SRC.replace("return 2", "return 3") },
            t: { "a.ts": SRC.replace("return 2", "return 4") },
            t2: { "z.ts": SRC },
            r: { "a.ts": SRC.replace("return 2", "return 7") },
        });
        const plan = await doc(fx.repo, ["plan", "--base", "master", "--branch", "feat"]);
        const verify = await doc(fx.repo, ["verify", "--base", "master", "--branch", "feat", "--result", "result"]);

        expect(plan.findings.map((f) => f.id)).toEqual(verify.findings.map((f) => f.id));
        const shown = await run(fx.repo, ["show", verify.findings[0]!.id]);
        expect(shown.stdout).toContain("settle:");
        const file = await run(fx.repo, ["show", "--file", "a.ts"]);
        expect(file.stdout).toContain("unit f: base body, branch body");
    });

    test("verify stores the deviation records of a passed layer", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "b.ts": `${SRC}// branch\n` },
            r: { "c.ts": SRC },
        });
        const first = await doc(fx.repo, verifyArgs(fx));
        for (const f of first.findings.filter((x) => x.tier < 2)) {
            const verdict = f.tier === 0 ? "intended" : "ok";
            await run(fx.repo, ["ack", f.id, "--verdict", verdict, "--why", "c.ts:1 a new helper"]);
        }

        await run(fx.repo, ["ack", "gate:typecheck", "--exit", "0", "--tree", first.tree, "--log", await log(fx.repo)]);
        const pass = await doc(fx.repo, verifyArgs(fx));
        const store = JSON.parse(
            await Bun.file(join(fx.repo.dir, ".git", "gt-semantics", fx.B, "store.json")).text()
        ) as { records: Array<{ layer: string; path: string }> };

        expect(pass.verdict).toBe("PASS");
        expect(store.records.map((r) => `${r.layer} ${r.path}`)).toEqual(["feat c.ts"]);
    });

    test("exit 4: a file in scope that does not parse, with no verdict", async () => {
        const fx = await build({
            o: { "lib.ts": SRC },
            b: { "x.ts": SRC },
            t: { "lib.ts": SRC.replace("a = 1", "a = 5") },
        });
        const env: Record<string, string | undefined> = {
            ...isolatedGitEnv(),
            GT_SEMANTICS_TOOLS: join(fx.repo.dir, "no-such-tools"),
        };
        delete env.GT_SEMANTICS_STATE_DIR;
        const proc = Bun.spawn(
            [process.execPath, SCRIPT, "plan", "--base", "master", "--branch", "feat", "-C", fx.repo.dir],
            {
                env,
                stdout: "pipe",
                stderr: "pipe",
            }
        );
        const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

        expect(code).toBe(4);
        expect(out).toContain("UNPARSED");
    });
});

describe.concurrent("3.C the forward walk, unit grain and BOTH", () => {
    const plan = ["plan", "--base", "master", "--branch", "feat"];

    test("uses are read from M, not T: an import the base repointed in a cleanly joined file is not DANGLING; its twin is", async () => {
        const a =
            'import { v } from "./old";\nexport const a1 = v;\nexport const gap1 = 0;\nexport const gap2 = 0;\nexport const a2 = 2;\n';
        const o = { "a.ts": a, "old.ts": "export const v = 1;\n" };
        const t = { "a.ts": a.replace("a2 = 2", "a2 = 22") };
        const fx = await build({
            o,
            t,
            b: { "a.ts": a.replace("./old", "./new"), "old.ts": null, "new.ts": "export const v = 1;\n" },
        });
        const twin = await build({ o, t, b: { "old.ts": null, "new.ts": "export const v = 1;\n" } });
        const d = await doc(fx.repo, plan);
        const tw = await doc(twin.repo, plan);

        expect(d.findings.filter((f) => f.class === "DANGLING")).toEqual([]);
        expect(tw.findings.filter((f) => f.class === "DANGLING").map((f) => `${f.tier} ${f.path}`)).toEqual(["2 a.ts"]);
    });

    test("USES_CHANGED by kind, LYING_MOCK and STALE_TEST for the branch's code", async () => {
        const lib =
            "export function f(a: number): number {\n    return a;\n}\nexport function g(): number {\n    return 1;\n}\n" +
            "export function h(a: number): number {\n    const b = a + 1;\n    return b;\n}\nexport function k(): number {\n    return 3;\n}\n";
        const libB = lib
            .replace("f(a: number)", "f(a: number, c: string)")
            .replace("export function g(): number {\n    return 1;\n}\n", "")
            .replace("    const b = a + 1;", "    if (a < 0) {\n        return 0;\n    }\n    const b = a + 1;")
            .replace("return 3;", "return 4;");
        const fx = await build({
            o: { "lib.ts": lib },
            b: { "lib.ts": libB },
            t: {
                "use.ts": 'import { f, g, h, k } from "./lib";\nexport const u = f(1) + g() + h(1) + k();\n',
                "use.test.ts": 'import { f, g } from "./lib";\njest.mock("./lib");\ntest("u", () => f(1) + g());\n',
            },
        });
        const d = await doc(fx.repo, plan);
        const uses = d.findings
            .filter((f) => f.class === "USES_CHANGED")
            .map((f) => `${f.tier} ${f.unit} ${f.kind}`)
            .sort();

        expect(uses).toEqual([
            "1 lib.ts#f interface",
            "1 lib.ts#h body, early exit",
            "2 lib.ts#g gone",
            "2 lib.ts#k body",
        ]);
        expect(d.findings.filter((f) => f.class === "LYING_MOCK").map((f) => f.path)).toEqual(["use.test.ts"]);
        expect(d.findings.some((f) => f.class === "STALE_TEST" && f.path === "use.test.ts")).toBe(true);
    });

    test("a declaration and its export entry are matched by key and kind; an added optional member is a value change", async () => {
        const lib =
            "const X = 1;\nexport { X };\nexport function f(a: number): number {\n    return a;\n}\n" +
            "export type P = { a: string };\ntype Props = { a: string };\nexport const C = ({ a }: Props) => a;\n" +
            "export function r(a: number): number {\n    return a;\n}\n";
        const libB = lib
            .replace("const X = 1;", "const X = 2;")
            .replace("f(a: number)", "f(a: number, b?: string)")
            .replace("P = { a: string }", "P = { a: string; b?: number }")
            .replace("type Props = { a: string };", "type Props = { a: string; b?: number };")
            .replace("({ a }: Props)", "({ a, b }: Props)")
            .replace("r(a: number)", "r(a: number, b: string)");
        const fx = await build({
            o: { "lib.ts": lib },
            b: { "lib.ts": libB },
            t: {
                "z.test.ts": "export {};\n",
                "use.ts":
                    'import { C, f, P, r, X } from "./lib";\nexport const u: P = { a: String(X + f(1) + r(1)) + C };\n',
            },
        });
        const d = await doc(fx.repo, plan);
        const uses = d.findings
            .filter((f) => f.class === "USES_CHANGED")
            .map((f) => `${f.tier} ${f.unit} ${f.kind}`)
            .sort();

        expect(uses).toEqual([
            "1 lib.ts#r interface",
            "2 lib.ts#C value",
            "2 lib.ts#P value",
            "2 lib.ts#X value",
            "2 lib.ts#f value",
        ]);
    });

    test("LYING_MOCK only when a lost name meets the factory or the code under test, or that code newly imports a name the factory lacks", async () => {
        const lib =
            "export function f(a: number): number {\n    return a;\n}\nexport function g(): number {\n    return 1;\n}\n" +
            "export function n(): number {\n    return 2;\n}\n";
        const libB = lib
            .replace("f(a: number)", "f(a: number, c: string)")
            .replace("export function g(): number {\n    return 1;\n}\n", "");
        const svc = 'import { f } from "./lib";\nexport const s = () => f(1);\n';
        const fx = await build({
            o: { "lib.ts": lib, "svc.ts": svc, "code.ts": 'import { g } from "./lib";\nexport const c = () => g();\n' },
            b: {
                "lib.ts": libB,
                "svc.ts": 'import { f, n } from "./lib";\nexport const s = () => f(1, "x") + n();\n',
                "code.ts": "export const c = () => 1;\n",
            },
            t: {
                "factory.test.ts":
                    'jest.mock("./lib", () => ({ g: jest.fn(), f: jest.fn() }));\ntest("x", () => {});\n',
                "missing.test.ts":
                    'import { s } from "./svc";\njest.mock("./lib", () => ({ f: jest.fn() }));\ntest("s", () => s());\n',
                "spread.test.ts":
                    'import { s } from "./svc";\njest.mock("./lib", () => ({ ...jest.requireActual("./lib"), f: jest.fn() }));\ntest("s", () => s());\n',
                "auto.test.ts": 'import { f } from "./lib";\njest.mock("./lib");\ntest("f", () => f(1));\n',
            },
        });
        const d = await doc(fx.repo, plan);
        const mocks = d.findings.filter((f) => f.class === "LYING_MOCK");

        expect(mocks.map((f) => `${f.kind} ${f.path}`).sort()).toEqual([
            "base factory.test.ts",
            "base missing.test.ts",
        ]);
        expect(mocks.find((f) => f.path === "factory.test.ts")!.settledBy).toContain("lost g, which the mock returns");
        expect(mocks.find((f) => f.path === "missing.test.ts")!.settledBy).toContain(
            "imports n, which the mock does not return"
        );
        const shown = await run(fx.repo, ["show", mocks[0]!.id]);

        expect(shown.stdout).toContain("exports of lib.ts, base O->B:");
        expect(shown.stdout).toContain("lost: g (gone)");
        expect(shown.stdout).not.toContain("jest.mock");
    });

    test("LYING_MOCK on the branch's side: a base test whose factory returns a name the branch removed; its twin is STALE_TEST", async () => {
        const svc = "export const a = () => 1;\nexport const b = () => 2;\n";
        const fx = await build({
            o: { "svc.ts": svc },
            t: { "svc.ts": "export const a = () => 1;\n" },
            b: {
                "svc.test.ts": 'jest.mock("./svc", () => ({ a: jest.fn(), b: jest.fn() }));\ntest("x", () => {});\n',
                "svcTwin.test.ts":
                    'import { a } from "./svc";\njest.mock("./svc", () => ({ a: jest.fn() }));\ntest("a", () => a());\n',
            },
        });
        const d = await doc(fx.repo, plan);

        expect(d.findings.filter((f) => f.class === "LYING_MOCK").map((f) => `${f.kind} ${f.path}`)).toEqual([
            "branch svc.test.ts",
        ]);
        expect(d.findings.some((f) => f.class === "STALE_TEST" && f.path === "svcTwin.test.ts")).toBe(true);
    });

    test("BOTH: a unit both sides changed differently in a clean file is one tier 2 group", async () => {
        const fn = (x: string, y: string) =>
            `export function long(): number {\n    const one = ${x};\n    const pad1 = 0;\n    const pad2 = 0;\n    const pad3 = 0;\n    const two = ${y};\n    return one + two;\n}\n`;
        const fx = await build({
            o: { "both.ts": fn("1", "2") },
            b: { "both.ts": fn("10", "2") },
            t: { "both.ts": fn("1", "20"), "z.test.ts": "export {};\n" },
        });
        const d = await doc(fx.repo, plan);

        expect(d.findings.filter((f) => f.class === "BOTH").map((f) => `${f.tier} ${f.unit}`)).toEqual([
            "2 both.ts#long",
        ]);
        expect(d.groups.filter((g) => g.class === "BOTH")).toHaveLength(1);
    });

    test("BOTH with no test path to give the test gate: no gate runs, so the row rises to tier 1", async () => {
        const fn = (x: string, y: string) =>
            `export function long(): number {\n    const one = ${x};\n    const pad1 = 0;\n    const pad2 = 0;\n    const pad3 = 0;\n    const two = ${y};\n    return one + two;\n}\n`;
        const fx = await build({
            o: { "both.ts": fn("1", "2") },
            b: { "both.ts": fn("10", "2") },
            t: { "both.ts": fn("1", "20") },
        });
        const d = await doc(fx.repo, plan);

        expect(d.findings.filter((f) => f.class === "BOTH").map((f) => f.tier)).toEqual([1]);
        expect(d.gates.map((g) => g.id)).not.toContain("tests");
    });

    const droppedFixture = (): Promise<Fx> => {
        const fn = (v: string) => `export function pick(): number {\n    return ${v};\n}\nexport const other = 1;\n`;
        return build({
            o: { "c.ts": fn("1") },
            b: { "c.ts": fn("2") },
            t: { "c.ts": fn("3") },
            r: { "c.ts": fn("3").replace("other = 1", "other = 5") },
        });
    };
    /** A stand-in for merge-audit.ts that prints `body` as its --json answer and exits with `code`. */
    const fakeAudit = (fx: Fx, body: unknown, code = 0): string => {
        const path = join(fx.repo.root, "fake-merge-audit.ts");
        writeFileSync(path, `process.stdout.write(${JSON.stringify(JSON.stringify(body))});\nprocess.exit(${code});\n`);
        return path;
    };
    const auditOf = (d: DocJson): unknown =>
        (d.findings.find((f) => f.class === "COLLISION") as unknown as { lineAudit: unknown }).lineAudit;
    const lost2 = {
        merges: [
            { files: [{ path: "c.ts", note: null, findings: [{ category: "LOST ours" }, { category: "LOST both" }] }] },
        ],
    };

    test("BASE_DROPPED: a resolved conflict whose unit equals the branch's side", async () => {
        const fx = await droppedFixture();
        const d = await doc(fx.repo, verifyArgs(fx), { GT_MERGE_AUDIT: fakeAudit(fx, lost2) });

        expect(d.findings.filter((f) => f.class === "BASE_DROPPED").map((f) => `${f.tier} ${f.unit}`)).toEqual([
            "1 c.ts#pick",
        ]);
        expect(auditOf(d)).toMatchObject({ lost: 2, exact: false });
    });

    test("line audit: a missing, failing or silent auditor is unavailable, never exact", async () => {
        const fx = await droppedFixture();
        const missing = await doc(fx.repo, verifyArgs(fx), { GT_MERGE_AUDIT: join(fx.repo.root, "absent.ts") });
        const failing = await doc(fx.repo, verifyArgs(fx), { GT_MERGE_AUDIT: fakeAudit(fx, lost2, 1) });
        const silent = await doc(fx.repo, verifyArgs(fx), {
            GT_MERGE_AUDIT: fakeAudit(fx, { merges: [{ files: [] }] }),
        });

        expect([auditOf(missing), auditOf(failing), auditOf(silent)]).toEqual([
            "unavailable",
            "unavailable",
            "unavailable",
        ]);
    });
});

describe.concurrent("3.D ambient", () => {
    const plan = ["plan", "--base", "master", "--branch", "feat"];
    const config = JSON.stringify({
        git: {
            semantics: {
                gates: [{ id: "jest", cmd: "jest", takesPaths: true, sees: ["dep-declared"], mandatory: true }],
                tier1Scopes: ["@cz.cez.cpr.restapi/*"],
            },
        },
    });
    const manifest = (pad: string, api: string) =>
        JSON.stringify({ dependencies: { "left-pad": pad, "@cz.cez.cpr.restapi/x": api, stay: "1.0.0" } });

    test("DEP_DECLARED: a package the branch imports whose declaration the base changed; a configured scope is tier 1", async () => {
        const fx = await build({
            o: { "package.json": manifest("1.0.0", "1.0.0"), "genesis-tools.config.json": config },
            b: { "package.json": manifest("1.3.0", "2.0.0") },
            t: {
                "z.test.ts": "export {};\n",
                "use.ts":
                    'import pad from "left-pad";\nimport { x } from "@cz.cez.cpr.restapi/x/sub";\nimport { s } from "stay";\nimport { readFileSync } from "node:fs";\nexport const u = [pad, x, s, readFileSync];\n',
            },
        });
        const d = await doc(fx.repo, plan);

        expect(
            d.findings
                .filter((f) => f.class === "DEP_DECLARED")
                .map((f) => `${f.tier} ${f.unit}`)
                .sort()
        ).toEqual(["1 @cz.cez.cpr.restapi/x", "2 left-pad"]);
    });

    test("DEP_DECLARED in verify: a declaration the resolution dropped on R, while O and B agree", async () => {
        const use = 'import pad from "left-pad";\nexport const u = pad;\n';
        const fx = await build({
            o: { "package.json": manifest("1.0.0", "1.0.0"), "z.ts": SRC },
            b: { "z.ts": `${SRC}// base\n` },
            t: { "use.ts": use },
            r: { "package.json": JSON.stringify({ dependencies: { stay: "1.0.0" } }) },
        });
        const d = await doc(fx.repo, verifyArgs(fx));

        expect(d.findings.filter((f) => f.class === "DEP_DECLARED").map((f) => `${f.kind} ${f.unit}`)).toEqual([
            "gone left-pad",
        ]);
    });

    test("rootLockVersions skips a null or versionless package-lock entry", () => {
        const text = JSON.stringify({
            packages: { "node_modules/a": null, "node_modules/b": { version: "2.1.0" }, "node_modules/c": {} },
        });

        expect([...rootLockVersions("package-lock.json", text)]).toEqual([["b", "2.1.0"]]);
    });

    test("LOCK_ROOT_DOWN: a root lock entry the branch ran with steps down a major version", async () => {
        const lock = (foo: string, nested: string) =>
            `{\n  "lockfileVersion": 1,\n  "packages": {\n    "foo": ["foo@${foo}", "", {}, "sha"],\n    "bar/foo": ["foo@${nested}", "", {}, "sha"],\n  },\n}\n`;
        const fx = await build({
            o: { "bun.lock": lock("1.0.0", "1.0.0"), "a.ts": SRC },
            b: { "bun.lock": lock("1.5.0", "1.0.0") },
            t: { "bun.lock": lock("2.0.0", "3.0.0") },
        });
        const d = await doc(fx.repo, plan);

        expect(
            d.findings.filter((f) => f.class === "LOCK_ROOT_DOWN").map((f) => `${f.tier} ${f.unit} ${f.kind}`)
        ).toEqual(["2 foo 2.0.0 -> 1.5.0"]);
    });
});

describe.concurrent("plan --run with no --layer", () => {
    test("prints one row per branch and puts the branch whose conflict triples cover the most others first", async () => {
        const repo = await TestRepo.create();
        repos.push(repo);
        const c = "export const one = 1;\nexport const two = 2;\n";
        const O = await commitFiles(repo, { "c.ts": c, "d.ts": c }, "O");

        for (const [name, files] of [
            ["solo", { "d.ts": c.replace("two = 2", "two = 9") }],
            ["wide", { "c.ts": c.replace("two = 2", "two = 3") }],
            ["copy", { "c.ts": c.replace("two = 2", "two = 3") }],
        ] as const) {
            await repo.git(["checkout", "-q", "-b", name, O]);
            await commitFiles(repo, files, name);
        }

        await repo.git(["checkout", "-q", "master"]);
        await commitFiles(
            repo,
            { "c.ts": c.replace("two = 2", "two = 4"), "d.ts": c.replace("two = 2", "two = 5") },
            "B"
        );
        const runFile = join(repo.root, "run.json");
        writeFileSync(
            runFile,
            JSON.stringify({
                base: "master",
                oldBase: O,
                branches: ["solo", "wide", "copy"].map((name) => ({ name, ref: name, parent: null })),
                order: ["solo", "wide", "copy"],
            })
        );
        const r = await run(repo, ["plan", "--base", "master", "--run", runFile]);

        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain(
            "copy: 1 commits, 1 own paths, 1 both-changed, conflicts content 1, 1 covered by an earlier branch"
        );
        expect(r.stdout).toContain("order: wide, copy, solo");
    });
});

describe.concurrent("--result worktree", () => {
    test("judges the working tree through a temporary index; the real index and the files stay as they were", async () => {
        const fx = await build({
            o: { "a.ts": SRC, "b.ts": SRC },
            b: { "a.ts": `${SRC}// base\n` },
            t: { "b.ts": `${SRC}// branch\n` },
        });
        fx.repo.write({ file: "b.ts", content: `${SRC}// staged\n` });
        await fx.repo.git(["add", "b.ts"]);
        fx.repo.write({ file: "b.ts", content: `${SRC}// branch\n` });
        fx.repo.write({ file: "x.ts", content: "export const invented = 1;\n" });
        const before = await fx.repo.git(["status", "--porcelain"]);
        const staged = await fx.repo.git(["ls-files", "-s"]);
        const bytes = ["b.ts", "x.ts"].map((file) => readFileSync(join(fx.repo.dir, file), "utf8"));
        const d = await doc(fx.repo, [...verifyArgs(fx).slice(0, -1), "worktree"]);

        expect(d.findings.filter((f) => f.kind !== "unit").map((f) => `${f.class}:${f.path}`)).toEqual([
            "INVENTED:x.ts",
        ]);
        expect(await fx.repo.git(["status", "--porcelain"])).toBe(before);
        expect(await fx.repo.git(["ls-files", "-s"])).toBe(staged);
        expect(["b.ts", "x.ts"].map((file) => readFileSync(join(fx.repo.dir, file), "utf8"))).toEqual(bytes);
        expect(
            readdirSync(join(commonDir(fx.repo.dir), "gt-semantics", fx.B)).filter((n) => n.includes("index"))
        ).toEqual([]);
    });
});

describe.concurrent("verify reads the site of a base-side row from R", () => {
    const old = "export const x = 1;\n";
    const gone = {
        o: { "lib/old.ts": old, "lib/keep.ts": "export const k = 1;\n" },
        t: { "lib/old.ts": null, "lib/new.ts": old },
        b: { "app/use.ts": 'import { x } from "../lib/old";\nexport const y = x;\n' },
    };

    test("RELIED_ON module-gone that R ported is tier 3, settled by R", async () => {
        const fx = await build({
            ...gone,
            r: { "app/use.ts": 'import { x } from "../lib/new";\nexport const y = x;\n' },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "RELIED_ON");

        expect(rows.map((f) => `${f.tier} ${f.kind} ${f.path}`)).toEqual(["3 module-gone app/use.ts"]);
        expect(rows[0]!.settledBy).toContain("settled by R");
    });

    test("RELIED_ON module-gone that R still imports stays tier 1 at R's line", async () => {
        const fx = await build({
            ...gone,
            r: {
                "app/use.ts":
                    'import { k } from "../lib/keep";\nimport { x } from "../lib/old";\nexport const y = x + k;\n',
            },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "RELIED_ON");

        expect(rows.map((f) => `${f.tier} ${f.kind} ${f.path}`)).toEqual(["1 module-gone app/use.ts"]);
        expect(rows[0]!.sites.map((s) => s.line)).toEqual([2]);
    });

    test("a file R renamed is judged at its new path, and a file R deleted settles its row", async () => {
        const kept = 'import { x } from "../lib/old";\nexport const y = x;\n';
        const ported = 'import { x } from "../lib/new";\nexport const y = x;\n';
        const verify = async (r: Record<string, string | null>) => {
            const fx = await build({ ...gone, r });
            const d = await doc(fx.repo, verifyArgs(fx));

            return d.findings
                .filter((f) => f.class === "RELIED_ON")
                .map((f) => `${f.tier} ${f.path} ${f.sites.map((s) => `${s.path}:${s.line}`).join(",")}`);
        };

        expect(await verify({ "app/use.ts": null, "app/moved.ts": kept })).toEqual(["1 app/use.ts app/moved.ts:1"]);
        // One folder deeper the old specifier names nothing: still broken.
        expect(await verify({ "app/use.ts": null, "app/in/use.ts": kept })).toEqual(["1 app/use.ts app/in/use.ts:1"]);
        expect(await verify({ "app/use.ts": null, "app/moved.ts": ported })).toEqual([
            expect.stringMatching(/^3 app\/use\.ts /),
        ]);
        expect(await verify({ "app/use.ts": null })).toEqual([expect.stringMatching(/^3 app\/use\.ts /)]);
    });

    test("a changed file named like a rename status does not hide the rename beside it", async () => {
        const fx = await build({
            ...gone,
            o: { ...gone.o, "README.md": "one\n" },
            r: { "README.md": "two\n", "app/use.ts": null, "app/moved.ts": gone.b["app/use.ts"] },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "RELIED_ON");

        expect(rows.map((f) => `${f.tier} ${f.path} ${f.sites.map((s) => s.path).join(",")}`)).toEqual([
            "1 app/use.ts app/moved.ts",
        ]);
    });
    test("RELIED_ON name of a file R renamed stays tier 1 at its new path", async () => {
        const lib = "export function load(): number {\n    return 1;\n}\nexport const stay = 2;\n";
        const use = 'import { load, stay } from "../lib/actions";\nexport const z = load() + stay;\n';
        const fx = await build({
            o: { "lib/actions.ts": lib },
            t: { "lib/actions.ts": "export const stay = 2;\n" },
            b: { "app/x.ts": use },
            r: { "app/x.ts": null, "app/moved.ts": use },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "RELIED_ON" && f.kind === "name");

        expect(rows.map((f) => `${f.tier} ${f.sites.map((s) => `${s.path}:${s.line}`).join(",")}`)).toEqual([
            "1 app/moved.ts:1,app/moved.ts:2",
        ]);
    });

    test("RELIED_ON name: a use R ported is tier 3; a use R kept stays tier 1 at R's line", async () => {
        const lib = "export function load(): number {\n    return 1;\n}\nexport const stay = 2;\n";
        const use = 'import { load, stay } from "../lib/actions";\nexport const z = load() + stay;\n';
        const fx = await build({
            o: { "lib/actions.ts": lib },
            t: { "lib/actions.ts": "export const stay = 2;\n" },
            b: { "app/x.ts": use, "app/w.ts": use },
            r: {
                "app/x.ts": 'import { stay } from "../lib/actions";\nexport const z = stay;\n',
                "app/w.ts": `export const seed = 1;\n${use}`,
            },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "RELIED_ON" && f.kind === "name");

        expect(rows.map((f) => `${f.tier} ${f.path} ${f.sites.map((s) => s.line).join(",")}`).sort()).toEqual([
            "1 app/w.ts 2,3",
            "3 app/x.ts 1,2",
        ]);
    });

    test("LYING_MOCK of the branch's side: a mock R dropped is tier 3; a lying mock R kept stays tier 1 at R's line", async () => {
        const svc = "export const a = () => 1;\nexport const b = () => 2;\n";
        const mock = 'jest.mock("./svc", () => ({ a: jest.fn(), b: jest.fn() }));\n';
        const fx = await build({
            o: { "svc.ts": svc },
            t: { "svc.ts": "export const a = () => 1;\n" },
            b: { "svc.test.ts": `${mock}test("x", () => {});\n`, "svcTwin.test.ts": `${mock}test("y", () => {});\n` },
            r: {
                "svc.test.ts": 'test("x", () => {});\n',
                "svcTwin.test.ts": `const seed = 1;\n${mock}test("y", () => seed);\n`,
            },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "LYING_MOCK");

        expect(rows.map((f) => `${f.tier} ${f.path} ${f.sites.map((s) => s.line).join(",")}`).sort()).toEqual([
            "1 svcTwin.test.ts 2",
            "3 svc.test.ts 1",
        ]);
    });

    test("LYING_MOCK of a test R corrected and renamed is tier 3: a gap the mock had in B is not new", async () => {
        const stable = "export const stable = () => 2;\n";
        const body = Array.from({ length: 12 }, (_, i) => `test("case ${i}", () => {});\n`).join("");
        const test = (factory: string) =>
            `import { h } from "./helper";\njest.mock("./svc", () => (${factory}));\n${body}test("h", () => h());\n`;
        const fx = await build({
            o: {
                "svc.ts": `export const load = () => 1;\n${stable}`,
                "helper.ts": 'import { stable } from "./svc";\nexport const h = () => stable();\n',
            },
            t: { "svc.ts": stable },
            b: { "svc.test.ts": test("{ load: jest.fn() }") },
            r: { "svc.test.ts": null, "moved.test.ts": test("{}") },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "LYING_MOCK");

        expect(rows.map((f) => `${f.tier} ${f.path}`)).toEqual(["3 svc.test.ts"]);
    });
    test("STALE_TEST from the base line of a RELIED_ON row R settled is tier 3; a test R did not port stays tier 2 at R's line", async () => {
        const use = 'import { x } from "../lib/old";\ntest("y", () => expect(x).toBe(1));\n';
        const fx = await build({
            o: gone.o,
            t: gone.t,
            b: { "app/use.test.ts": use, "app/keep.test.ts": use },
            r: {
                "app/use.test.ts": use.replace("../lib/old", "../lib/new"),
                "app/keep.test.ts": `const seed = 1;\n${use}`,
            },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const rows = d.findings.filter((f) => f.class === "STALE_TEST");

        expect(rows.map((f) => `${f.tier} ${f.path} ${f.sites.map((s) => s.line ?? "-").join(",")}`).sort()).toEqual([
            "2 app/keep.test.ts 2",
            "3 app/use.test.ts -",
        ]);
        expect(rows.find((f) => f.tier === 3)!.settledBy).toContain("settled by R");
    });

    test("show <id> on ADAPTED prints the deviation M->R, not the branch's O->T", async () => {
        const o = "export const keep = 2;\nexport const gap = 0;\nexport const tail = 3;\n";
        const b = o.replace("keep = 2", "keep = 20");
        const fx = await build({
            o: { "m.ts": o },
            b: { "m.ts": b },
            t: { "m.ts": o.replace("tail = 3", "tail = 30") },
            r: { "m.ts": `${b.replace("tail = 3", "tail = 30")}// fix\n` },
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const row = d.findings.find((f) => f.class === "ADAPTED")!;
        const shown = await run(fx.repo, ["show", row.id]);

        expect(shown.stdout).toContain("deviation M->R (m.ts):\n  + // fix");
        expect(shown.stdout).not.toContain("O->T");
    });
});

describe.concurrent("the state folder", () => {
    test("a state file is written to a temporary file and renamed into place", async () => {
        const repo = await TestRepo.create();
        repos.push(repo);
        const file = join(repo.root, "state", "run.json");
        writeJson(file, { a: 1 });
        const before = statSync(file).ino;
        writeJson(file, { a: 2 });

        expect(statSync(file).ino).not.toBe(before);
        expect(readdirSync(join(repo.root, "state"))).toEqual(["run.json"]);
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 2 });
    });

    test("parallel ledger updates lose no verdict: a second process waits for the lock", async () => {
        const o = "export const keep = 2;\nexport const gap = 0;\nexport const tail = 3;\n";
        const b = o.replace("keep = 2", "keep = 20");
        const fx = await build({
            o: { "m.ts": o },
            b: { "m.ts": b },
            t: { "m.ts": o.replace("tail = 3", "tail = 30") },
            r: { "m.ts": `${b.replace("tail = 3", "tail = 30")}// fix\n` },
        });
        const row = (await doc(fx.repo, verifyArgs(fx))).findings.find((f) => f.class === "ADAPTED")!;
        const dir = join(commonDir(fx.repo.dir), "gt-semantics", fx.B);
        const others: Array<Promise<{ exitCode: number; stderr: string }>> = [];
        updateLedger(dir, (ledger) => {
            const trace = join(fx.repo.root, "lock-trace");
            others.push(
                run(fx.repo, ["ack", row.id, "--verdict", "ok", "--why", "m.ts:4 the fix is intended"], {
                    GT_SEMANTICS_LOCK_TRACE: trace,
                })
            );
            const pause = new Int32Array(new SharedArrayBuffer(4));

            for (let waited = 0; !existsSync(trace) && waited < 10_000; waited += 10) {
                Atomics.wait(pause, 0, 0, 10);
            }

            expect(existsSync(trace)).toBe(true);
            ledger.verdicts.mine = {
                verdict: "ok",
                why: "m.ts:1 held under the lock",
                rPrint: null,
                layer: "feat",
                tier: 1,
                class: "ADAPTED",
                at: "now",
            };
        });

        expect((await others[0]!).exitCode).toBe(0);
        expect(Object.keys(loadLedger(dir).verdicts).sort()).toEqual([row.id, "mine"].sort());
    });

    async function pushed(): Promise<{
        repo: TestRepo;
        oldTip: string;
        write: (tip?: string) => void;
        verify: string[];
    }> {
        const repo = await TestRepo.create();
        repos.push(repo);
        await commitFiles(repo, { "a.ts": SRC, "z.ts": SRC }, "O");
        await repo.git(["checkout", "-q", "-b", "l1"]);
        const oldTip = await commitFiles(repo, { "a.ts": `${SRC}// l1\n` }, "l1");
        await repo.git(["checkout", "-q", "master"]);
        const B = await commitFiles(repo, { "z.ts": `${SRC}// base\n` }, "B");
        await repo.git(["checkout", "-q", "l1"]);
        await repo.git(["rebase", "-q", B]);
        await repo.git(["checkout", "-q", "master"]);
        const runFile = join(repo.root, "run.json");
        const write = (tip?: string): void =>
            writeFileSync(
                runFile,
                JSON.stringify({
                    base: "master",
                    oldBase: null,
                    branches: [{ name: "l1", ref: "l1", parent: null, oldTip: tip }],
                })
            );

        return { repo, oldTip, write, verify: ["verify", "--base", "master", "--run", runFile, "--layer", "l1"] };
    }

    test("a run file's oldTip is T for a move that was already pushed", async () => {
        const { repo, oldTip, write, verify } = await pushed();
        write(oldTip);

        expect((await doc(repo, verify)).refs.T).toBe(oldTip);
    });

    test("a run file's oldTip replaces a tip recorded from the pushed ref", async () => {
        const { repo, oldTip, write, verify } = await pushed();
        write();
        expect((await doc(repo, verify)).refs.T).not.toBe(oldTip);
        write(oldTip);

        expect((await doc(repo, verify)).refs.T).toBe(oldTip);
    });
});

describe.concurrent("PR 881 review: references, resolution and unit matching", () => {
    const view = (files: Record<string, string>): TreeView => ({
        name: "B",
        files: new Map(Object.keys(files).map((p) => [p, p])),
        read: (p) => files[p] ?? null,
        memo: new Map(),
    });

    test("an import written inside a string or template text is not a reference; one inside ${} is", () => {
        const text = [
            'const s = `import x from "./fake"`;',
            "const t = \"require('./nope')\";",
            'const u = `${require("./inner")}`;',
            'import { a } from "./real";',
        ].join("\n");

        expect(
            scanRefs(text)
                .map((r) => r.spec)
                .sort()
        ).toEqual(["./inner", "./real"]);
    });

    test("./x.js resolves to x.ts, and a string paths entry does not abort resolution", () => {
        const tree = view({
            "src/widget.ts": "export const w = 1;\n",
            "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@a/*": "src/*", "@b/*": ["src/*"] } } }),
        });

        expect(resolveSpec("./widget.js", "src/a.ts", tree)).toMatchObject({ kind: "file", path: "src/widget.ts" });
        expect(resolveSpec("@b/widget", "src/a.ts", tree)).toMatchObject({ kind: "file", path: "src/widget.ts" });
        expect(() => resolveSpec("@a/widget", "src/a.ts", tree)).not.toThrow();
    });

    test("an exported unit does not match the private declaration left behind", () => {
        const unit = (exported: boolean): Unit => ({
            key: "X",
            name: "X",
            parent: null,
            parentKind: null,
            kind: "const",
            exported,
            print: "p",
            signature: "const X",
            start: 1,
            end: 1,
        });

        expect(matchUnit(unit(true), [unit(false)])).toBeUndefined();
        expect(matchUnit(unit(false), [unit(false)])).toBeDefined();
    });
});

describe.concurrent("PR 881 review: the forward walk", () => {
    const plan = ["plan", "--base", "master", "--branch", "feat"];

    test("a re-export depends on the names it passes on; each finding lists only the files that take that name", async () => {
        const fx = await build({
            o: { "m.ts": "export const a = 1;\nexport const b = 2;\n" },
            b: { "m.ts": "export const b = 2;\n" },
            t: {
                "barrel.ts": 'export { a } from "./m";\n',
                "y.ts": 'import { b } from "./m";\nexport const v = b;\n',
            },
        });
        const d = await doc(fx.repo, plan);
        const used = d.findings.filter((f) => f.class === "USES_CHANGED");

        expect(used.map((f) => `${f.unit} ${f.sites.map((s) => s.path).join(",")}`)).toEqual(["m.ts#a barrel.ts"]);
    });

    test("a base test that reaches a changed module through a path alias is still checked", async () => {
        const fx = await build({
            o: {
                "tsconfig.json": JSON.stringify({
                    compilerOptions: { baseUrl: ".", paths: { "@thing": ["src/zq.ts"] } },
                }),
                "src/zq.ts": SRC,
            },
            b: { "src/thing.test.ts": 'import { a } from "@thing";\ntest("t", () => a);\n' },
            t: { "src/zq.ts": SRC.replace("return 2;", "return 3;") },
        });
        const d = await doc(fx.repo, plan);

        expect(d.findings.filter((f) => f.class === "STALE_TEST").map((f) => f.path)).toContain("src/thing.test.ts");
    });

    test("a resolved conflict that took the branch's whole file drops a base-only edit elsewhere in it", async () => {
        const fn = (x: string, g: string) =>
            `export const x = ${x};\n// 1\n// 2\n// 3\n// 4\n// 5\nexport function g(): number {\n    return ${g};\n}\n`;
        const fx = await build({
            o: { "c.ts": fn("1", "1") },
            b: { "c.ts": fn("2", "2") },
            t: { "c.ts": fn("3", "1") },
            r: { "c.ts": fn("3", "1") },
        });
        const d = await doc(fx.repo, verifyArgs(fx));

        expect(d.findings.filter((f) => f.class === "BASE_DROPPED").map((f) => f.unit)).toContain("c.ts#g");
    });
});

describe.concurrent("PR 821 review: two mock calls on one line", () => {
    test("reads the factory of the call for the asked module, not the first call on the line", () => {
        const text = 'jest.mock("./a", () => ({ alpha: 1 })); jest.mock("./b", () => ({ beta: 2 }));\n';

        expect(factoryNames(text, 1, "./b")).toEqual(new Set(["beta"]));
        expect(factoryNames(text, 1, "./a")).toEqual(new Set(["alpha"]));
        expect(factoryNames(text, 1, "./c")).toBeNull();
    });

    test("PR 890 review: a call for the module on the next line is not the asked line's factory", () => {
        const text = 'jest.mock("./a", () => ({ alpha: 1 }));\njest.mock("./b", () => ({ beta: 2 }));\n';

        expect(factoryNames(text, 1, "./b")).toBeNull();
        expect(factoryNames(text, 2, "./b")).toEqual(new Set(["beta"]));
    });
});

describe.concurrent("PR 890 review: trailing commas, clean markers and the reclaim guard", () => {
    test("a trailing comma goes only outside strings", () => {
        const text = '{ "paths": { "@a/*": ["src/a,}/*",], }, "list": [1, 2,], "note": "x,]" , }';

        expect(JSON.parse(withoutTrailingCommas(text))).toEqual({
            paths: { "@a/*": ["src/a,}/*"] },
            list: [1, 2],
            note: "x,]",
        });
    });

    test("a marker the branch committed that replays cleanly is a tier 1 MARKER, not a hard failure", async () => {
        const fx = await build({
            o: { "a.ts": SRC },
            b: {},
            t: { "a.ts": `${SRC}// <<<<<<< HEAD is how git marks a conflict\n<<<<<<< HEAD\n` },
            r: {},
        });
        const d = await doc(fx.repo, verifyArgs(fx));
        const marker = d.findings.find((f) => f.class === "MARKER");

        expect(marker?.path).toBe("a.ts");
        expect(marker?.tier).toBe(1);
    });

    test("a held guard refuses a second taker, and one whose holder exited is free at once", () => {
        const guard = join(mkdtempSync(join(tmpdir(), "rebase-guard-")), "x.lock.reclaim");
        const held = takeGuard(guard);

        expect(held).not.toBeNull();
        expect(takeGuard(guard)).toBeNull();
        releaseGuard(held!);

        const state = join(import.meta.dir, "rebase-semantics", "state.ts");
        const child = Bun.spawnSync(
            [
                process.execPath,
                "-e",
                `const { takeGuard } = await import(${JSON.stringify(state)}); process.exit(takeGuard(${JSON.stringify(guard)}) ? 0 : 3);`,
            ],
            { env: process.env }
        );

        expect(child.exitCode).toBe(0);
        const after = takeGuard(guard);
        expect(after).not.toBeNull();
        releaseGuard(after!);
    });

    test("a resolution that moves a side's line into another function breaks that side's order", () => {
        const side = "function f() {\n  added();\n}\nfunction g() {\n}\n";
        const moved = "function f() {\n}\nfunction g() {\n  added();\n}\n";

        expect(keptInOrder(side, side)).toBe(true);
        expect(keptInOrder(side, moved)).toBe(false);
    });

    test("a duplicate line R keeps fewer times than the side does not break the side's order", () => {
        const side = "function f() {\n  a();\n}\nfunction g() {\n  b();\n}\n";
        const withoutG = "function f() {\n  a();\n}\n";

        expect(keptInOrder(side, withoutG)).toBe(true);
    });
});
