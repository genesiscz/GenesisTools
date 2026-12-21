#!/usr/bin/env bun
/**
 * A worker worktree for one PR, ready to test without a full install:
 * detached at the PR head; dependencies installed with --ignore-scripts plus the repo's patches; the test wrapper's
 * install stamp written (else `scripts/test.ts` runs a full `bun install`); native files linked to the main checkout's
 * already-assessed copies (link-native.ts); nested app node_modules linked to the main checkout's.
 *
 *   bun setup-wt.ts --run <dir> --pr 499 [--part a] [--branch <head branch>]
 *
 * An existing worktree moves to the fetched PR head only when clean and its HEAD is reachable from that head, or
 * every commit it holds is in that head by patch (a restack).
 * Unpublished, divergent or unverifiable history stops for an explicit recovery decision; no worker commit is discarded.
 */
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { linkNativeFiles } from "./link-native";
import { flag, launch, loadRun, worktreeFor } from "./run";
import { ensureConfigHooks, HOOKS_OFF, unpickedCommits } from "./versions";

const run = loadRun();
const pr = flag("--pr") ?? "";
/** A `gh pr view`, a status or a rev-parse. */
const QUICK_DEADLINE_MS = 60_000;
/** A fetch, a worktree add or a `bun install` into a fresh worktree; ten minutes stops only a stuck one. */
const STEP_DEADLINE_MS = 10 * 60_000;

const branch =
    flag("--branch") ??
    (
        SafeJSON.parse(
            launch(["gh", "pr", "view", pr, "--repo", run.repo, "--json", "headRefName"], {
                timeoutMs: QUICK_DEADLINE_MS,
            }).stdout,
            { strict: true }
        ) as { headRefName: string }
    ).headRefName;
const part = flag("--part") ?? "";
const wt = worktreeFor(run, `${pr}${part}`);
const logs = join(run.dir, "logs");
mkdirSync(logs, { recursive: true });
const log: string[] = [];

function step(cmd: string[], cwd: string, label: string): void {
    const p = launch(cmd, { cwd, timeoutMs: STEP_DEADLINE_MS });
    log.push(`$ ${cmd.join(" ")} → ${p.code}`, p.out);

    if (p.code !== 0) {
        writeFileSync(join(logs, `setup-${pr}.log`), log.join("\n"));
        console.error(`✖ ${label} failed (log: ${join(logs, `setup-${pr}.log`)})`);
        process.exit(1);
    }
}

if (!pr || !branch) {
    console.error("usage: setup-wt.ts --run <dir> --pr <N> [--branch <head branch>]");
    process.exit(2);
}

step(["git", "fetch", "-q", "origin", branch], run.main, "fetch");
// The repo's hooks would lock or index the throwaway worktree; it gets none.
if (existsSync(wt)) {
    const top = launch(["git", "rev-parse", "--show-toplevel"], { cwd: wt, timeoutMs: QUICK_DEADLINE_MS });

    if (top.code !== 0 || realpathSync(top.stdout.trim()) !== realpathSync(wt)) {
        console.error(`✖ ${wt} exists but is no worktree: move it aside, then run again`);
        process.exit(1);
    }

    const dirty = launch(["git", "status", "--porcelain", "--untracked-files=no"], {
        cwd: wt,
        timeoutMs: QUICK_DEADLINE_MS,
    });

    if (dirty.code !== 0 || dirty.stdout.trim() !== "") {
        console.error(`✖ ${wt} has tracked changes: commit or move them, then run again`);
        process.exit(1);
    }

    const published = launch(["git", "merge-base", "--is-ancestor", "HEAD", `origin/${branch}`], {
        cwd: wt,
        timeoutMs: QUICK_DEADLINE_MS,
    });
    // A restack (rebase plus force-push) leaves the old HEAD off the new head's ancestry while every one of its
    // commits is there by patch, byte for byte; one commit origin lacks means real unpublished work. A git failure
    // counts as unpublished.
    const unpublished = () => {
        try {
            return unpickedCommits({ cwd: wt, upstream: `origin/${branch}`, head: "HEAD" }).length;
        } catch {
            return 1;
        }
    };
    const restacked = published.code === 1 && unpublished() === 0;

    if (published.code !== 0 && !restacked) {
        const reason =
            published.code === 1
                ? "has unpublished or divergent commits relative to origin/" + branch
                : "cannot verify HEAD is published in origin/" + branch;
        console.error("✖ " + wt + " " + reason + "; preserve or recover that HEAD before running setup again");
        if (published.out.trim() !== "") {
            console.error(published.out.trim());
        }
        process.exit(1);
    }

    step(["git", ...HOOKS_OFF, "checkout", "-q", "--detach", `origin/${branch}`], wt, "checkout the new head");
} else {
    step(["git", ...HOOKS_OFF, "worktree", "add", "-q", "--detach", wt, `origin/${branch}`], run.main, "worktree add");
}
step(["bun", "install", "--ignore-scripts"], wt, "bun install");
console.log(`hooks: ${ensureConfigHooks(run.main)}`);

if (existsSync(join(wt, "scripts/apply-patches.ts"))) {
    step(["bun", "scripts/apply-patches.ts"], wt, "apply-patches");
}

const testDeps = join(wt, "scripts/test-deps.ts");

if (existsSync(testDeps)) {
    const { lockStamp, STAMP_FILE } = (await import(testDeps)) as {
        lockStamp: (root: string) => string;
        STAMP_FILE: string;
    };
    writeFileSync(join(wt, "node_modules", STAMP_FILE), lockStamp(wt));
}

const native = linkNativeFiles({ worktree: wt, main: run.main });

// Every workspace folder of the repository whose dependencies the main checkout installed.
const manifests = launch(["git", "ls-files", "-z", "*/package.json"], { cwd: wt, timeoutMs: QUICK_DEADLINE_MS });

for (const nested of manifests.stdout.split("\0").filter(Boolean).map(dirname)) {
    const target = join(run.main, nested, "node_modules");

    if (!existsSync(join(wt, nested, "node_modules")) && existsSync(target)) {
        symlinkSync(target, join(wt, nested, "node_modules"));
    }
}

writeFileSync(join(logs, `setup-${pr}.log`), log.join("\n"));
const head = launch(["git", "rev-parse", "--short", "HEAD"], { cwd: wt, timeoutMs: QUICK_DEADLINE_MS }).stdout.trim();
console.log(
    `ready bs-${pr}${part} at ${head} (${branch}); native files linked ${native.linked}, differ ${native.differ}`
);
