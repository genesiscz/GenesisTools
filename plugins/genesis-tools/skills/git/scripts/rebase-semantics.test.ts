import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { TestRepo } from "@genesiscz/utils/git/test-repo";

const SCRIPT = join(import.meta.dir, "rebase-semantics.ts");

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
    path: string;
    sites: Array<{ path: string }>;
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
    gates: Array<{ id: string; paths: string[]; mandatory: boolean }>;
    watch: string[];
    route: { take: string };
    blind: { unparsed: string[] };
}

const repos: TestRepo[] = [];

afterEach(() => {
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

async function run(repo: TestRepo, args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const env = { ...process.env };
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

async function doc(repo: TestRepo, args: string[]): Promise<DocJson & { exitCode: number }> {
    const r = await run(repo, [...args, "--json"]);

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

describe("plan: a move with no overlap", () => {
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
    });
});

describe("3.A the file table on R", () => {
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
        const byPath = new Map(d.findings.map((f) => [f.path, f]));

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
        const byPath = new Map(d.findings.map((f) => [f.path, f]));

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

describe("run file and the layer invariant", () => {
    async function stack(leak: boolean): Promise<{ repo: TestRepo; runFile: string; base: string }> {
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
                oldBase: O,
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
});

describe("exit 3: bad input", () => {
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
