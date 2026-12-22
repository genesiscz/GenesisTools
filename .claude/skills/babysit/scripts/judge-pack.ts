#!/usr/bin/env bun
/**
 * Everything the judge reads for one worker round, in one file: the worker's claims (each reply item with its
 * verdict and the reply text it wants posted), the refusals and deferrals flagged, then the full diff with the test
 * files first (removed assertions are guilty until explained). Read it whole before the push (judging.md).
 *
 *   bun judge-pack.ts --wt <worktree> --range <a>..<b> --replies <json> [--report <worker-final.txt>] [--out <file>]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { isObject } from "@genesiscz/utils/object";
import { flag } from "./run";

interface ReplyItem {
    ref?: string;
    verdict: string;
    where: string;
    title: string;
    context: string;
    howFixed?: string;
    reply: string;
    commits?: string[];
    confidence?: number;
}

const wt = flag("--wt") ?? ".";
const range = flag("--range") ?? "HEAD~1..HEAD";
const repliesPath = flag("--replies");
const out: string[] = [];
const report = flag("--report");
out.push(
    "# Worker final report",
    "",
    report ? readFileSync(report, "utf8") : "⚠ Worker report missing: rerun with --report <file> before judging.",
    ""
);
const git = (args: string[]): string => {
    const result = Bun.spawnSync(["git", "-C", wt, ...args], { stdout: "pipe", stderr: "pipe" });

    if (result.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed (exit ${result.exitCode}): ${result.stderr.toString().trim()}`);
    }

    return result.stdout.toString();
};

if (repliesPath) {
    const r = SafeJSON.parse(readFileSync(repliesPath, "utf8"), { strict: true }) as {
        pr: number;
        round: number;
        model: string;
        intro: string;
        items: ReplyItem[];
    };

    if (!isObject(r) || !Array.isArray(r.items) || !r.items.every(isObject)) {
        console.error(`✖ ${repliesPath}: expected an object with an "items" array of objects`);
        process.exit(2);
    }

    out.push(`# Claims: PR #${r.pr} round ${r.round} by ${r.model}`, "", r.intro, "");
    const flagged: string[] = [];

    for (const i of r.items) {
        const refusal = i.verdict !== "fixed";
        out.push(
            `## ${i.ref ?? "(no thread)"} ${i.verdict} ${i.where}${refusal ? "  ⚠ REFUSAL/DEFERRAL: check it" : ""}`,
            `- title: ${i.title}`,
            `- context: ${i.context}`
        );

        if (i.howFixed) {
            out.push(`- howFixed: ${i.howFixed}`);
        }

        out.push(
            `- reply: ${i.reply}`,
            `- commits: ${(i.commits ?? []).join(", ") || "-"}  confidence ${i.confidence}`,
            ""
        );

        if (refusal) {
            flagged.push(`${i.ref ?? "-"} ${i.verdict} ${i.where}: ${i.title}`);
        }

        if (/follow.?up|later|separate PR|out of scope|future/i.test(`${i.reply} ${i.howFixed ?? ""}`)) {
            flagged.push(`${i.ref ?? "-"} mentions a deferral: ${i.where}`);
        }
    }

    out.push("# Refusals and deferrals to judge", ...(flagged.length ? flagged.map((x) => `- ${x}`) : ["- none"]), "");
}

/**
 * A child PR's round may start by merging its parent: the parent's commits are not this round's work. The claims
 * are the range's own commits (`--first-parent --no-merges`), the diff starts at the last merge, and every merge in
 * the range shows its own resolution.
 */
const [start, end = "HEAD"] = range.split("..");
const claims = git(["log", "--first-parent", "--no-merges", "--format=%h %s", range]);
const merges = git(["rev-list", "--first-parent", "--merges", "--reverse", range]).split("\n").filter(Boolean);
const merge = merges.at(-1);
const diffRange = `${merge || start}..${end}`;
out.push(`# Diff ${diffRange}`, "", "```", claims, git(["diff", "--stat", diffRange]), "```", "");

if (merge) {
    const before = git(["rev-list", "--first-parent", "--no-merges", `${start}..${merge}`])
        .split("\n")
        .filter(Boolean);
    out.push("## The merges of the parent: what each resolution changed", "", "```diff");
    out.push(...merges.map((sha) => git(["show", "--remerge-diff", "--format=%h %s", sha])), "```", "");

    if (before.length > 0) {
        out.push("## Own commits from before that merge", "", "```diff");
        out.push(...before.map((sha) => git(["show", "--format=%h %s", sha])), "```", "");
    }
}

const files = git(["diff", "--name-only", "-z", diffRange]).split("\0").filter(Boolean);
const tests = files.filter((f) => /(\.test\.tsx?|Tests?\.swift|__tests__)/.test(f));
const sources = files.filter((f) => !tests.includes(f));

for (const [title, group] of [
    ["Tests (look for weakened or deleted assertions)", tests],
    ["Sources", sources],
] as const) {
    out.push(`## ${title}`, "", "```diff");

    for (const f of group) {
        out.push(git(["diff", diffRange, "--", f]));
    }

    out.push("```", "");
}

const text = out.join("\n");
const target = flag("--out");

if (target) {
    writeFileSync(target, text);
    console.log(`${target}: ${text.split("\n").length} lines`);
} else {
    process.stdout.write(text);
}
