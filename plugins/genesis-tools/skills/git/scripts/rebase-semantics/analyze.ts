import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Role, roleOf, type TreeView, type Unit } from "./adapters";
import {
    Blobs,
    type CommitRef,
    type ConflictType,
    git,
    lastTouch,
    lineCounts,
    lsTree,
    must,
    pathsTouched,
    shaOf,
    type TreeMap,
} from "./git";
import { type SemanticsConfig, type VerdictRecord, writeAtomic } from "./state";

export type TreeName = "O" | "B" | "T" | "M" | "R";

export interface Quad {
    layer: string;
    mode: "plan" | "verify";
    O: string;
    B: string;
    T: string;
    /** Trees. In `plan`, R is M. */
    M: string;
    R: string;
    conflicts: Map<string, ConflictType>;
    /** Stack on one trunk move: the parent's old tip and its result, for the layer invariant. */
    parent: { name: string; T: string; R: string } | null;
}

export interface Site {
    path: string;
    line?: number;
    text?: string;
}

export interface Prints {
    O: string | null;
    B: string | null;
    T: string | null;
    R: string | null;
}

export interface Finding {
    id: string;
    tier: 0 | 1 | 2 | 3;
    class: string;
    kind: string | null;
    unit: string | null;
    /** The file the row is about: the target of a join, the path of a table row. */
    path: string;
    sites: Site[];
    prints: Prints;
    cause: CommitRef | null;
    causeLinks: string[];
    movedTo: string[];
    successors: string[];
    settledBy: string;
    inheritedFrom: string | null;
    verdict: VerdictRecord | null;
    /** Tier 2 group key; rows of one group close together. */
    group: string | null;
    /** The kind a gate must `see` to decide the row (gone, interface, body, both, stale-test, dangling, ...). */
    gateKind: string | null;
    importProved: boolean;
    uses: number;
    lineAudit?: unknown;
}

/** The unit-cache key and blob file name of one blob read as one file type. */
function unitKey(sha: string, path: string): string {
    return `${sha}.${/\.([\w]+)$/.exec(path)?.[1] ?? "ts"}`;
}

export function sha1(parts: Array<string | null>): string {
    return createHash("sha1")
        .update(parts.map((p) => p ?? "").join("\0"))
        .digest("hex");
}

export class Analysis {
    readonly trees: Record<TreeName, TreeMap>;
    readonly views: Record<TreeName, TreeView>;
    readonly blobs: Blobs;
    readonly own = new Set<string>();
    readonly findings: Finding[] = [];
    readonly blind = { unparsed: [] as string[], unresolvedOnBothTrees: 0, nameOnly: 0 };
    private readonly unparsedSeen = new Set<string>();
    readonly watch: string[] = [];
    private baseTouchMap: Map<string, CommitRef> | null = null;
    /** Keyed by blob and parser mode (`<sha>.<ext>`): the same bytes can parse differently as .ts and .tsx. */
    private unitCache = new Map<string, Unit[] | null>();
    private byId = new Map<string, Finding>();

    constructor(
        readonly cwd: string,
        readonly quad: Quad,
        readonly cfg: SemanticsConfig,
        readonly dir: string
    ) {
        this.blobs = new Blobs(cwd);
        const O = lsTree(cwd, quad.O);
        const B = lsTree(cwd, quad.B);
        const T = lsTree(cwd, quad.T);
        const M = lsTree(cwd, quad.M);
        const R = quad.R === quad.M ? M : lsTree(cwd, quad.R);
        this.trees = { O, B, T, M, R };
        this.views = {
            O: this.view("O"),
            B: this.view("B"),
            T: this.view("T"),
            M: this.view("M"),
            R: quad.R === quad.M ? this.view("M") : this.view("R"),
        };

        for (const p of new Set([...O.keys(), ...T.keys()])) {
            if (O.get(p) !== T.get(p)) {
                this.own.add(p);
            }
        }
    }

    private view(name: TreeName): TreeView {
        const files = this.trees[name];

        return {
            name,
            files,
            read: (path) => this.blobs.text(shaOf(files.get(path))),
            memo: new Map(),
        };
    }

    text(tree: TreeName, path: string): string | null {
        return this.blobs.text(shaOf(this.trees[tree].get(path)));
    }

    role(path: string): Role {
        return roleOf(path, this.cfg.roles, this.cfg.generated.globs);
    }

    /** The last base commit (O..B) that touched a path. */
    baseCause(path: string): CommitRef | null {
        if (!this.baseTouchMap) {
            this.baseTouchMap = lastTouch(this.cwd, `${this.quad.O}..${this.quad.B}`);
        }

        return this.baseTouchMap.get(path) ?? null;
    }

    /** Units of a blob, parsed once per run; null = the file did not parse. */
    unitsOf(sha: string | null, path: string, units: (files: string[]) => Map<string, Unit[]>): Unit[] | null {
        if (!sha) {
            return [];
        }

        const key = unitKey(sha, path);

        if (!this.unitCache.has(key)) {
            this.parseUnits([[sha, path]], units);
        }

        const list = this.unitCache.get(key) ?? null;

        // The cache is shared by every path with these bytes: each path that reads a failed parse is unparsed.
        if (!list) {
            this.markUnparsed(path);
        }

        return list;
    }

    /** Writes each blob once as `<sha>.<ext>` and parses all of them in one batch. */
    parseUnits(items: Array<[string, string]>, units: (files: string[]) => Map<string, Unit[]>): void {
        const todo = items.filter(([sha, path]) => sha && !this.unitCache.has(unitKey(sha, path)));
        this.blobs.load(todo.map(([sha]) => sha));
        const files = new Map<string, { key: string; path: string }>();

        for (const [sha, path] of todo) {
            const key = unitKey(sha, path);
            const file = join(this.dir, "blobs", key);

            const text = this.blobs.text(sha);

            if (text === null) {
                // A missing object is not an empty file: nothing to write or parse, the path is unparsed.
                this.unitCache.set(key, null);

                this.markUnparsed(path);
                continue;
            }

            if (!existsSync(file)) {
                writeAtomic(file, text);
            }

            files.set(file, { key, path });
        }

        if (files.size === 0) {
            return;
        }

        const parsed = units([...files.keys()]);

        for (const [file, { key, path }] of files) {
            const list = parsed.get(file) ?? null;
            this.unitCache.set(key, list);

            if (!list) {
                this.markUnparsed(path);
            }
        }

        for (const [sha, path] of todo) {
            if (!this.unitCache.get(unitKey(sha, path))) {
                this.markUnparsed(path);
            }
        }
    }

    /** Lists a path as unparsed once: the set answers the check, the list keeps the report order. */
    private markUnparsed(path: string): void {
        if (!this.unparsedSeen.has(path)) {
            this.unparsedSeen.add(path);
            this.blind.unparsed.push(path);
        }
    }

    prints(path: string): Prints {
        return {
            O: shaOf(this.trees.O.get(path)),
            B: shaOf(this.trees.B.get(path)),
            T: shaOf(this.trees.T.get(path)),
            R: shaOf(this.trees.R.get(path)),
        };
    }

    add(
        f: Omit<Finding, "id" | "causeLinks" | "inheritedFrom" | "verdict" | "cause"> & {
            key: string;
            cause?: CommitRef | null;
            causeLinks?: string[];
        }
    ): Finding {
        const { key, ...rest } = f;
        const finding: Finding = {
            ...rest,
            id: sha1([f.class, key, f.prints.O, f.prints.B, f.prints.T]).slice(0, 12),
            cause: f.cause ?? this.baseCause(f.path),
            causeLinks: f.causeLinks ?? [],
            inheritedFrom: null,
            verdict: null,
        };

        const known = this.byId.get(finding.id);

        if (known) {
            return known;
        }

        this.byId.set(finding.id, finding);
        this.findings.push(finding);

        return finding;
    }
}

/** Rows of the file table (3.A); every other class is a join finding whose sites can carry a cause. */
export const TABLE_CLASSES = new Set([
    "REVERT",
    "LOST",
    "INVENTED",
    "ADAPTED",
    "COLLISION",
    "ORPHANED",
    "MARKER",
    "GENERATED",
    "LAYER_LEAK",
    "BOTH",
    "BASE_DROPPED",
    "BRANCH_DROPPED",
    "UNPARSED",
]);

const HARD_FIX = "a fix, or `ack <id> --verdict intended --why`";
const MARKER_RE = /^(<{7,}|>{7,}) /m;

/** Lines the base removed (O minus B) that R holds more often than M: old content came back. */
export function reAddedLines(a: Analysis, path: string): string[] {
    const removed = lineCounts(a.text("O", path));
    const atB = lineCounts(a.text("B", path));
    const atM = lineCounts(a.text("M", path));
    const atR = lineCounts(a.text("R", path));
    const back: string[] = [];

    for (const [line, n] of removed) {
        if (n - (atB.get(line) ?? 0) > 0 && (atR.get(line) ?? 0) > (atM.get(line) ?? 0)) {
            back.push(line);
        }
    }

    return back;
}

/** 3.A: the file table over the whole tree (P on M, V on R). */
export function fileTable(a: Analysis): void {
    const { O, B, T, M, R } = a.trees;
    const verify = a.quad.mode === "verify";
    const scope = new Set<string>();

    for (const p of new Set([...O.keys(), ...B.keys(), ...T.keys(), ...M.keys(), ...R.keys()])) {
        if (T.get(p) !== O.get(p) || R.get(p) !== B.get(p) || R.get(p) !== M.get(p) || a.quad.conflicts.has(p)) {
            scope.add(p);
        }
    }

    const deviations = [...scope].filter((p) => !a.quad.conflicts.has(p) && R.get(p) !== M.get(p));
    a.blobs.load(
        deviations
            .flatMap((p) => [O, B, M, R].map((t) => shaOf(t.get(p))))
            .concat([...a.quad.conflicts.keys()].map((p) => shaOf(R.get(p))))
            .concat(verify ? [...a.own].map((p) => shaOf(R.get(p))) : [])
    );

    for (const p of [...scope].sort()) {
        const conflict = a.quad.conflicts.get(p);
        const [o, b, t, m, r] = [O.get(p), B.get(p), T.get(p), M.get(p), R.get(p)];
        const role = a.role(p);

        if (role === "lock" || role === "generated") {
            if (conflict || r !== m || (o !== b && o !== t)) {
                // Master 13.6: until the regenerate gate is green on R, a merged generated file is not only counted.
                a.add({
                    key: p,
                    tier: verify ? 2 : 3,
                    class: "GENERATED",
                    kind: role,
                    unit: null,
                    path: p,
                    sites: [{ path: p }],
                    prints: a.prints(p),
                    movedTo: [],
                    successors: [],
                    settledBy: `regenerate it, never merge it: the regenerate gate (${a.cfg.generated.regenerate ?? "<regenerate command>"}) green on this tree`,
                    group: verify ? "GENERATED" : null,
                    gateKind: null,
                    importProved: false,
                    uses: 0,
                });
            }

            continue;
        }

        if (!conflict && r === m) {
            // A marker the branch already committed replays cleanly (R equals M) but still ships. Git left no conflict
            // here, so the line may be meant (a Markdown example, a fixture): a reviewed verdict, not a hard failure.
            if (verify && r && a.own.has(p) && MARKER_RE.test(a.text("R", p) ?? "")) {
                a.add({
                    key: p,
                    unit: null,
                    path: p,
                    sites: [{ path: p }],
                    prints: a.prints(p),
                    movedTo: [],
                    successors: [],
                    group: null,
                    gateKind: null,
                    importProved: false,
                    uses: 0,
                    tier: 1,
                    class: "MARKER",
                    kind: null,
                    settledBy: `show --file ${p}, then a fix, or \`ack <id> --verdict intended --why\` for an example`,
                });
            }

            continue;
        }

        const base = {
            key: p,
            unit: null,
            path: p,
            sites: [{ path: p }],
            prints: a.prints(p),
            movedTo: [] as string[],
            successors: [] as string[],
            group: null,
            gateKind: null,
            importProved: false,
            uses: 0,
        };

        if (verify && r && MARKER_RE.test(a.text("R", p) ?? "")) {
            a.add({ ...base, tier: 0, class: "MARKER", kind: null, settledBy: HARD_FIX });
            continue;
        }

        if (conflict) {
            const branchDeleted = !!o && !t && !!b && b !== o;
            const baseDeleted = !!o && !b && !!t && t !== o;

            if (branchDeleted || baseDeleted) {
                a.add({
                    ...base,
                    tier: 1,
                    class: "ORPHANED",
                    kind: branchDeleted ? "branch-deleted" : "base-deleted",
                    settledBy: `show --file ${p}`,
                });
            } else {
                a.add({ ...base, tier: 1, class: "COLLISION", kind: conflict, settledBy: `show --file ${p}` });
            }

            continue;
        }

        const baseChanged = o !== b;
        const branchChanged = o !== t;
        let cls = "ADAPTED";
        let kind: string;

        if (!baseChanged && !branchChanged) {
            cls = "INVENTED";
            kind = "untouched";
        } else if (baseChanged && !branchChanged) {
            kind = "base";

            if (r === o) {
                cls = "REVERT";
                kind = o ? "base-change-dropped" : "base-file-missing";
            }
        } else if (!baseChanged && branchChanged) {
            kind = "branch";

            if (r === o) {
                cls = "LOST";
                kind = "branch-change-dropped";
            }
        } else {
            kind = "join";

            if (r === t) {
                cls = "REVERT";
                kind = "clean-join-took-branch";
            } else if (r === b) {
                cls = "LOST";
                kind = "clean-join-took-base";
            }
        }

        if (cls === "ADAPTED" && baseChanged) {
            const back = reAddedLines(a, p);

            if (back.length > 0) {
                cls = "REVERT";
                kind = "re-added";
                base.sites = back.slice(0, 5).map((text) => ({ path: p, text }));
            }
        }

        a.add({
            ...base,
            tier: cls === "ADAPTED" ? 1 : 0,
            class: cls,
            kind,
            settledBy:
                cls === "ADAPTED" ? `show ${"<id>"} then ack, or ack ${p} --because <id|conflict path>` : HARD_FIX,
        });
    }

    for (const f of a.findings) {
        if (f.settledBy.includes("<id>")) {
            f.settledBy = f.settledBy.replace("<id>", f.id);
        }
    }
}

/** Stack on one trunk (V): R's change against the parent's R must lie inside the layer's own commits. */
export function layerInvariant(a: Analysis): void {
    const parent = a.quad.parent;

    if (!parent || a.quad.mode !== "verify") {
        return;
    }

    const changed = must(a.cwd, ["diff-tree", "-r", "--name-only", "-z", parent.R, a.quad.R])
        .split("\0")
        .filter(Boolean);
    const allowed = pathsTouched(a.cwd, `${parent.T}..${a.quad.T}`);

    for (const f of a.findings.filter((x) => !TABLE_CLASSES.has(x.class))) {
        for (const s of f.sites) {
            allowed.add(s.path);
        }
    }

    for (const p of changed) {
        if (!allowed.has(p)) {
            a.add({
                key: `${parent.name}|${p}`,
                tier: 0,
                class: "LAYER_LEAK",
                kind: null,
                unit: null,
                path: p,
                sites: [{ path: p }],
                prints: a.prints(p),
                movedTo: [],
                successors: [],
                settledBy: `move the change into the layer that owns it (${parent.name} or below)`,
                group: null,
                gateKind: null,
                importProved: false,
                uses: 0,
            });
        }
    }
}

/** P: paths the branch left equal to O while the base changed them, and a branch commit touched. */
export function watchList(a: Analysis): void {
    const { O, B, T } = a.trees;
    const touched = pathsTouched(a.cwd, `${a.quad.O}..${a.quad.T}`);

    for (const p of touched) {
        if (T.get(p) === O.get(p) && B.get(p) !== O.get(p)) {
            a.watch.push(p);
        }
    }

    a.watch.sort();
}

/**
 * merge-audit.ts ships outside this plugin, so its location is configuration: GT_MERGE_AUDIT names the script,
 * else the merge-audit skill's install path is tried. Without either, every row reads "unavailable".
 */
export function mergeAuditPath(): string {
    return (
        process.env.GT_MERGE_AUDIT || join(homedir(), ".claude", "skills", "merge-audit", "scripts", "merge-audit.ts")
    );
}
const LOSS = new Set(["LOST ours", "LOST theirs", "LOST both", "DELETED", "MARKER"]);

/** A stalled audit script must not hang verify: past this the rows read "unavailable". */
const MERGE_AUDIT_TIMEOUT_MS = 120_000;

/** Line audit of RESOLVED files: one unreachable merge commit of R over T and B, read by merge-audit.ts --json. */
export function lineAudit(a: Analysis): void {
    const rows = a.findings.filter((f) => f.class === "COLLISION" || f.class === "ORPHANED");

    if (a.quad.mode !== "verify" || rows.length === 0) {
        return;
    }

    const unavailable = (): void => {
        for (const f of rows) {
            f.lineAudit = "unavailable";
        }
    };

    const script = mergeAuditPath();

    if (!existsSync(script)) {
        unavailable();

        return;
    }

    try {
        const commit = must(a.cwd, [
            "commit-tree",
            a.quad.R,
            "-p",
            a.quad.T,
            "-p",
            a.quad.B,
            "-m",
            "rebase-semantics line audit",
        ]).trim();
        const r = spawnSync(process.execPath, [script, "--repo", a.cwd, "--json", commit], {
            encoding: "utf8",
            maxBuffer: 1 << 30,
            timeout: MERGE_AUDIT_TIMEOUT_MS,
            killSignal: "SIGKILL",
        });

        if (r.error || r.status !== 0) {
            unavailable();

            return;
        }

        const doc = JSON.parse(r.stdout) as {
            merges: Array<{
                files: Array<{ path: string; note: string | null; findings: Array<{ category: string }> }>;
            }>;
        };
        const byPath = new Map(doc.merges.flatMap((m) => m.files).map((f) => [f.path, f]));

        for (const f of rows) {
            const audit = byPath.get(f.path);

            // A path the audit did not list was not audited: no evidence, not "exact".
            if (!audit) {
                f.lineAudit = "unavailable";
                continue;
            }

            f.lineAudit = {
                commit,
                lost: audit.findings.filter((x) => LOSS.has(x.category)).length,
                exact: audit.findings.length === 0 && !audit.note,
                note: audit.note,
            };
        }
    } catch {
        unavailable();
    }
}

/** 3.F: a row whose base cause matches a script the base added to the root manifest prints that script. */
export function causeScripts(a: Analysis): void {
    const scripts = (tree: TreeName): string[] => {
        try {
            return Object.keys(
                (JSON.parse(a.text(tree, "package.json") ?? "{}") as { scripts?: object }).scripts ?? {}
            );
        } catch {
            return [];
        }
    };
    const before = new Set(scripts("O"));
    const added = scripts("B").filter((s) => !before.has(s));

    for (const f of a.findings) {
        const words: string[] = (f.cause?.subject ?? "").toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
        const script = added.find((s) =>
            s
                .toLowerCase()
                .split(/[^a-z0-9]+/)
                .some((t) => t.length >= 4 && words.includes(t))
        );

        if (f.tier > 0 && script) {
            f.settledBy += `; the base added the script ${JSON.stringify(script)} (read its body in package.json before you run it: bun run ${shellQuote(script)})`;
        }
    }
}

/** One POSIX shell argument: the name is data from a compared commit, never shell syntax. */
function shellQuote(s: string): string {
    return /^[\w.:@/+-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;
}

/** `git cherry B T`: branch commits whose patch is already upstream. */
export function alreadyUpstream(a: Analysis): string[] {
    return git(a.cwd, ["cherry", a.quad.B, a.quad.T])
        .stdout.split("\n")
        .filter((l) => l.startsWith("- "))
        .map((l) => l.slice(2, 14));
}
