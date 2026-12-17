#!/usr/bin/env bun
/**
 * What the pre-push hook pays to check the pushed commit instead of the files on disk (`scripts/ci/pushed-tip.ts`,
 * 2026-12-10). Everything runs in a scratch shared copy of this checkout, so no clone is made inside this
 * repository's git folder. Two sets of arms:
 *
 *   --arms setup       detect      the hook's test of a clean checkout, the only cost a clean push adds
 *                      worktree    `git worktree add` of the commit with hooks off, the packages linked, then removed
 *                      cloneFresh  `pushed-tip.ts prepare` with no kept clone (a shared clone and a whole checkout)
 *                      cloneReuse  `pushed-tip.ts prepare` that moves the kept clone to the other commit
 *   --arms typecheck   checkout    `scripts/ci/typecheck.ts --prefer-tsc-rs` in the scratch copy moved to a commit
 *                      clone       the same in the kept clone moved to the same commit
 *
 * Each round alternates between two commits (`--from <sha>`, default HEAD~5, and HEAD), so every prepare and every
 * typecheck sees a real change. The warm-up round's typechecks start from no build info and are reported as
 * `firstMs` in the context: that is the first dirty push of a repository. CPU is the rusage of each process with
 * the processes it waited for, plus this process's own CPU for the links it makes.
 *
 * ```
 * bun scripts/benchmarks/pre-push/pushed-tip.ts --arms setup|typecheck [--runs 5] [--from <sha>] [--baseline | --compare] [--json]
 * ```
 */
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BaselineMetrics } from "@app/benchmark/lib";
import { out } from "@genesiscz/utils/logger";
import { linkModules, releaseTip, tipFolder } from "../../ci/pushed-tip";
import { finishBench, parseBenchArgs, stringFlag } from "../fs/shared";

const args = parseBenchArgs(process.argv, { runs: { fallback: 5, minimum: 1 } });
const ARMS = stringFlag(process.argv, "--arms");
const ROOT = resolve(import.meta.dir, "..", "..", "..");
const HELPER = join(ROOT, "scripts", "ci", "pushed-tip.ts");

if (ARMS !== "setup" && ARMS !== "typecheck") {
    out.println("--arms setup or --arms typecheck is required");
    process.exit(1);
}

interface Timed {
    wallMs: number;
    cpuMs: number;
    ok: boolean;
    text: string;
}

function timed(argv: string[], cwd: string): Timed {
    const started = performance.now();
    const proc = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
    const cpu = proc.resourceUsage.cpuTime;

    return {
        wallMs: performance.now() - started,
        cpuMs: Number(cpu.user + cpu.system) / 1000,
        ok: proc.exitCode === 0,
        text: `${proc.stdout.toString()}${proc.stderr.toString()}`.trim(),
    };
}

function must(result: Timed, what: string): Timed {
    if (!result.ok) {
        throw new Error(`${what} failed: ${result.text.slice(-400)}`);
    }

    return result;
}

function git(args: string[], cwd: string): string {
    return must(timed(["git", ...args], cwd), `git ${args.join(" ")}`).text;
}

const scratch = mkdtempSync(join(tmpdir(), "bench-pushed-tip-"));
const repo = join(scratch, "repo");
const head = git(["rev-parse", "HEAD"], ROOT);
const from = git(["rev-parse", stringFlag(process.argv, "--from") ?? "HEAD~5"], ROOT);
const commits = [from, head];

git(["-c", "core.hooksPath=/dev/null", "clone", "--shared", "--no-checkout", "--quiet", ROOT, repo], ROOT);
git(["config", "core.hooksPath", "/dev/null"], repo);
git(["checkout", "--detach", "--quiet", from], repo);
symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
const tip = tipFolder(repo);
const owner = String(process.pid);

const prepare = (sha: string) => must(timed(["bun", HELPER, "prepare", sha, owner], repo), "prepare");

function setupRound(round: number): BaselineMetrics {
    const sha = commits[round % 2];
    const other = commits[(round + 1) % 2];
    const metrics: BaselineMetrics = {};
    git(["checkout", "--detach", "--quiet", sha], repo);

    const detect = timed(
        [
            "sh",
            "-c",
            'git diff --quiet "$1" -- || exit 0; git ls-files --others --exclude-standard | grep -Eq "\\.([cm]?[jt]sx?|jsonc?|css|sh)$"',
            "detect",
            sha,
        ],
        repo
    );
    if (detect.ok) {
        throw new Error("detect called a clean checkout different from its commit");
    }
    metrics["detect.wallMs"] = detect.wallMs;
    metrics["detect.cpuMs"] = detect.cpuMs;

    const worktree = join(scratch, "worktree");
    const add = must(
        timed(["git", "-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--quiet", worktree, sha], repo),
        "worktree add"
    );
    const linkStarted = performance.now();
    const linkCpu = process.cpuUsage();
    linkModules({ checkout: repo, tip: worktree, folder: "" });
    const linkCpuUsed = process.cpuUsage(linkCpu);
    metrics["worktree.setupWallMs"] = add.wallMs + (performance.now() - linkStarted);
    metrics["worktree.setupCpuMs"] = add.cpuMs + (linkCpuUsed.user + linkCpuUsed.system) / 1000;
    const remove = must(timed(["git", "worktree", "remove", "-f", "-f", worktree], repo), "worktree remove");
    metrics["worktree.removeWallMs"] = remove.wallMs;

    const dropStarted = performance.now();
    rmSync(tip, { recursive: true, force: true });
    metrics["cloneFresh.removeWallMs"] = performance.now() - dropStarted;
    const fresh = prepare(sha);
    metrics["cloneFresh.wallMs"] = fresh.wallMs;
    metrics["cloneFresh.cpuMs"] = fresh.cpuMs;

    const reuse = prepare(other);
    metrics["cloneReuse.wallMs"] = reuse.wallMs;
    metrics["cloneReuse.cpuMs"] = reuse.cpuMs;
    releaseTip(tip, process.pid);
    return metrics;
}

const typecheck = (cwd: string) => must(timed(["bun", "scripts/ci/typecheck.ts", "--prefer-tsc-rs"], cwd), "typecheck");
const first: Record<string, number> = {};

function typecheckRound(round: number): BaselineMetrics {
    const sha = commits[round % 2];
    const metrics: BaselineMetrics = {};
    const order = round % 2 === 0 ? ["checkout", "clone"] : ["clone", "checkout"];

    for (const arm of order) {
        if (arm === "checkout") {
            git(["checkout", "--detach", "--quiet", sha], repo);
            const run = typecheck(repo);
            metrics["checkout.wallMs"] = run.wallMs;
            metrics["checkout.cpuMs"] = run.cpuMs;
        } else {
            prepare(sha);
            const run = typecheck(tip);
            releaseTip(tip, process.pid);
            metrics["clone.wallMs"] = run.wallMs;
            metrics["clone.cpuMs"] = run.cpuMs;
        }
    }

    return metrics;
}

const loadBefore = loadavg();
const runs: BaselineMetrics[] = [];

try {
    if (ARMS === "typecheck") {
        // The warm-up: no build info in either tree, as at a repository's first dirty push.
        git(["checkout", "--detach", "--quiet", head], repo);
        first.checkoutMs = Math.round(typecheck(repo).wallMs);
        prepare(head);
        first.cloneMs = Math.round(typecheck(tip).wallMs);
        releaseTip(tip, process.pid);
    } else {
        for (let warm = 0; warm < args.warmup; warm++) {
            setupRound(warm);
        }
    }

    for (let round = 0; round < args.runs; round++) {
        const metrics = ARMS === "setup" ? setupRound(round) : typecheckRound(round);
        runs.push(Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, Math.round(value)])));
    }
} finally {
    rmSync(scratch, { recursive: true, force: true });
}

const loadAfter = loadavg();
const loads = (values: number[]) => values.map((value) => value.toFixed(1)).join(" ");

await finishBench({
    name: `pre-push-pushed-tip-${ARMS}`,
    title: `pre-push: checking the pushed commit, ${ARMS} arms (${args.runs} rounds)`,
    args,
    runs,
    lowerIsBetter: Object.keys(runs[0] ?? {}),
    floor: Object.fromEntries(Object.keys(runs[0] ?? {}).map((key) => [key, key.startsWith("detect") ? 50 : 500])),
    notes: `commits ${from.slice(0, 10)} and ${head.slice(0, 10)} alternate; load ${loads(loadBefore)} before, ${loads(loadAfter)} after${
        ARMS === "typecheck"
            ? `; first typecheck without build info: checkout ${first.checkoutMs} ms, clone ${first.cloneMs} ms`
            : ""
    }`,
    context: { from, head, loadBefore, loadAfter, first },
});
