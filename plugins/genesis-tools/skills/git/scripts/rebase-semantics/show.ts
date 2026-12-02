import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapterFor, changeKind, matchUnit, type Unit } from "./adapters";
import type { Finding } from "./analyze";
import { Blobs, git, InputError, lsTree, shaOf } from "./git";
import { type Doc, type GroupView, PATH_LINE } from "./report";
import { loadStore, now, readJson, stateDirs, updateLedger } from "./state";

export interface Located {
    dir: string;
    doc: Doc;
}

/** Every plan and verify document of the clone, newest first. */
export function documents(cwd: string): Located[] {
    const out: Array<Located & { at: number }> = [];

    for (const dir of stateDirs(cwd)) {
        for (const name of readdirSync(dir)) {
            if (name.endsWith(".plan.json") || name.endsWith(".verify.json")) {
                const path = join(dir, name);
                out.push({ dir, doc: readJson<Doc>(path, {} as Doc), at: statSync(path).mtimeMs });
            }
        }
    }

    return out.sort((a, b) => b.at - a.at);
}

/** An exact id in any document wins (newest first); a prefix must name one id across all documents. */
function findById(cwd: string, id: string): { at: Located; finding: Finding | null; group: GroupView | null } {
    const docs = documents(cwd);
    const lookup = (
        match: (x: string) => boolean
    ): Array<{ at: Located; finding: Finding | null; group: GroupView | null }> =>
        docs.flatMap((at) => {
            const finding = at.doc.findings?.find((f) => match(f.id)) ?? null;
            const group = at.doc.groups?.find((g) => match(g.id)) ?? null;
            return finding || group ? [{ at, finding, group }] : [];
        });
    const exact = lookup((x) => x === id);

    if (exact[0]) {
        return exact[0];
    }

    const byPrefix = lookup((x) => x.startsWith(id));
    const ids = new Set(
        docs.flatMap((at) => [
            ...(at.doc.findings ?? []).filter((f) => f.id.startsWith(id)).map((f) => f.id),
            ...(at.doc.groups ?? []).filter((g) => g.id.startsWith(id)).map((g) => g.id),
        ])
    );

    if (ids.size > 1) {
        throw new InputError(
            `the prefix ${id} names ${ids.size} ids (${[...ids].slice(0, 5).join(", ")}); give more characters`
        );
    }

    if (byPrefix[0]) {
        return byPrefix[0];
    }

    throw new InputError(`no plan or verify document holds the id ${id}`);
}

/** `ack <id> --verdict`, `ack gate:<id>` and `ack <path> --because`. */
export function ack(cwd: string, target: string, flags: Map<string, string[]>): string {
    const get = (name: string): string | undefined => flags.get(name)?.at(-1);

    if (target.startsWith("gate:")) {
        const exit = get("--exit");
        const tree = get("--tree");
        const log = get("--log");

        if (exit === undefined || !tree || !log) {
            throw new InputError("ack gate:<id> needs --exit <n> --tree <oid> --log <file>");
        }

        if (!/^\d+$/.test(exit)) {
            throw new InputError(`--exit must be a whole exit status such as 0 or 1, got "${exit}"`);
        }

        if (git(cwd, ["cat-file", "-t", tree]).stdout.trim() !== "tree") {
            throw new InputError(`${tree} is not a tree`);
        }

        if (!existsSync(log)) {
            throw new InputError(`the log ${log} does not exist`);
        }

        // A gate result is a fact about the tree: every run folder with a document for it gets the record.
        const forTree = documents(cwd).filter((d) => d.doc.tree === tree);
        const dirs = [...new Set(forTree.map((d) => d.dir))];
        const id = target.slice(5);
        // The receipt names the command and paths the document's gate had, so it cannot close a changed gate.
        const named = forTree.flatMap((d) => d.doc.gates ?? []).find((g) => g.id === id);

        if (dirs.length === 0) {
            throw new InputError(`no plan or verify document is for tree ${tree}; run verify on that tree first`);
        }

        for (const dir of dirs) {
            updateLedger(dir, (ledger) => {
                ledger.gates.push({
                    id,
                    exit: Number(exit),
                    tree,
                    log,
                    at: now(),
                    ...(named ? { cmd: named.cmd, paths: named.paths } : {}),
                });
            });
        }

        return `recorded gate ${target.slice(5)} exit ${exit} on tree ${tree}\n`;
    }

    const because = get("--because");

    if (because) {
        const at = documents(cwd).find((d) => d.doc.findings?.some((f) => f.path === target)) ?? documents(cwd)[0];

        if (!at) {
            throw new InputError("no plan or verify document yet");
        }

        updateLedger(at.dir, (ledger) => {
            ledger.causes.push({ path: target, because, why: get("--why") ?? null, layer: at.doc.layer, at: now() });
        });

        return `recorded: ${target} was edited because of ${because}\n`;
    }

    const verdict = get("--verdict");
    const why = get("--why");

    if (verdict !== "ok" && verdict !== "fixed" && verdict !== "intended") {
        throw new InputError("--verdict must be ok, fixed or intended");
    }

    if (!why) {
        throw new InputError("--why <sentence> is required");
    }

    const { at, finding, group } = findById(cwd, target);
    const tier = finding?.tier ?? 2;

    if (tier === 0 && verdict === "ok") {
        throw new InputError("a tier 0 row closes by a fix or by --verdict intended, never ok");
    }

    if (tier === 1 && !PATH_LINE.test(why)) {
        throw new InputError("a tier 1 verdict's --why must name path:line");
    }

    if (finding && tier === 0 && verdict === "fixed") {
        const newest = readJson<Doc | null>(join(at.dir, `${at.doc.layer}.verify.json`), null);

        if (!newest) {
            throw new InputError(
                `no verify document for ${at.doc.layer}; run verify on the fixed tree first, or ack --verdict intended`
            );
        }

        const still = newest.findings?.find((f) => f.id === finding.id);

        if (still && still.prints.R === finding.prints.R) {
            throw new InputError(
                `the newest verify of ${at.doc.layer} still holds ${finding.id} with the same R print; a fix must change R: fix it and run verify again, or ack --verdict intended`
            );
        }
    }

    const id = finding?.id ?? group!.id;
    updateLedger(at.dir, (ledger) => {
        ledger.verdicts[id] = {
            verdict,
            why,
            rPrint: finding ? finding.prints.R : group!.print,
            layer: at.doc.layer,
            tier,
            class: finding?.class ?? group!.class,
            at: now(),
        };
    });

    return `recorded ${verdict} for ${id} (${finding?.class ?? group!.class}) on ${at.doc.layer}\n`;
}

/** An order-sensitive line diff (longest common subsequence): a swap of two lines shows as a change. */
function lineDiff(before: string, after: string): string[] {
    const x = before.split("\n");
    const y = after.split("\n");

    if (x.length * y.length > 4_000_000) {
        return multisetDiff(before, after);
    }

    const lcs: Uint32Array[] = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));

    for (let i = x.length - 1; i >= 0; i--) {
        for (let j = y.length - 1; j >= 0; j--) {
            lcs[i]![j] = x[i] === y[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
        }
    }

    const out: string[] = [];
    let i = 0;
    let j = 0;

    while (i < x.length && j < y.length) {
        if (x[i] === y[j]) {
            i++;
            j++;
        } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
            out.push(`- ${x[i++]}`);
        } else {
            out.push(`+ ${y[j++]}`);
        }
    }

    out.push(...x.slice(i).map((l) => `- ${l}`), ...y.slice(j).map((l) => `+ ${l}`));

    return out;
}

/** Lines of `after` not in `before` (+) and of `before` not in `after` (-), as multisets: the fallback for huge texts. */
function multisetDiff(before: string, after: string): string[] {
    const count = (t: string): Map<string, number> => {
        const m = new Map<string, number>();

        for (const l of t.split("\n")) {
            m.set(l, (m.get(l) ?? 0) + 1);
        }

        return m;
    };
    const b = count(before);
    const a = count(after);
    const out: string[] = [];

    for (const l of before.split("\n")) {
        if ((a.get(l) ?? 0) < (b.get(l) ?? 0)) {
            out.push(`- ${l}`);
            b.set(l, (b.get(l) ?? 0) - 1);
        }
    }

    const b2 = count(before);

    for (const l of after.split("\n")) {
        if ((b2.get(l) ?? 0) < (a.get(l) ?? 0)) {
            out.push(`+ ${l}`);
            a.set(l, (a.get(l) ?? 0) - 1);
        }
    }

    return out;
}

function unitText(text: string | null, unit: Unit | undefined): string {
    if (!text || !unit) {
        return "";
    }

    return text
        .split("\n")
        .slice(unit.start - 1, unit.end)
        .join("\n");
}

function parseBlob(dir: string, blobs: Blobs, sha: string | null, path: string): Unit[] {
    const adapter = adapterFor(path);

    if (!sha || !adapter) {
        return [];
    }

    const ext = /\.([\w]+)$/.exec(path)?.[1] ?? "ts";
    const cached = join(dir, "blobs", `${sha}.${ext}`);

    if (existsSync(cached)) {
        return adapter.units([cached]).get(cached) ?? [];
    }

    const scratch = mkdtempSync(join(tmpdir(), "gt-show-"));
    const file = join(scratch, `${sha}.${ext}`);

    try {
        writeFileSync(file, blobs.text(sha) ?? "");

        return adapter.units([file]).get(file) ?? [];
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}

function baseCommits(cwd: string, doc: Doc, path: string, name?: string): string[] {
    const args = ["log", "--format=%h %s", `${doc.refs.O}..${doc.refs.B}`];

    if (name && /^[\w$]{3,}$/.test(name)) {
        args.push(`-S${name}`);
    }

    return git(cwd, [...args, "--", path])
        .stdout.split("\n")
        .filter(Boolean)
        .slice(0, 5);
}

/** `show <id>`: the unit at O, B, T, R, only the lines that differ; base commits; sites; successors; the fix or ack line. */
export function showId(cwd: string, id: string, maxLines: number): string {
    const { at, finding, group } = findById(cwd, id);
    const doc = at.doc;

    if (!finding) {
        return `${group!.id} ${group!.class} group ${group!.key}: ${group!.findings.length} finding(s): ${group!.findings.join(", ")}\nclose: a covering gate green on ${doc.tree}, or ack ${group!.id} --verdict ok --why "<sentence>"\n`;
    }

    const blobs = new Blobs(cwd);

    if (finding.class === "LYING_MOCK" && finding.unit) {
        return showMock(cwd, at, finding, blobs, maxLines);
    }

    const [file, unitKey] = (finding.unit ?? finding.path).split("#");
    const target = unitKey ? file! : finding.path;
    const trees = { O: doc.refs.O, B: doc.refs.B, T: doc.refs.T, M: doc.refs.M, R: doc.refs.R };
    const entries = Object.fromEntries(
        Object.entries(trees).map(([k, t]) => [k, shaOf(lsTree(cwd, t).get(target))])
    ) as Record<keyof typeof trees, string | null>;
    blobs.load(Object.values(entries));
    const out: string[] = [
        `${finding.tier} ${finding.id} ${finding.class}${finding.kind ? ` ${finding.kind}` : ""} ${finding.unit ?? finding.path}${finding.verdict ? ` [${finding.verdict.verdict}: ${finding.verdict.why}]` : ""}`,
    ];
    const text = (k: keyof typeof trees): string => {
        if (!unitKey) {
            return blobs.text(entries[k]) ?? "";
        }

        const units = parseBlob(at.dir, blobs, entries[k], target);

        return unitText(
            blobs.text(entries[k]),
            units.find((u) => u.key === unitKey)
        );
    };
    const [o, b, t, r] = [text("O"), text("B"), text("T"), text("R")];
    const sections: Array<[string, string, string]> =
        finding.class === "ADAPTED"
            ? [["deviation M->R", text("M"), r]]
            : [
                  ["base O->B", o, b],
                  ["branch O->T", o, t],
                  ["result B->R", b, r],
              ];
    let budget = maxLines;

    for (const [label, before, after] of sections) {
        const diff = lineDiff(before, after);

        if (diff.length === 0 || budget <= 0) {
            continue;
        }

        out.push(`${label} (${target}${unitKey ? `#${unitKey}` : ""}):`, ...diff.slice(0, budget).map((l) => `  ${l}`));
        budget -= diff.length;
    }

    const commits = baseCommits(cwd, doc, target, unitKey?.split(".").at(-1));

    if (commits.length > 0) {
        out.push("base commits:", ...commits.map((c) => `  ${c}`));
    }

    out.push(
        "sites:",
        ...finding.sites
            .slice(0, 10)
            .map((s) => `  ${s.path}${s.line ? `:${s.line}` : ""}${s.text ? `  ${s.text}` : ""}`)
    );

    if (finding.movedTo.length > 0) {
        out.push(`movedTo: ${finding.movedTo.join(", ")}`);
    }

    if (finding.successors.length > 0) {
        out.push("successors:", ...finding.successors.map((s) => `  ${s}`));
    }

    if (finding.causeLinks.length > 0) {
        out.push(`cause links: ${finding.causeLinks.join(", ")}`);
    }

    out.push(`settle: ${finding.settledBy}`);

    return `${out.join("\n")}\n`;
}

/** `show <id>` on a LYING_MOCK row: the export change of the mocked module, not the test file's diff. */
function showMock(cwd: string, at: Located, finding: Finding, blobs: Blobs, maxLines: number): string {
    const doc = at.doc;
    const target = finding.unit!;
    const side = finding.kind === "branch" ? "T" : "B";
    const [o, x] = [doc.refs.O, doc.refs[side]].map((t) => shaOf(lsTree(cwd, t).get(target)));
    blobs.load([o ?? null, x ?? null]);
    const [uo, ux] = [o ?? null, x ?? null].map((sha) => parseBlob(at.dir, blobs, sha, target));
    const top = (units: Unit[]): Unit[] => units.filter((u) => u.exported && !u.parent);
    const lost: string[] = [];
    const changed: string[] = [];
    const diff: string[] = [];

    for (const u of top(uo!)) {
        const kind = changeKind(u, ux!);

        if (!kind) {
            continue;
        }

        (kind === "gone" || kind === "renamed" ? lost : changed).push(`${u.name} (${kind})`);
        diff.push(...lineDiff(unitText(blobs.text(o), u), unitText(blobs.text(x), matchUnit(u, ux!))));
    }

    const before = new Set(top(uo!).map((u) => u.name));
    const added = [...new Set(top(ux!).map((u) => u.name))].filter((n) => !before.has(n));
    const out = [
        `${finding.tier} ${finding.id} LYING_MOCK ${finding.kind} ${target}${finding.verdict ? ` [${finding.verdict.verdict}: ${finding.verdict.why}]` : ""}`,
        `exports of ${target}, ${side === "B" ? "base O->B" : "branch O->T"}:`,
        `  lost: ${lost.join(", ") || "-"}`,
        `  added: ${added.join(", ") || "-"}`,
        `  changed: ${changed.join(", ") || "-"}`,
        ...diff.slice(0, maxLines).map((l) => `  ${l}`),
        `mock: ${finding.sites.map((s) => `${s.path}${s.line ? `:${s.line}` : ""}`).join(", ")}`,
        ...baseCommits(cwd, doc, target).map((c) => `  base commit ${c}`),
        `settle: ${finding.settledBy}`,
    ];

    return `${out.join("\n")}\n`;
}

/** `show --file <path>` at a conflict: the units both sides changed, the base commits for each, the stored result. */
export function showFile(cwd: string, path: string, maxLines: number): string {
    const at = documents(cwd).find((d) => d.doc.findings?.some((f) => f.path === path));

    if (!at) {
        throw new InputError(`no plan or verify document names ${path}; run plan first`);
    }

    const doc = at.doc;
    const blobs = new Blobs(cwd);
    const entry = (tree: string): string | null => lsTree(cwd, tree).get(path) ?? null;
    const [o, b, t] = [entry(doc.refs.O), entry(doc.refs.B), entry(doc.refs.T)];
    blobs.load([shaOf(o ?? undefined), shaOf(b ?? undefined), shaOf(t ?? undefined)]);
    const [uo, ub, ut] = [o, b, t].map((e) => parseBlob(at.dir, blobs, shaOf(e ?? undefined), path));
    const out: string[] = [
        `${path} in ${doc.layer}: O ${o ? "present" : "absent"}, B ${b ? "present" : "absent"}, T ${t ? "present" : "absent"}`,
    ];
    let budget = maxLines;

    for (const u of uo!) {
        const kb = changeKind(u, ub!);
        const kt = changeKind(u, ut!);

        if (!kb || !kt || budget <= 0) {
            continue;
        }

        const name = u.key.split(".").at(-1)!;
        out.push(`unit ${u.key}: base ${kb}, branch ${kt}`);
        const unitAt = (units: Unit[], e: string | null): string =>
            unitText(
                blobs.text(shaOf(e ?? undefined)),
                units.find((x) => x.key === u.key)
            );
        const base = lineDiff(unitAt(uo!, o), unitAt(ub!, b));
        const branch = lineDiff(unitAt(uo!, o), unitAt(ut!, t));
        out.push(...base.slice(0, budget).map((l) => `  base   ${l}`));
        budget -= base.length;
        out.push(...branch.slice(0, Math.max(0, budget)).map((l) => `  branch ${l}`));
        budget -= branch.length;
        out.push(...baseCommits(cwd, doc, path, name).map((c) => `  base commit ${c}`));
    }

    if (!t && o) {
        out.push("the branch deleted this file; the base's change to it:");
        out.push(
            ...lineDiff(blobs.text(shaOf(o)) ?? "", blobs.text(shaOf(b ?? undefined)) ?? "")
                .slice(0, Math.max(0, budget))
                .map((l) => `  ${l}`)
        );
    }

    if (!b && o) {
        out.push("the base deleted this file; the branch's change to it:");
        out.push(
            ...lineDiff(blobs.text(shaOf(o)) ?? "", blobs.text(shaOf(t ?? undefined)) ?? "")
                .slice(0, Math.max(0, budget))
                .map((l) => `  ${l}`)
        );
    }

    const finding = doc.findings.find((f) => f.path === path && (f.class === "ORPHANED" || f.class === "COLLISION"));

    if (finding?.movedTo.length) {
        out.push(`movedTo: ${finding.movedTo.join(", ")}`);
    }

    if (finding?.successors.length) {
        out.push("successors:", ...finding.successors.map((s) => `  ${s}`));
    }

    const stored = loadStore(at.dir).records.filter(
        (r) => r.path === path && r.triple[0] === o && r.triple[1] === b && r.triple[2] === t
    );

    for (const r of stored) {
        out.push(
            `stored result from ${r.layer}: ${r.result ?? "deleted"} (git cat-file -p ${shaOf(r.result ?? undefined) ?? "-"})`
        );
    }

    out.push(`commits of the base on this file:`, ...baseCommits(cwd, doc, path).map((c) => `  ${c}`));

    return `${out.join("\n")}\n`;
}
