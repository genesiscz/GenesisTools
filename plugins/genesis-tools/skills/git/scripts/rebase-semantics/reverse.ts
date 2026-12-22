import { type Adapter, adapterFor, changeKind, codeOfLine, moduleStem, type Unit } from "./adapters";
import type { Analysis, Finding, TreeName } from "./analyze";
import { git, must, shaOf } from "./git";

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

const C_ESCAPES: Record<string, number> = { t: 9, n: 10, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };

/** Git writes a name with a quote, backslash or control character as a C string: `\"a\\b\"`, octal bytes for the rest. */
function unquoteC(text: string): string {
    const bytes: number[] = [];

    for (let i = 0; i < text.length; i++) {
        const c = text[i]!;

        if (c !== "\\") {
            bytes.push(...Buffer.from(c));
            continue;
        }

        const octal = /^[0-7]{3}/.exec(text.slice(i + 1));

        if (octal) {
            bytes.push(Number.parseInt(octal[0], 8));
            i += 3;
            continue;
        }

        i++;
        bytes.push(C_ESCAPES[text[i] ?? ""] ?? (text[i] ?? "\\").charCodeAt(0));
    }

    return Buffer.from(bytes).toString("utf8");
}

/** The path of a `+++ ` header: git ends a name that holds a space with a TAB and quotes the odd ones. */
function headerPath(header: string): string | null {
    let name = header.replace(/\t$/, "");

    if (name.startsWith('"') && name.endsWith('"')) {
        name = unquoteC(name.slice(1, -1));
    }

    return name.startsWith("b/") ? name.slice(2) : null;
}

/** The B line numbers `git diff -U0 O B` marks as added, per path; a path whose header did not parse is absent. */
function diffAdded(a: Analysis, paths: string[]): Map<string, Set<number>> {
    const out = new Map<string, Set<number>>();

    if (paths.length === 0) {
        return out;
    }

    // One command line holds only so many bytes: the paths go in batches, and a failing batch stops the run.
    const budget = 100_000;
    const batches: string[][] = [[]];
    let bytes = 0;

    for (const p of paths) {
        const size = Buffer.byteLength(p) + 1;

        if (bytes + size > budget && batches.at(-1)!.length > 0) {
            batches.push([]);
            bytes = 0;
        }

        batches.at(-1)!.push(p);
        bytes += size;
    }

    const stdout = batches
        .map((batch) => must(a.cwd, ["diff", "-U0", "--no-color", "--no-renames", a.quad.O, a.quad.B, "--", ...batch]))
        .join("");
    let current: Set<number> | null = null;

    for (const line of stdout.split("\n")) {
        if (line.startsWith("+++ ")) {
            const path = headerPath(line.slice(4));
            current = path ? new Set() : null;

            if (path && current) {
                out.set(path, current);
            }

            continue;
        }

        const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);

        if (hunk && current) {
            const start = Number(hunk[1]);
            const count = hunk[2] === undefined ? 1 : Number(hunk[2]);

            for (let n = start; n < start + count; n++) {
                current.add(n);
            }
        }
    }

    return out;
}

/**
 * Every base-added line of the base-only code files, read once: a line the O..B diff adds whose trimmed text B
 * also holds more often than O. The diff names the occurrence; the count keeps a re-indented line out.
 */
function addedLines(a: Analysis, scope: string[]): GrepHit[] {
    const known = addedMemo.get(a);

    if (known) {
        return known;
    }

    const paths = scope.filter((p) => adapterFor(p) && a.trees.B.has(p));
    a.blobs.load(paths.flatMap((p) => [shaOf(a.trees.O.get(p)), shaOf(a.trees.B.get(p))]));
    const diff = diffAdded(
        a,
        paths.filter((p) => a.trees.O.has(p))
    );
    const lines: GrepHit[] = [];

    for (const path of paths) {
        const before = counts(a.text("O", path));
        const after = a.text("B", path) ?? "";
        const atB = counts(after);
        // A new file adds every line; a path the diff did not name keeps the count-only reading.
        const added = a.trees.O.has(path) ? diff.get(path) : null;
        let n = 0;

        for (const text of after.split("\n")) {
            n++;
            const t = text.trim();

            if (t && (atB.get(t) ?? 0) > (before.get(t) ?? 0) && (!added || added.has(n))) {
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

/**
 * Files a file imports, resolved at one tree, each with the names it takes from that file: null when it takes the
 * whole module (a namespace, a star, a default, a require), which may hold any name.
 */
function importsAt(a: Analysis, tree: TreeName): (path: string) => Map<string, string[] | null> {
    const memo = new Map<string, Map<string, string[] | null>>();

    return (path) => {
        let files = memo.get(path);

        if (!files) {
            files = new Map();
            const adapter = adapterFor(path);
            const text = a.text(tree, path);

            if (adapter && text) {
                for (const ref of adapter.refs(text)) {
                    const r = adapter.resolve(ref.spec, path, a.views[tree]);

                    if (r.kind !== "file") {
                        continue;
                    }

                    const known = files.get(r.path);
                    const whole = ref.names === null || ref.names.includes("default");
                    files.set(r.path, whole || known === null ? null : [...(known ?? []), ...(ref.names ?? [])]);
                }
            }

            memo.set(path, files);
        }

        return files;
    };
}

/** Whether a file's import of `file` brings `name` in: named in it, or the whole module taken. */
function importsName(files: Map<string, string[] | null>, file: string, name: string): boolean {
    const names = files.get(file);

    return names !== undefined && (names === null || names.includes(name));
}

function tokens(name: string): string[] {
    return name
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .split(/[^A-Za-z0-9]+/)
        .map((t) => t.toLowerCase())
        .filter((t) => t.length > 2);
}

const renameMemo = new WeakMap<Analysis, Map<string, Map<string, string>>>();

/** Renames git detects between two commits, old path to new path, read once per run and pair. */
function renamesBetween(a: Analysis, from: string, to: string): Map<string, string> {
    let pairs = renameMemo.get(a);

    if (!pairs) {
        pairs = new Map();
        renameMemo.set(a, pairs);
    }

    let renames = pairs.get(`${from}\0${to}`);

    if (!renames) {
        renames = new Map();
        // Only renames, so every record is a status and two paths: a file can be named like a status (README.md).
        const args = ["diff", "-M", "--diff-filter=R", "--name-status", "-z", from, to];
        const parts = git(a.cwd, args).stdout.split("\0");

        for (let i = 0; i + 2 < parts.length; i += 3) {
            renames.set(parts[i + 1]!, parts[i + 2]!);
        }

        pairs.set(`${from}\0${to}`, renames);
    }

    return renames;
}
const declMemo = new WeakMap<Analysis, Map<string, string>>();
const successorMemo = new WeakMap<Analysis, Map<string, string[]>>();

/** `git grep -l` for a declaration of `name` on one side, run once per analysis and name. */
function declarationFiles(a: Analysis, side: "T" | "B", name: string): string {
    const memo = declMemo.get(a) ?? new Map<string, string>();
    declMemo.set(a, memo);
    const key = `${side}|${name}`;
    const known = memo.get(key);

    if (known !== undefined) {
        return known;
    }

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
    memo.set(key, out);

    return out;
}

const lookupMemo = new WeakMap<Analysis, Map<string, string[]>>();

/** One lookup per analysis and key: many lines name the same removed unit, and each lookup searches the whole tree or the history. */
function memoized(a: Analysis, key: string, lookup: () => string[]): string[] {
    let memo = lookupMemo.get(a);

    if (!memo) {
        memo = new Map();
        lookupMemo.set(a, memo);
    }

    const hit = memo.get(key);

    if (hit) {
        return [...hit];
    }

    const value = lookup();
    memo.set(key, value);

    return [...value];
}

/** Where a removed module or unit went on the side that removed it: rename detection, then a same-name declaration. */
export function movedTo(a: Analysis, side: "T" | "B", path: string | null, name: string): string[] {
    return memoized(a, `moved\0${side}\0${path ?? ""}\0${name}`, () => movedToUncached(a, side, path, name));
}

function movedToUncached(a: Analysis, side: "T" | "B", path: string | null, name: string): string[] {
    const found: string[] = [];

    if (path) {
        const target = renamesBetween(a, a.quad.O, a.quad[side]).get(path);

        if (target) {
            found.push(target);
        }
    }

    if (/^[\w$]+$/.test(name)) {
        const out = declarationFiles(a, side, name);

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
    return memoized(a, `successors\0${side}\0${name}`, () => successorsUncached(a, side, name));
}

function successorsUncached(a: Analysis, side: "T" | "B", name: string): string[] {
    if (!/^[\w$]{3,}$/.test(name)) {
        return [];
    }

    const memo = successorMemo.get(a) ?? new Map<string, string[]>();
    successorMemo.set(a, memo);
    const known = memo.get(`${side}|${name}`);

    if (known) {
        return [...known];
    }

    const want = tokens(name);
    const out = git(a.cwd, ["log", `-S${name}`, "--format=%h %s", `${a.quad.O}..${a.quad[side]}`]).stdout;
    const ranked = out
        .split("\n")
        .filter(Boolean)
        .map((line) => ({ line, score: want.filter((t) => line.toLowerCase().includes(t)).length }))
        .sort((x, y) => y.score - x.score)
        .slice(0, 3)
        .map((x) => x.line);
    memo.set(`${side}|${name}`, ranked);

    return [...ranked];
}

/** What keeps a STALE_TEST row open: a row R re-reads, R's lines that still need `unit`, or null (R cannot tell). */
/** The lines of a file's text at R that a row is still about; `path` is where that text is in R. */
type RLines = (text: string, path: string) => number[];

export type StaleCause = Finding | { unit: string; lines: RLines } | null;

const staleCauses = new WeakMap<Finding, StaleCause[]>();
/** The R reading of each row `siteFromR` re-read. */
const rLines = new WeakMap<Finding, RLines>();

export function staleTest(a: Analysis, path: string, why: string, cause: StaleCause = null): void {
    const f = a.add({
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
    staleCauses.set(f, [...(staleCauses.get(f) ?? []), cause]);
}

/** A STALE_TEST row whose every cause R can read gets the same reading: settled by R when no cause is left. */
export function staleFromR(a: Analysis): void {
    for (const f of a.findings) {
        const needs = f.class === "STALE_TEST" ? (staleCauses.get(f) ?? []).map(needOf) : [];

        if (needs.length === 0 || needs.some((n) => n === null)) {
            continue;
        }

        const known = needs as Array<{ unit: string; lines: RLines }>;
        siteFromR(a, f, `needs ${[...new Set(known.map((n) => n.unit))].join(", ")}`, (text, path) =>
            known.flatMap((n) => n.lines(text, path))
        );
    }
}

function needOf(cause: StaleCause): { unit: string; lines: RLines } | null {
    if (cause === null) {
        return null;
    }

    if (!("class" in cause)) {
        return cause;
    }

    const lines = rLines.get(cause);

    return lines ? { unit: cause.unit ?? cause.path, lines } : null;
}

/** Line numbers (1-based) of the code lines of `text` that `test` accepts. */
function linesWhere(text: string, test: (line: string) => boolean): number[] {
    return text.split("\n").flatMap((line, i) => (codeOfLine(line).trim() && test(line) ? [i + 1] : []));
}

/** A relative or aliased specifier of `text` that names nothing from `path` in R. */
function hasBrokenImport(a: Analysis, path: string, text: string): boolean {
    const adapter = adapterFor(path)!;

    return adapter.refs(text).some((ref) => adapter.resolve(ref.spec, path, a.views.R).kind === "missing");
}

/**
 * Rule 3 for a row found on B's lines: verify reads the site from R. `lines` returns R's lines that
 * still need what the row is about; with none left, R settled it (tier 3). A file R renamed is read at
 * its new path, and its row keeps its tier when that reading cannot tell.
 */
export function siteFromR(a: Analysis, f: Finding, need: string, lines: RLines): void {
    if (a.quad.mode !== "verify") {
        return;
    }

    rLines.set(f, lines);
    let path = f.path;
    let text = a.text("R", path);
    const renamed = text === null ? renamesBetween(a, a.quad.M, a.quad.R).get(path) : undefined;

    if (renamed) {
        // Another adapter cannot answer what this one asked.
        if (adapterFor(renamed) !== adapterFor(path)) {
            return;
        }

        path = renamed;
        text = a.text("R", path);
    }

    const at = text === null ? [] : [...new Set(lines(text, path))].sort((x, y) => x - y);

    if (at.length === 0) {
        // The move can leave an import that no longer resolves, so "no line needs it" proves nothing.
        if (renamed && text !== null && hasBrokenImport(a, path, text)) {
            return;
        }

        f.tier = 3;
        f.settledBy = `settled by R (${a.quad.R.slice(0, 10)}): ${
            text === null ? `${path} is gone in R` : `no line of ${path} in R ${need}`
        }`;

        return;
    }

    const all = text!.split("\n");
    f.sites = at.map((line) => ({ path, line, text: all[line - 1]!.trim() }));
    f.uses = at.length;
}

/** Module specifiers by line, from the adapter's reference scan: a quoted path in a string is not an import. */
function specLines(adapter: Adapter, text: string): Map<number, string[]> {
    const out = new Map<number, string[]>();

    for (const ref of adapter.refs(text)) {
        out.set(ref.line, [...(out.get(ref.line) ?? []), ref.spec]);
    }

    return out;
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

    const bySpecLine = new Map<string, Map<number, string[]>>();
    const specsOf = (hit: GrepHit): string[] => {
        let byLine = bySpecLine.get(hit.path);

        if (!byLine) {
            byLine = specLines(adapterFor(hit.path)!, a.text("B", hit.path) ?? "");
            bySpecLine.set(hit.path, byLine);
        }

        return byLine.get(hit.line) ?? [];
    };
    const hits = addedLines(a, scope).filter((h) => specsOf(h).some((s) => stems.has(lastSegment(s))));
    const byKey = new Map<string, Finding>();

    for (const hit of hits) {
        const adapter = adapterFor(hit.path)!;

        for (const spec of specsOf(hit)) {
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
                staleTest(a, hit.path, `${spec} is gone`, f);
            }
        }
    }

    for (const f of byKey.values()) {
        f.settledBy = f.settledBy.replace("<id>", f.id);
        f.sites.sort((x, y) => (x.line ?? 0) - (y.line ?? 0));
        const adapter = adapterFor(f.path)!;
        // A moved file can keep the specifier it had (read it from the old path) or rewrite it for the new one.
        const stillGone = (spec: string, path: string): boolean =>
            adapter.resolve(spec, path, a.views.R).kind === "missing" &&
            [f.path, path].some((from) => {
                const atO = adapter.resolve(spec, from, a.views.O);
                return atO.kind === "file" && atO.path === f.unit;
            });
        siteFromR(a, f, `names ${f.unit}`, (text, path) =>
            [...specLines(adapter, text)]
                .filter(([, specs]) => specs.some((spec) => stillGone(spec, path)))
                .map(([line]) => line)
        );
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
    const imports = importsAt(a, "B");
    const nameOnly = new Set<string>();
    const removedUses = new Map<Finding, UnitChange>();
    const aliasesAtB = new Map<string, Map<string, string[]>>();
    const aliasesOf = (path: string): Map<string, string[]> => {
        const known = aliasesAtB.get(path) ?? importAliases(a.text("B", path) ?? "");
        aliasesAtB.set(path, known);

        return known;
    };

    for (const hit of hits) {
        const code = codeOfLine(hit.text);

        for (const name of new Set(words(hit.text))) {
            const list = byName.get(name);

            if (!list) {
                continue;
            }

            for (const c of list) {
                if (!usesUnit(code, c, aliasesOf(hit.path))) {
                    continue;
                }

                // Any import of the changed file is not enough: a same-named local function is proved only by an
                // import of that name (or of the member's parent).
                if (!importsName(imports(hit.path), c.file, c.unit.parent ?? c.unit.name)) {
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

                if (removed) {
                    removedUses.set(f, c);
                }

                if (!f.sites.some((s) => s.line === hit.line)) {
                    f.sites.push({ path: hit.path, line: hit.line, text: hit.text.trim() });
                    f.uses++;
                }

                if (a.role(hit.path) === "test") {
                    staleTest(a, hit.path, `${c.unit.key} ${c.kind}`, f);
                }
            }
        }
    }

    a.blind.nameOnly += nameOnly.size;
    const importsAtR = importsAt(a, "R");

    for (const [f, c] of removedUses) {
        siteFromR(a, f, `uses ${c.unit.key} with an import of ${c.file}`, (text, path) => {
            const rUnits = a.unitsOf(shaOf(a.trees.R.get(c.file)), c.file, adapterFor(c.file)!.units);
            const restored = !!rUnits && !["gone", "renamed"].includes(changeKind(c.unit, rUnits) ?? "");

            if (!importsName(importsAtR(path), c.file, c.unit.parent ?? c.unit.name) || restored) {
                return [];
            }

            // Read once per file, and only from the imports of the changed unit's own file.
            const aliases = importAliases(text, (spec) => {
                const target = adapterFor(path)?.resolve(spec, path, a.views.R);
                return target?.kind === "file" && target.path === c.file;
            });
            return linesWhere(text, (line) => usesUnit(codeOfLine(line), c, aliases));
        });
    }
}

/** A code line names the unit; a member counts only as `<parent>.<name>`. */
/**
 * `import { X as Y } from "<spec>"` in a file: X's local names, so `Y.member` is a use of `X.member`. With `from`, only
 * the imports whose specifier it accepts count, so an alias of another module's X is not taken for this one.
 */
function importAliases(text: string, from?: (spec: string) => boolean): Map<string, string[]> {
    const aliases = new Map<string, string[]>();

    for (const clause of text.matchAll(/\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        if (from && !from(clause[2]!)) {
            continue;
        }

        for (const part of clause[1]!.split(",")) {
            const m = /^\s*(?:type\s+)?([\w$]+)\s+as\s+([\w$]+)\s*$/.exec(part);

            if (m) {
                aliases.set(m[1]!, [...(aliases.get(m[1]!) ?? []), m[2]!]);
            }
        }
    }

    return aliases;
}

function usesUnit(code: string, c: UnitChange, aliases?: ReadonlyMap<string, string[]>): boolean {
    const name = c.unit.name;

    if (!new RegExp(`(^|[^\\w$])${name.replace(/\$/g, "\\$")}($|[^\\w$])`).test(code)) {
        return false;
    }

    if (!c.unit.parent) {
        return true;
    }

    const parentName = c.unit.parent.split(".").at(-1)!;
    const parents = [parentName, ...(aliases?.get(parentName) ?? [])].map((p) => p.replace(/\$/g, "\\$"));

    return new RegExp(`(?:^|[^\\w$])(?:${parents.join("|")})\\s*\\??\\.\\s*${name}\\b`).test(code);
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

    const imports = importsAt(a, "B");
    const declares = (path: string, name: string): boolean =>
        new RegExp(
            `\\b(enum|const|let|var|function|class|interface|type)\\s+${name}\\b|^\\s*${name}\\s*[=:(,]`,
            "m"
        ).test(a.text("T", path) ?? "");

    a.blobs.load(
        [...used.values()].flat().flatMap((h) => [...imports(h.path).keys()].map((p) => shaOf(a.trees.T.get(p))))
    );

    for (const [name, list] of [...used]) {
        const kept = list.filter((hit) =>
            [...imports(hit.path).keys()].some((p) => a.trees.T.has(p) && declares(p, name))
        );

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
