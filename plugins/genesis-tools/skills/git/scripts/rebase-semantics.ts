#!/usr/bin/env bun
/**
 * Prove that a rebase, a stack move, a fleet move or a merge-based sync kept the meaning of the
 * code, not only its text. Design: the RebaseSemantics master arena note.
 *
 *   rebase-semantics.ts plan     --base <B> (--branch <ref> [--old <T>] [--fork <O>] | --run <run.json> [--layer <name>]) [--max 25] [--json]
 *   rebase-semantics.ts verify   --base <B> (--branch <ref> [--old <T>] [--fork <O>] | --run <run.json> --layer <name>) [--result <ref>|<tree>|index|worktree] [--json]
 *   rebase-semantics.ts show     <id> | --file <path> [--lines 80] [--json]
 *   rebase-semantics.ts ack      <id> --verdict ok|fixed|intended --why "<sentence>"
 *   rebase-semantics.ts ack      gate:<id> --exit <n> --tree <oid> --log <file>
 *   rebase-semantics.ts ack      <path> --because <finding id|conflict path> [--why "<sentence>"]
 *   rebase-semantics.ts transfer --from <layer> [--from <layer>] --to <layer>
 *   (every subcommand takes -C <dir>; default: the current directory)
 *
 * Four trees: O (what the branch was written against), B (what it must live on), T (the branch
 * before the move), R (the result). M is the mechanical merge `git merge-tree --merge-base=O B T`;
 * before the move M stands in for R. `plan` forecasts on M, `verify` judges R: R must equal M
 * outside the conflicts, and every other difference is old content (tier 0) or a change that names
 * what settles it.
 *
 * Tiers: 0 hard (a fix, or `ack --verdict intended`), 1 read (`show`, then a fix or an `ack` whose
 * --why names path:line), 2 gate (a covering gate green on this tree, or one verdict), 3 count.
 * The script prints gate commands and records results; it never runs a gate.
 *
 * No subcommand moves a ref, the index or the working tree. merge-tree, commit-tree and transfer
 * write unreachable objects only; state lives in <git common dir>/gt-semantics/<B sha>/
 * (GT_SEMANTICS_STATE_DIR overrides the root). git runs through spawn with argument arrays.
 *
 * Exit codes: 0 PASS · 1 REVIEW (an open tier 1 row or tier 2 group, or a mandatory gate not
 * recorded green on R's tree) · 2 FAIL (an open tier 0 row, or a gate recorded red) · 3 bad input
 * (unknown ref, no recorded old tip, several merge bases without --fork) · 4 a file in scope did
 * not parse and has no verdict · 5 a git call timed out (analysis incomplete).
 */
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { adapterFor } from "./rebase-semantics/adapters";
import { ambient } from "./rebase-semantics/ambient";
import {
    Analysis,
    alreadyUpstream,
    causeScripts,
    fileTable,
    layerInvariant,
    lineAudit,
    type Quad,
    TABLE_CLASSES,
    watchList,
} from "./rebase-semantics/analyze";
import { forward, unitGrain } from "./rebase-semantics/forward";
import {
    git,
    IncompleteAnalysis,
    InputError,
    lsTree,
    mergeBase,
    mergeTree,
    must,
    revParse,
} from "./rebase-semantics/git";
import {
    applicableGates,
    applyLedger,
    counts,
    type Doc,
    decide,
    gateViews,
    groupsOf,
    renderText,
    riseRule,
} from "./rebase-semantics/report";
import { orphanTargets, reverse, staleFromR } from "./rebase-semantics/reverse";
import { ack, showFile, showId } from "./rebase-semantics/show";
import {
    layerName,
    loadLedger,
    loadStore,
    type RunBranch,
    type RunFile,
    readConfig,
    readJson,
    stateDir,
    updateRun,
    writeJson,
} from "./rebase-semantics/state";
import { withTempIndex } from "./rebase-semantics/temp-index";
import { divergences, renderTransfer, storeRecords, transfer, transferDir } from "./rebase-semantics/transfer";

const USAGE = `usage:
  rebase-semantics.ts plan     --base <B> (--branch <ref> [--old <T>] [--fork <O>] | --run <run.json> [--layer <name>]) [--max 25] [--json]
  rebase-semantics.ts verify   --base <B> (--branch <ref> [--old <T>] [--fork <O>] | --run <run.json> --layer <name>) [--result <ref>|<tree>|index|worktree] [--json]
  rebase-semantics.ts show     <id> | --file <path> [--lines 80] [--json]
  rebase-semantics.ts ack      <id> --verdict ok|fixed|intended --why "<sentence>"
  rebase-semantics.ts ack      gate:<id> --exit <n> --tree <oid> --log <file>
  rebase-semantics.ts ack      <path> --because <finding id|conflict path> [--why "<sentence>"]
  rebase-semantics.ts transfer --from <layer> [--from <layer>] --to <layer>
`;

export interface Args {
    cmd: string;
    positional: string[];
    flags: Map<string, string[]>;
}

const BOOLEAN = new Set(["--json"]);

export function parseArgs(argv: string[]): Args {
    const [cmd = "", ...rest] = argv;
    const positional: string[] = [];
    const flags = new Map<string, string[]>();

    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;

        if (arg.startsWith("-") && arg !== "-") {
            const value = BOOLEAN.has(arg) ? "true" : rest[++i];

            if (value === undefined) {
                throw new InputError(`${arg} needs a value`);
            }

            flags.set(arg, [...(flags.get(arg) ?? []), value]);
            continue;
        }

        positional.push(arg);
    }

    return { cmd, positional, flags };
}

function flag(args: Args, name: string): string | undefined {
    return args.flags.get(name)?.at(-1);
}

interface Resolved {
    quad: Quad;
    dir: string;
    run: RunFile;
    isLast: boolean;
}

/**
 * Copies a run file into the state folder. A branch's old tip is the run file's `oldTip` when it gives one
 * (a move already pushed); otherwise its ref, recorded once and never overwritten.
 */
function recordRun(cwd: string, dir: string, file: RunFile): RunFile {
    return updateRun(dir, { base: file.base, oldBase: null, branches: [], order: [] }, (run) => {
        run.base = file.base;
        run.oldBase = file.oldBase ? revParse(cwd, file.oldBase) : null;

        for (const b of file.branches) {
            const known = run.branches.find((x) => x.name === b.name);
            const given = b.oldTip ? revParse(cwd, b.oldTip) : undefined;

            if (known) {
                known.ref = b.ref;
                known.parent = b.parent;
                known.oldTip = given ?? known.oldTip ?? revParse(cwd, b.ref);
            } else {
                run.branches.push({
                    name: b.name,
                    ref: b.ref,
                    parent: b.parent ?? null,
                    oldTip: given ?? revParse(cwd, b.ref),
                });
            }
        }

        run.order = file.order?.length ? file.order : file.branches.map((b) => b.name);
    });
}

function resultTree(cwd: string, dir: string, spec: string): string {
    if (spec === "index") {
        const r = git(cwd, ["write-tree"]);

        if (r.status !== 0) {
            throw new InputError(`the index cannot be written as a tree (unmerged entries?): ${r.stderr.trim()}`);
        }

        return r.stdout.trim();
    }

    if (spec === "worktree") {
        const index = resolve(cwd, must(cwd, ["rev-parse", "--git-path", "index"]).trim());

        return withTempIndex(
            dir,
            (temp) => {
                const env = { GIT_INDEX_FILE: temp };
                must(cwd, ["add", "-A"], { env });

                return must(cwd, ["write-tree"], { env }).trim();
            },
            index
        );
    }

    return revParse(cwd, spec, "tree");
}

/** O, B, T, M and R of one layer, from the flags or the recorded run file. */
/** A relative `--run` path is read from the `-C` directory, like every other input. */
function runFlag(cwd: string, args: Args): string | undefined {
    const raw = flag(args, "--run");
    return raw ? resolve(cwd, raw) : undefined;
}

/** O, B, T, M and R of one layer. `recorded` is a run file already copied into the state folder (one snapshot per summary). */
export function resolveQuad(
    cwd: string,
    args: Args,
    mode: "plan" | "verify",
    layerOverride?: string,
    recorded?: RunFile
): Resolved {
    const baseRef = flag(args, "--base");

    if (!baseRef) {
        throw new InputError("--base <B> is required");
    }

    const trunk = revParse(cwd, baseRef);
    const dir = stateDir(cwd, trunk);
    const runPath = runFlag(cwd, args);
    let run: RunFile;
    let entry: RunBranch;

    if (runPath) {
        if (!existsSync(runPath)) {
            throw new InputError(`run file ${runPath} does not exist`);
        }

        run =
            recorded ??
            recordRun(cwd, dir, readJson<RunFile>(runPath, { base: baseRef, oldBase: null, branches: [], order: [] }));
        const name = layerOverride ?? flag(args, "--layer");
        const found = run.branches.find((b) => b.name === name);

        if (!found) {
            throw new InputError(`--layer ${name ?? "<missing>"} is not a branch of the run file`);
        }

        entry = found;
    } else {
        const branch = flag(args, "--branch");

        if (!branch) {
            throw new InputError("--branch <ref> or --run <run.json> is required");
        }

        const name = layerName(branch);
        const old = flag(args, "--old");
        run = updateRun(dir, { base: trunk, oldBase: null, branches: [], order: [] }, (r) => {
            let known = r.branches.find((b) => b.name === name);

            if (!known) {
                known = { name, ref: branch, parent: null };
                r.branches.push(known);
                r.order.push(name);
            }

            if (old) {
                known.oldTip = revParse(cwd, old);
            } else if (!known.oldTip) {
                if (mode === "verify") {
                    throw new InputError(`no recorded old tip for ${branch}; pass --old <T> or run plan first`);
                }

                known.oldTip = revParse(cwd, branch);
            }
        });
        entry = run.branches.find((b) => b.name === name)!;
    }

    const T = flag(args, "--old") ? revParse(cwd, flag(args, "--old")!) : entry.oldTip!;
    const parent = entry.parent ? (run.branches.find((b) => b.name === entry.parent) ?? null) : null;
    const fork = flag(args, "--fork");
    let O: string;
    let B = trunk;
    let invariant: Quad["parent"] = null;

    if (run.oldBase && runPath) {
        O = fork ? revParse(cwd, fork) : run.oldBase;

        if (parent?.oldTip && mode === "verify") {
            invariant = { name: parent.name, T: parent.oldTip, R: revParse(cwd, parent.ref, "tree") };
        }
    } else if (parent?.oldTip) {
        B = revParse(cwd, parent.ref);
        O = fork ? revParse(cwd, fork) : mergeBase(cwd, T, parent.oldTip);

        if (mode === "verify") {
            invariant = { name: parent.name, T: parent.oldTip, R: revParse(cwd, parent.ref, "tree") };
        }
    } else {
        O = fork ? revParse(cwd, fork) : mergeBase(cwd, T, B);
    }

    const merged = mergeTree(cwd, O, B, T);
    const R = mode === "plan" ? merged.tree : resultTree(cwd, dir, flag(args, "--result") ?? entry.ref);
    const order = run.order.length ? run.order : run.branches.map((b) => b.name);

    return {
        quad: { layer: entry.name, mode, O, B, T, M: merged.tree, R, conflicts: merged.conflicts, parent: invariant },
        dir,
        run,
        isLast: !runPath || order.at(-1) === entry.name,
    };
}

/** A deviation whose path is a site of a join finding, or that `ack --because` linked, has a settled cause: tier 3. */
function linkCauses(a: Analysis, causes: Array<{ path: string; because: string }>): void {
    const byPath = new Map<string, string[]>();
    const push = (path: string, id: string): void => {
        const list = byPath.get(path);

        if (list) {
            list.push(id);
        } else {
            byPath.set(path, [id]);
        }
    };

    for (const x of a.findings) {
        if (TABLE_CLASSES.has(x.class)) {
            continue;
        }

        for (const path of new Set(x.sites.map((s) => s.path))) {
            push(path, x.id);
        }
    }

    for (const c of causes) {
        push(c.path, c.because);
    }

    for (const f of a.findings) {
        if (f.class !== "ADAPTED") {
            continue;
        }

        f.causeLinks = [...new Set(byPath.get(f.path) ?? [])];

        if (f.causeLinks.length > 0) {
            f.tier = 3;
        }
    }
}

function unparsedRows(a: Analysis): void {
    for (const path of a.blind.unparsed) {
        a.add({
            key: path,
            tier: 1,
            class: "UNPARSED",
            kind: adapterFor(path)?.id ?? null,
            unit: null,
            path,
            sites: [{ path }],
            prints: a.prints(path),
            movedTo: [],
            successors: [],
            settledBy: `read it, then ack <id> --verdict ok --why "<path:line> ..."`,
            group: null,
            gateKind: null,
            importProved: false,
            uses: 0,
        });
    }
}

function testPaths(a: Analysis): string[] {
    const g0 = new Set<string>();

    for (const p of a.own) {
        if (a.trees.R.has(p) && a.role(p) === "test") {
            g0.add(p);
        }
    }

    for (const f of a.findings) {
        if (f.class === "STALE_TEST" && a.trees.R.has(f.path)) {
            g0.add(f.path);
        }
    }

    return [...g0].sort();
}

export function count(cwd: string, range: string): number {
    return Number(must(cwd, ["rev-list", "--count", range]).trim());
}

/** plan and verify: the whole analysis of one layer, written as `<layer>.<mode>.json`. */
export function analyzeLayer(
    cwd: string,
    args: Args,
    mode: "plan" | "verify",
    layer?: string
): { doc: Doc; a: Analysis } {
    const { quad, dir, isLast } = resolveQuad(cwd, args, mode, layer);
    const cfg = readConfig(cwd);
    const a = new Analysis(cwd, quad, cfg, dir);
    const ledger = loadLedger(dir);
    fileTable(a);
    reverse(a);
    orphanTargets(a);
    forward(a);
    staleFromR(a);
    unitGrain(a);
    ambient(a);

    if (mode === "plan") {
        watchList(a);
    }

    linkCauses(a, ledger.causes);
    const store = loadStore(dir);
    divergences(a, store);
    layerInvariant(a);
    lineAudit(a);
    causeScripts(a);
    unparsedRows(a);
    const gates = applicableGates(a, isLast);
    const g0 = testPaths(a);
    riseRule(a, gates, g0);
    applyLedger(a, ledger);
    const groups = groupsOf(a.findings);
    const views = gateViews(a, gates, ledger, g0);
    const { verdict, exit } = decide(mode, a.findings, groups, views, ledger);
    const branchCommits = count(cwd, `${quad.O}..${quad.T}`);
    const known = [...quad.conflicts.keys()].filter((p) =>
        store.records.some(
            (r) =>
                r.layer !== quad.layer &&
                r.path === p &&
                r.triple[0] === (a.trees.O.get(p) ?? null) &&
                r.triple[1] === (a.trees.B.get(p) ?? null) &&
                r.triple[2] === (a.trees.T.get(p) ?? null)
        )
    ).length;
    const treeFirst = (quad.conflicts.size > 0 && branchCommits >= 2) || known > 0;
    const c = counts(a.findings, groups);
    const doc: Doc = {
        schema: 1,
        mode,
        layer: quad.layer,
        refs: { O: quad.O, B: quad.B, T: quad.T, M: quad.M, R: quad.R },
        sizes: {
            baseCommits: count(cwd, `${quad.O}..${quad.B}`),
            branchCommits,
            ownPaths: a.own.size,
            ownDeleted: [...a.own].filter((p) => !a.trees.T.has(p)).length,
            bothChanged: [...a.own].filter((p) => a.trees.O.get(p) !== a.trees.B.get(p)).length,
            conflicts: quad.conflicts.size,
        },
        route: {
            take: treeFirst ? "tree-first" : "replay",
            why: treeFirst
                ? known > 0
                    ? `a transfer candidate covers ${known} conflict(s)`
                    : `${quad.conflicts.size} conflict(s) on a branch of ${branchCommits} commits`
                : quad.conflicts.size === 0
                  ? "no net conflict"
                  : "one commit: a plain replay meets the conflicts once",
        },
        watch: a.watch,
        alreadyUpstream: mode === "plan" ? alreadyUpstream(a) : [],
        store: { knownConflicts: known, ofConflicts: quad.conflicts.size },
        verdict,
        exit,
        tree: quad.R,
        counts: c,
        findings: a.findings,
        groups,
        gates: views,
        blind: a.blind,
        line: "",
    };
    doc.line =
        `${verdict} ${quad.layer} ${mode}: base +${doc.sizes.baseCommits}, branch ${branchCommits} commits, ` +
        `${a.own.size} own paths, ${quad.conflicts.size} conflict(s); open: tier 0 ${c.tier0}, tier 1 ${c.tier1}, ` +
        `tier 2 ${c.tier2.groups} group(s) (${c.tier2.findings}), tier 3 ${c.tier3}` +
        `${c.settled > 0 ? `, ${c.settled} settled` : ""}; route ${doc.route.take} (${doc.route.why})` +
        `${cfg.configured ? "" : "; gates are placeholders (no git.semantics config)"}.`;
    const docPath = join(dir, `${quad.layer}.${mode}.json`);

    if (mode === "verify" && verdict === "PASS") {
        storeRecords(a, { causes: ledger.causes, writeDoc: () => writeJson(docPath, doc) });
    } else {
        writeJson(docPath, doc);
    }

    return { doc, a };
}

interface SummaryRow {
    name: string;
    commits: number;
    ownPaths: number;
    bothChanged: number;
    conflicts: Record<string, number>;
    coveredByEarlier: number;
    covers: number;
}

/** `plan --run` with no --layer: one row per branch and the proposed order. Records every old tip once. */
export function runSummary(cwd: string, args: Args): { schema: 1; mode: "plan"; rows: SummaryRow[]; order: string[] } {
    const runPath = runFlag(cwd, args)!;
    const baseRef = flag(args, "--base");

    if (!baseRef) {
        throw new InputError("--base <B> is required");
    }

    if (!existsSync(runPath)) {
        throw new InputError(`run file ${runPath} does not exist`);
    }

    const file = readJson<RunFile>(runPath, { base: baseRef, oldBase: null, branches: [], order: [] });
    const recorded = recordRun(cwd, stateDir(cwd, revParse(cwd, baseRef)), file);
    const names = file.branches.map((b) => b.name);
    const triples = new Map<string, Set<string>>();
    const rows: SummaryRow[] = [];
    let order: string[] = names;

    for (const name of names) {
        const { quad, run } = resolveQuad(cwd, args, "plan", name, recorded);
        order = run.order.length ? run.order : names;
        const [O, B, T] = [lsTree(cwd, quad.O), lsTree(cwd, quad.B), lsTree(cwd, quad.T)];
        const own = [...new Set([...O.keys(), ...T.keys()])].filter((p) => O.get(p) !== T.get(p));
        const conflicts: Record<string, number> = {};
        const mine = new Set<string>();

        for (const [p, type] of quad.conflicts) {
            conflicts[type] = (conflicts[type] ?? 0) + 1;
            mine.add([p, O.get(p), B.get(p), T.get(p)].join("\0"));
        }

        triples.set(name, mine);
        rows.push({
            name,
            commits: count(cwd, `${quad.O}..${quad.T}`),
            ownPaths: own.length,
            bothChanged: own.filter((p) => O.get(p) !== B.get(p)).length,
            conflicts,
            coveredByEarlier: 0,
            covers: 0,
        });
    }

    const ranked = order.filter((n) => triples.has(n));

    for (const row of rows) {
        const mine = triples.get(row.name)!;
        const earlier = ranked.slice(0, ranked.indexOf(row.name));
        row.coveredByEarlier = [...mine].filter((t) => earlier.some((e) => triples.get(e)!.has(t))).length;
        row.covers = [...triples]
            .filter(([n]) => n !== row.name)
            .reduce((sum, [, set]) => sum + [...set].filter((t) => mine.has(t)).length, 0);
    }

    // Bottom first: a layer waits until its parent is placed, and among the ready layers the widest cover goes first.
    const parentOf = new Map<string, string | null>(recorded.branches.map((b) => [b.name, b.parent]));
    const covers = new Map<string, number>(rows.map((r) => [r.name, r.covers]));
    const proposed: string[] = [];
    const waiting = [...ranked];

    while (waiting.length > 0) {
        const ready = waiting.filter((n) => {
            const parent = parentOf.get(n);

            return !parent || !triples.has(parent) || proposed.includes(parent);
        });
        // A parent cycle in the run file leaves nothing ready: keep the order that came in.
        const pool = ready.length > 0 ? ready : waiting;
        const next = pool.reduce((best, n) => (covers.get(n)! > covers.get(best)! ? n : best));
        proposed.push(next);
        waiting.splice(waiting.indexOf(next), 1);
    }

    return { schema: 1, mode: "plan", rows, order: proposed };
}

function renderSummary(s: { rows: SummaryRow[]; order: string[] }): string {
    const lines = s.rows.map(
        (r) =>
            `${r.name}: ${r.commits} commits, ${r.ownPaths} own paths, ${r.bothChanged} both-changed, conflicts ${
                Object.entries(r.conflicts)
                    .map(([t, n]) => `${t} ${n}`)
                    .join(", ") || "0"
            }, ${r.coveredByEarlier} covered by an earlier branch, covers ${r.covers} of the others`
    );

    return `${[...lines, `order: ${s.order.join(", ")}`].join("\n")}\n`;
}

function main(argv: string[]): number {
    const args = parseArgs(argv);
    const cwd = resolve(flag(args, "-C") ?? process.cwd());
    const json = args.flags.has("--json");
    const max = Number(flag(args, "--max") ?? 25);

    if (args.cmd === "plan" && flag(args, "--run") && !flag(args, "--layer")) {
        const summary = runSummary(cwd, args);
        process.stdout.write(json ? `${JSON.stringify(summary, null, 2)}\n` : renderSummary(summary));

        return 0;
    }

    if (args.cmd === "plan" || args.cmd === "verify") {
        const { doc } = analyzeLayer(cwd, args, args.cmd);
        process.stdout.write(json ? `${JSON.stringify(doc, null, 2)}\n` : renderText(doc, max));

        return doc.exit;
    }

    if (args.cmd === "show") {
        const file = flag(args, "--file");
        const lines = Number(flag(args, "--lines") ?? 80);
        const id = args.positional[0];

        if (!file && !id) {
            throw new InputError("show needs <id> or --file <path>");
        }

        const text = file ? showFile(cwd, file, lines) : showId(cwd, id!, lines);
        process.stdout.write(json ? `${JSON.stringify({ target: file ?? id, text }, null, 2)}\n` : text);

        return 0;
    }

    if (args.cmd === "ack") {
        const target = args.positional[0];

        if (!target) {
            throw new InputError("ack needs <id>, gate:<id> or <path>");
        }

        process.stdout.write(ack(cwd, target, args.flags));

        return 0;
    }

    if (args.cmd === "transfer") {
        const from = args.flags.get("--from") ?? [];
        const to = flag(args, "--to");

        if (from.length === 0 || !to) {
            throw new InputError("transfer needs --from <layer> and --to <layer>");
        }

        const dir = transferDir(cwd, from, to);

        if (!dir) {
            throw new InputError(`no state folder holds layer ${to} and stored records of ${from.join(", ")}`);
        }

        const layerArgs = parseArgs(["plan", "--base", basename(dir), "--run", join(dir, "run.json"), "--layer", to]);
        const { doc, a } = analyzeLayer(cwd, layerArgs, "plan");
        const result = transfer(a, doc, from);
        process.stdout.write(json ? `${JSON.stringify(result, null, 2)}\n` : renderTransfer(result));

        return 0;
    }

    process.stderr.write(USAGE);

    return 3;
}

if (import.meta.main) {
    try {
        process.exit(main(process.argv.slice(2)));
    } catch (err) {
        if (err instanceof InputError) {
            process.stderr.write(`rebase-semantics: ${err.message}\n`);
            process.exit(3);
        }

        if (err instanceof IncompleteAnalysis) {
            process.stderr.write(`rebase-semantics: ${err.message}\n`);
            process.exit(5);
        }

        throw err;
    }
}
