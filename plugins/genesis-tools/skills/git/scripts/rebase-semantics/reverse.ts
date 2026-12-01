import { adapterFor, changeKind, codeOfLine, moduleStem, quotedSpecs, type Unit } from "./adapters";
import type { Analysis, Finding } from "./analyze";
import { git, shaOf } from "./git";

const KEYWORDS = new Set(
    (
        "this true false null undefined void typeof instanceof return const let var function class interface type enum " +
        "import export from default async await yield new delete break case catch continue debugger else extends finally " +
        "for while if switch throw try with static public private protected readonly abstract declare implements keyof " +
        "never unknown string number boolean object symbol bigint any require module jest describe expect test"
    ).split(" ")
);
const IDENT = /[A-Za-z_$][\w$]{3,}/g;
/** Name lookups over a whole tree read code files only. */
const CODE_PATHSPECS = ["*.ts", "*.tsx", "*.js", "*.jsx", "*.mjs", "*.cjs", "*.mts", "*.cts"];

export interface GrepHit {
    path: string;
    line: number;
    text: string;
}

/** `git grep -n -I <flags> -f -` over a tree, patterns on stdin; pathspecs in chunks under the argument limit. */
export function grepTree(a: Analysis, tree: string, flags: string[], patterns: string[], paths?: string[]): GrepHit[] {
    if (patterns.length === 0 || (paths && paths.length === 0)) {
        return [];
    }

    const chunks: string[][] = [];

    if (paths) {
        let chunk: string[] = [];
        let bytes = 0;

        for (const p of paths) {
            chunk.push(p);
            bytes += p.length + 1;

            if (bytes > 200_000) {
                chunks.push(chunk);
                chunk = [];
                bytes = 0;
            }
        }

        chunks.push(chunk);
    } else {
        chunks.push([]);
    }

    const hits: GrepHit[] = [];
    const prefix = `${tree}:`;

    for (const chunk of chunks) {
        const args = ["grep", "-n", "-I", ...flags, "-f", "-", tree];
        const r = git(a.cwd, chunk.length ? [...args, "--", ...chunk] : args, { input: `${patterns.join("\n")}\n` });

        for (const raw of r.stdout.split("\n")) {
            const rest = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
            const m = /^(.*?):(\d+):(.*)$/.exec(rest);

            if (m) {
                hits.push({ path: m[1]!, line: Number(m[2]), text: m[3]! });
            }
        }
    }

    return hits;
}

/** Paths the base changed that the branch did not touch. */
export function baseOnly(a: Analysis): string[] {
    const { O, B } = a.trees;
    const out: string[] = [];

    for (const p of new Set([...O.keys(), ...B.keys()])) {
        if (O.get(p) !== B.get(p) && !a.own.has(p)) {
            out.push(p);
        }
    }

    return out.sort();
}

function counts(text: string | null): Map<string, number> {
    const m = new Map<string, number>();

    for (const line of (text ?? "").split("\n")) {
        const t = line.trim();
        m.set(t, (m.get(t) ?? 0) + 1);
    }

    return m;
}

/** A line of B in that file that O does not hold as often. */
const addedMemo = new WeakMap<Analysis, GrepHit[]>();

/** Every base-added line (a trimmed line B holds more often than O) of the base-only code files, read once. */
function addedLines(a: Analysis, scope: string[]): GrepHit[] {
    const known = addedMemo.get(a);

    if (known) {
        return known;
    }

    const paths = scope.filter((p) => adapterFor(p) && a.trees.B.has(p));
    a.blobs.load(paths.flatMap((p) => [shaOf(a.trees.O.get(p)), shaOf(a.trees.B.get(p))]));
    const lines: GrepHit[] = [];

    for (const path of paths) {
        const before = counts(a.text("O", path));
        const after = a.text("B", path) ?? "";
        const atB = counts(after);
        let n = 0;

        for (const text of after.split("\n")) {
            n++;
            const t = text.trim();

            if (t && (atB.get(t) ?? 0) > (before.get(t) ?? 0)) {
                lines.push({ path, line: n, text });
            }
        }
    }

    addedMemo.set(a, lines);

    return lines;
}

function words(text: string): string[] {
    return codeOfLine(text).match(/[\w$]+/g) ?? [];
}

function lastSegment(spec: string): string {
    return moduleStem(spec.replace(/\/+$/, ""));
}

/** Files a base file imports, resolved at B. */
function importsAtB(a: Analysis): (path: string) => Set<string> {
    const memo = new Map<string, Set<string>>();

    return (path) => {
        let set = memo.get(path);

        if (!set) {
            set = new Set();
            const adapter = adapterFor(path);
            const text = a.text("B", path);

            if (adapter && text) {
                for (const ref of adapter.refs(text)) {
                    const r = adapter.resolve(ref.spec, path, a.views.B);

                    if (r.kind === "file") {
                        set.add(r.path);
                    }
                }
            }

            memo.set(path, set);
        }

        return set;
    };
}

function tokens(name: string): string[] {
    return name
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[^A-Za-z0-9]+/)
        .map((t) => t.toLowerCase())
        .filter((t) => t.length > 2);
}

const renameMemo = new WeakMap<Analysis, Map<string, Map<string, string>>>();

/** Where a removed module or unit went on the side that removed it: rename detection, then a same-name declaration. */
export function movedTo(a: Analysis, side: "T" | "B", path: string | null, name: string): string[] {
    const found: string[] = [];

    if (path) {
        let sides = renameMemo.get(a);

        if (!sides) {
            sides = new Map();
            renameMemo.set(a, sides);
        }

        let renames = sides.get(side);

        if (!renames) {
            renames = new Map();
            const parts = git(a.cwd, ["diff", "-M", "--name-status", "-z", a.quad.O, a.quad[side]]).stdout.split("\0");

            for (let i = 0; i < parts.length; i++) {
                if (parts[i]!.startsWith("R")) {
                    renames.set(parts[i + 1]!, parts[i + 2]!);
                    i += 2;
                }
            }

            sides.set(side, renames);
        }

        const target = renames.get(path);

        if (target) {
            found.push(target);
        }
    }

    if (/^[\w$]+$/.test(name)) {
        const out = git(a.cwd, [
            "grep",
            "-l",
            "-w",
            "-E",
            `(export|function|const|class|interface|type|enum) +${name.replace(/\$/g, "\\$")}`,
            a.quad[side],
            "--",
            ...CODE_PATHSPECS,
        ]).stdout;

        for (const line of out.split("\n")) {
            const p = line.slice(a.quad[side].length + 1);

            if (p && p !== path && !found.includes(p)) {
                found.push(p);
            }
        }
    }

    return found.slice(0, 5);
}

/** Commits of the removing side that touched the name, ranked by shared name tokens. */
export function successors(a: Analysis, side: "T" | "B", name: string): string[] {
    if (!/^[\w$]{3,}$/.test(name)) {
        return [];
    }

    const want = tokens(name);
    const out = git(a.cwd, ["log", `-S${name}`, "--format=%h %s", `${a.quad.O}..${a.quad[side]}`]).stdout;

    return out
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ line, score: want.filter((t) => line.toLowerCase().includes(t)).length }))
        .sort((x, y) => y.score - x.score)
        .slice(0, 3)
        .map((x) => x.line);
}

export function staleTest(a: Analysis, path: string, why: string): void {
    a.add({
        key: path,
        tier: 2,
        class: "STALE_TEST",
        kind: null,
        unit: null,
        path,
        sites: [{ path, text: why }],
        prints: a.prints(path),
        movedTo: [],
        successors: [],
        settledBy: "a test run of this file",
        group: "STALE_TEST",
        gateKind: "stale-test",
        importProved: true,
        uses: 1,
    });
}

/** 3.B `RELIED_ON module-gone`: base-added lines naming a module the branch deleted or moved. */
function moduleGone(a: Analysis, scope: string[]): void {
    const { O, T } = a.trees;
    const deleted = new Set([...a.own].filter((p) => O.has(p) && !T.has(p) && adapterFor(p)));

    if (deleted.size === 0) {
        return;
    }

    const stems = new Map<string, string[]>();

    for (const p of deleted) {
        const s = moduleStem(p);
        stems.set(s, [...(stems.get(s) ?? []), p]);
    }

    const hits = addedLines(a, scope).filter((h) => quotedSpecs(h.text).some((s) => stems.has(lastSegment(s))));
    const byKey = new Map<string, Finding>();

    for (const hit of hits) {
        if (!codeOfLine(hit.text).trim()) {
            continue;
        }

        const adapter = adapterFor(hit.path)!;

        for (const spec of quotedSpecs(hit.text)) {
            const atO = adapter.resolve(spec, hit.path, a.views.O);

            if (atO.kind !== "file" || !deleted.has(atO.path)) {
                continue;
            }

            if (adapter.resolve(spec, hit.path, a.views.M).kind !== "missing") {
                continue;
            }

            const key = `${hit.path}|${atO.path}`;
            const known = byKey.get(key);

            if (known) {
                known.sites.push({ path: hit.path, line: hit.line, text: hit.text.trim() });
                known.uses++;
                continue;
            }

            const stem = moduleStem(atO.path);
            const moved = movedTo(a, "T", atO.path, stem);
            const f = a.add({
                key,
                tier: 1,
                class: "RELIED_ON",
                kind: "module-gone",
                unit: atO.path,
                path: hit.path,
                sites: [{ path: hit.path, line: hit.line, text: hit.text.trim() }],
                prints: a.prints(hit.path),
                movedTo: moved,
                successors: successors(a, "T", stem),
                settledBy: `port the base's use${moved[0] ? ` to ${moved[0]}` : ""}, then ack <id> --verdict fixed --why "<path:line> ..."`,
                group: null,
                gateKind: "gone",
                importProved: true,
                uses: 1,
            });
            byKey.set(key, f);

            if (a.role(hit.path) === "test") {
                staleTest(a, hit.path, `${spec} is gone`);
            }
        }
    }

    for (const f of byKey.values()) {
        f.settledBy = f.settledBy.replace("<id>", f.id);
        f.sites.sort((x, y) => (x.line ?? 0) - (y.line ?? 0));
    }
}

interface UnitChange {
    file: string;
    unit: Unit;
    kind: string;
}

/** Exported units and members the branch removed, renamed or changed, from the skeleton at O and T. */
export function branchUnitChanges(a: Analysis): UnitChange[] {
    const { O, T } = a.trees;
    const files = [...a.own].filter((p) => O.has(p) && T.has(p) && adapterFor(p));
    const adapter = (p: string) => adapterFor(p)!;
    const items: Array<[string, string]> = files.flatMap((p) => [
        [shaOf(O.get(p))!, p],
        [shaOf(T.get(p))!, p],
    ]);

    if (items.length > 0) {
        a.parseUnits(items, adapter(files[0]!).units);
    }

    const changes: UnitChange[] = [];

    for (const p of files) {
        const before = a.unitsOf(shaOf(O.get(p)), p, adapter(p).units);
        const after = a.unitsOf(shaOf(T.get(p)), p, adapter(p).units);

        if (!before || !after) {
            continue;
        }

        for (const u of before) {
            if (!u.exported || u.name === "default" || !/^[\w$]+$/.test(u.name)) {
                continue;
            }

            const kind = changeKind(u, after);

            if (kind) {
                changes.push({ file: p, unit: u, kind });
            }
        }
    }

    return changes;
}

/** 3.B `RELIED_ON name` and `changed`: base-added lines using a unit the branch removed or changed, with import proof. */
function names(a: Analysis, scope: string[]): void {
    const changes = branchUnitChanges(a);

    if (changes.length === 0) {
        return;
    }

    const byName = new Map<string, UnitChange[]>();

    for (const c of changes) {
        byName.set(c.unit.name, [...(byName.get(c.unit.name) ?? []), c]);
    }

    const hits = addedLines(a, scope).filter((h) => words(h.text).some((w) => byName.has(w)));
    const imports = importsAtB(a);
    const nameOnly = new Set<string>();

    for (const hit of hits) {
        const code = codeOfLine(hit.text);

        for (const [name, list] of byName) {
            if (!new RegExp(`(^|[^\\w$])${name.replace(/\$/g, "\\$")}($|[^\\w$])`).test(code)) {
                continue;
            }

            for (const c of list) {
                if (c.unit.parent) {
                    const parentName = c.unit.parent.split(".").at(-1)!;

                    if (!new RegExp(`${parentName}\\s*\\??\\.\\s*${name}\\b`).test(code)) {
                        continue;
                    }
                }

                if (!imports(hit.path).has(c.file)) {
                    nameOnly.add(`${hit.path}|${c.file}#${c.unit.key}`);
                    continue;
                }

                const removed = c.kind === "gone" || c.kind === "renamed";
                const moved = removed ? movedTo(a, "T", null, name).filter((p) => p !== c.file) : [];
                const f = a.add({
                    key: `${hit.path}|${c.file}#${c.unit.key}`,
                    tier: removed ? 1 : 2,
                    class: "RELIED_ON",
                    kind: removed ? "name" : "changed",
                    unit: `${c.file}#${c.unit.key}`,
                    path: hit.path,
                    sites: [{ path: hit.path, line: hit.line, text: hit.text.trim() }],
                    prints: a.prints(hit.path),
                    movedTo: moved,
                    successors: removed ? successors(a, "T", name) : [],
                    settledBy: removed
                        ? `port the base's use${moved[0] ? ` to ${moved[0]}` : ""}, then ack <id> --verdict fixed --why "<path:line> ..."`
                        : "the gate that sees the change, or one verdict",
                    group: removed ? null : `RELIED_ON changed ${c.file}`,
                    gateKind: removed ? "gone" : c.kind,
                    importProved: true,
                    uses: 1,
                });
                f.settledBy = f.settledBy.replace("<id>", f.id);

                if (!f.sites.some((s) => s.line === hit.line)) {
                    f.sites.push({ path: hit.path, line: hit.line, text: hit.text.trim() });
                    f.uses++;
                }

                if (a.role(hit.path) === "test") {
                    staleTest(a, hit.path, `${c.unit.key} ${c.kind}`);
                }
            }
        }
    }

    a.blind.nameOnly += nameOnly.size;
}

function identifiers(line: string): string[] {
    return [...codeOfLine(line).matchAll(IDENT)].map((m) => m[0]).filter((n) => !KEYWORDS.has(n));
}

/** 3.B `HOLLOW`: a name on base-added lines, still declared at T, that O used in 2+ files and T only in its declaring file. */
function hollow(a: Analysis, scope: string[]): void {
    const { O, T } = a.trees;
    const own = [...a.own].filter((p) => O.has(p) && adapterFor(p));
    a.blobs.load(own.flatMap((p) => [shaOf(O.get(p)), shaOf(T.get(p))]));
    const removed = new Set<string>();

    for (const p of own) {
        const after = counts(a.text("T", p));

        for (const [line, n] of counts(a.text("O", p))) {
            if (n > (after.get(line) ?? 0)) {
                for (const id of identifiers(line)) {
                    removed.add(id);
                }
            }
        }
    }

    const used = new Map<string, GrepHit[]>();

    for (const hit of addedLines(a, scope)) {
        for (const id of new Set(identifiers(hit.text))) {
            if (removed.has(id)) {
                used.set(id, [...(used.get(id) ?? []), hit]);
            }
        }
    }

    const imports = importsAtB(a);
    const declares = (path: string, name: string): boolean =>
        new RegExp(
            `\\b(enum|const|let|var|function|class|interface|type)\\s+${name}\\b|^\\s*${name}\\s*[=:(,]`,
            "m"
        ).test(a.text("T", path) ?? "");

    a.blobs.load([...used.values()].flat().flatMap((h) => [...imports(h.path)].map((p) => shaOf(a.trees.T.get(p)))));

    for (const [name, list] of [...used]) {
        const kept = list.filter((hit) => [...imports(hit.path)].some((p) => a.trees.T.has(p) && declares(p, name)));

        if (kept.length === 0) {
            used.delete(name);
        } else {
            used.set(name, kept);
        }
    }

    if (used.size === 0) {
        return;
    }

    const filesWith = (tree: string): Map<string, Set<string>> => {
        const map = new Map<string, Set<string>>();

        for (const hit of grepTree(a, tree, ["-w", "-E"], [`(${[...used.keys()].join("|")})`], CODE_PATHSPECS)) {
            if (!adapterFor(hit.path)) {
                continue;
            }

            for (const id of identifiers(hit.text)) {
                if (used.has(id)) {
                    map.set(id, (map.get(id) ?? new Set()).add(hit.path));
                }
            }
        }

        return map;
    };
    const atO = filesWith(a.quad.O);
    const atT = filesWith(a.quad.T);

    for (const [name, list] of used) {
        const o = atO.get(name)?.size ?? 0;
        const t = atT.get(name);

        if (o < 2 || !t || t.size !== 1) {
            continue;
        }

        const declaring = [...t][0]!;

        if (!declares(declaring, name)) {
            continue;
        }

        for (const hit of list) {
            if (hit.path === declaring || !imports(hit.path).has(declaring)) {
                continue;
            }

            const f = a.add({
                key: `${hit.path}|${declaring}#${name}`,
                tier: 1,
                class: "HOLLOW",
                kind: null,
                unit: `${declaring}#${name}`,
                path: hit.path,
                sites: [{ path: hit.path, line: hit.line, text: hit.text.trim() }],
                prints: a.prints(hit.path),
                movedTo: [],
                successors: successors(a, "T", name),
                settledBy: `the base keys on ${name}, which the branch no longer produces outside ${declaring}; ack <id> --verdict ok --why "<path:line> ..."`,
                group: null,
                gateKind: null,
                importProved: true,
                uses: o,
            });
            f.settledBy = f.settledBy.replace("<id>", f.id);
        }
    }
}

/** 3.B: what the base's new code needs from the branch. */
export function reverse(a: Analysis): void {
    const scope = baseOnly(a);
    moduleGone(a, scope);
    names(a, scope);
    hollow(a, scope);
}

/** Successors and movedTo for ORPHANED rows, on the side that deleted the file. */
export function orphanTargets(a: Analysis): void {
    for (const f of a.findings) {
        if (f.class !== "ORPHANED") {
            continue;
        }

        const side = f.kind === "branch-deleted" ? "T" : "B";
        const stem = moduleStem(f.path);
        f.movedTo = movedTo(a, side, f.path, stem);
        f.successors = successors(a, side, stem);
    }
}
