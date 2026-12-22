import { posix } from "node:path";
import { adapterFor, changeKind, matchUnit, type Ref, stringSpans, stripComments, type Unit } from "./adapters";
import type { Analysis, Finding, Site, TreeName } from "./analyze";
import { shaOf } from "./git";
import { baseOnly, siteFromR, staleTest } from "./reverse";

const EXIT = /\b(return|throw)\b/g;

function unitsAt(a: Analysis, tree: TreeName, path: string): Unit[] | null {
    const adapter = adapterFor(path);

    if (!adapter) {
        return null;
    }

    return a.unitsOf(shaOf(a.trees[tree].get(path)), path, adapter.units);
}

function parseAll(a: Analysis, wants: Array<[TreeName, string]>): void {
    const items: Array<[string, string]> = [];

    for (const [tree, path] of wants) {
        const sha = shaOf(a.trees[tree].get(path));

        if (sha && adapterFor(path)) {
            items.push([sha, path]);
        }
    }

    if (items.length > 0) {
        a.parseUnits(items, adapterFor(items[0]![1])!.units);
    }
}

function exits(text: string | null, u: Unit | undefined): number {
    if (!text || !u) {
        return 0;
    }

    const code = stripComments(
        text
            .split("\n")
            .slice(u.start - 1, u.end)
            .join("\n")
    );
    const strings = stringSpans(code);
    const inString = (at: number): boolean => strings.some(([from, to]) => at >= from && at < to);

    return [...code.matchAll(EXIT)].filter((m) => !inString(m.index!)).length;
}

function exportedTop(units: Unit[] | null): Unit[] {
    return (units ?? []).filter((u) => u.exported && !u.parent);
}

/** Who imports a module: the union of names (null = every export), and each site with the names it takes. */
interface Use {
    names: Set<string> | null;
    refs: Array<{ site: Site; names: Set<string> | null }>;
}

/** The sites that take `name`: a site with no name list (a namespace or wildcard) takes every name. */
function sitesFor(use: Use, name: string): Site[] {
    return use.refs.filter((r) => !r.names || r.names.has(name)).map((r) => r.site);
}

interface Mock {
    path: string;
    target: string;
    line: number;
    /** The module string of a `jest.mock` call, so two calls on one line are told apart. */
    spec?: string;
    /** A `__mocks__/<name>` file rather than a `jest.mock` call. */
    manual: boolean;
}

/** The real module a `__mocks__/<name>` file stands in for: the sibling of its folder. */
function mockedModule(a: Analysis, tree: TreeName, path: string): string | null {
    const m = /^(.*?)(?:^|\/)__mocks__\/([^/]+)\.[^.]+$/.exec(path);

    if (!m) {
        return null;
    }

    const dir = posix.dirname(posix.dirname(path));
    const adapter = adapterFor(path)!;
    const res = adapter.resolve(`./${m[2]}`, `${dir === "." ? "" : `${dir}/`}x.ts`, a.views[tree]);

    return res.kind === "file" ? res.path : null;
}

/** 3.C: what the branch's code needs from the base, read from M (plan) or R (verify). */
export function forward(a: Analysis): void {
    const side: TreeName = a.quad.mode === "plan" ? "M" : "R";
    const { O, B } = a.trees;
    // In plan M holds markers in a conflict file; in verify R holds the resolution, which is read like any other file.
    const own = [...a.own].filter(
        (p) => a.trees[side].has(p) && adapterFor(p) && (a.quad.mode === "verify" || !a.quad.conflicts.has(p))
    );
    a.blobs.load(own.map((p) => shaOf(a.trees[side].get(p))));
    const uses = new Map<string, Use>();
    const mocks: Mock[] = [];

    for (const p of own) {
        const adapter = adapterFor(p)!;
        const text = a.text(side, p);

        if (!text) {
            continue;
        }

        for (const ref of adapter.refs(text)) {
            const res = adapter.resolve(ref.spec, p, a.views[side]);

            if (res.kind === "missing") {
                dangling(a, p, ref);
                continue;
            }

            if (res.kind !== "file") {
                continue;
            }

            if (ref.kind === "mock") {
                mocks.push({ path: p, target: res.path, line: ref.line, spec: ref.spec, manual: false });
            }

            // A re-export (`export { x } from`, `export * from`) depends on the names it passes on, like an import.
            if (O.get(res.path) === B.get(res.path) || ref.kind === "mock") {
                continue;
            }

            const use = uses.get(res.path) ?? { names: new Set<string>(), refs: [] };

            if (ref.names === null) {
                use.names = null;
            } else if (use.names) {
                for (const n of ref.names) {
                    use.names.add(n);
                }
            }

            use.refs.push({ site: { path: p, line: ref.line }, names: ref.names ? new Set(ref.names) : null });
            uses.set(res.path, use);

            if (a.role(p) === "test") {
                staleTest(a, p, `imports ${res.path}, which the base changed`);
            }
        }

        const real = mockedModule(a, side, p);

        if (real) {
            mocks.push({ path: p, target: real, line: 1, manual: true });
        }
    }

    const targets = new Set([...uses.keys(), ...mocks.map((m) => m.target)]);
    parseAll(
        a,
        [...targets].flatMap((t) => (["O", "B", "T", side] as TreeName[]).map((tree): [TreeName, string] => [tree, t]))
    );
    usesChanged(a, side, uses);
    lyingMocks(a, side, mocks, uses);
    baseTests(a);
}

function dangling(a: Analysis, path: string, ref: Ref): void {
    const adapter = adapterFor(path)!;
    const atT = adapter.resolve(ref.spec, path, a.views.T);
    const atB = adapter.resolve(ref.spec, path, a.views.B);

    if (atT.kind !== "file" && atB.kind !== "file") {
        a.blind.unresolvedOnBothTrees++;

        return;
    }

    a.add({
        key: `${path}|${ref.spec}`,
        tier: 2,
        class: "DANGLING",
        kind: null,
        unit: ref.spec,
        path,
        sites: [{ path, line: ref.line }],
        prints: a.prints(path),
        movedTo: [],
        successors: [],
        settledBy: "the typecheck on this tree, or a fix of the import",
        group: `DANGLING ${path}`,
        gateKind: "dangling",
        importProved: true,
        uses: 1,
    });
}

function usesChanged(a: Analysis, side: TreeName, uses: Map<string, Use>): void {
    for (const [target, use] of uses) {
        const before = unitsAt(a, "O", target);
        const after = unitsAt(a, "B", target);

        if (!before || !after) {
            continue;
        }

        const atT = unitsAt(a, "T", target) ?? [];
        const atR = unitsAt(a, side, target) ?? [];
        const wanted = exportedTop(before).filter((u) => !use.names || use.names.has(u.name));

        for (const u of wanted) {
            const kind = changeKind(u, after);
            const sites = sitesFor(use, u.name);

            if (!kind || sites.length === 0) {
                continue;
            }

            const b = matchUnit(u, after);
            const early = kind === "body" && exits(a.text("B", target), b) > exits(a.text("O", target), u);
            const gone = kind === "gone" || kind === "renamed";
            const tier = kind === "interface" || early ? 1 : 2;
            const f = a.add({
                key: `${target}#${u.key}`,
                tier,
                class: "USES_CHANGED",
                kind: early ? "body, early exit" : kind,
                unit: `${target}#${u.key}`,
                path: target,
                sites,
                prints: {
                    O: u.print,
                    B: b?.print ?? null,
                    T: matchUnit(u, atT)?.print ?? null,
                    R: matchUnit(u, atR)?.print ?? null,
                },
                movedTo: [],
                successors: [],
                settledBy:
                    tier === 1
                        ? `read the branch's uses against the new ${kind === "interface" ? "signature" : "body"}; ack <id> --verdict ok --why "<path:line> ..."`
                        : "the gate that sees the change",
                group:
                    tier === 2 && !gone ? `USES_CHANGED ${target}` : tier === 2 ? `USES_CHANGED gone ${target}` : null,
                gateKind: gone ? "gone" : kind,
                importProved: true,
                uses: sites.length,
            });
            f.settledBy = f.settledBy.replace("<id>", f.id);
        }
    }
}

function lyingMocks(a: Analysis, side: TreeName, mocks: Mock[], uses: Map<string, Use>): void {
    for (const m of mocks) {
        if (a.trees.O.get(m.target) === a.trees.B.get(m.target)) {
            continue;
        }

        const lost = lostNames(a, "B", m.target);

        if (!lost) {
            continue;
        }

        const why = m.manual
            ? mockLies(
                  lost,
                  exportedNames(unitsAt(a, side, m.path)),
                  uses.get(m.target)?.names ?? null,
                  importedNamesAt(a, "T", m.target)
              )
            : mockLies(
                  lost,
                  factoryNames(a.text(side, m.path) ?? "", m.line, m.spec),
                  codeImports(a, side, m.path, m.target),
                  codeImports(a, "T", m.path, m.target)
              );

        if (why) {
            lyingMock(a, m.path, m.target, m.line, "base", why);
        }
    }
}

/** The names the branch's own files import from `target`, read from `tree`; null when one import takes the whole module. */
function importedNamesAt(a: Analysis, tree: TreeName, target: string): Set<string> | null {
    const names = new Set<string>();

    for (const p of a.own) {
        const adapter = adapterFor(p);
        const text = adapter && a.trees[tree].has(p) ? a.text(tree, p) : null;

        if (!adapter || !text) {
            continue;
        }

        for (const ref of adapter.refs(text)) {
            if (ref.kind === "mock" || ref.kind === "actual") {
                continue;
            }

            const res = adapter.resolve(ref.spec, p, a.views[tree]);

            if (res.kind !== "file" || res.path !== target) {
                continue;
            }

            if (ref.names === null) {
                return null;
            }

            for (const n of ref.names) {
                names.add(n);
            }
        }
    }

    return names;
}

function exportedNames(units: Unit[] | null): Set<string> | null {
    return units ? new Set(exportedTop(units).map((u) => u.name)) : null;
}

/** The exported names of `target` that are gone or renamed from O to `to`; null when a side did not parse. */
function lostNames(a: Analysis, to: TreeName, target: string): Set<string> | null {
    const before = unitsAt(a, "O", target);
    const after = unitsAt(a, to, target);

    if (!before || !after) {
        return null;
    }

    const lost = new Set<string>();

    for (const u of exportedTop(before)) {
        const kind = changeKind(u, after);

        if (kind === "gone" || kind === "renamed") {
            lost.add(u.name);
        }
    }

    return lost;
}

/**
 * Master 13.2: a mock lies when the mocked module lost a name the factory returns or the code under
 * test imports, or when that code newly imports a name the factory does not return.
 */
export function mockLies(
    lost: Set<string>,
    factory: Set<string> | null | undefined,
    code: Set<string> | null,
    codeBefore: Set<string> | null
): string | null {
    const list = (names: string[]): string => names.slice(0, 4).join(", ") + (names.length > 4 ? ", …" : "");
    const returned = factory ? [...lost].filter((n) => factory.has(n)) : [];

    if (returned.length > 0) {
        return `the mocked module lost ${list(returned)}, which the mock returns`;
    }

    const imported = code ? [...lost].filter((n) => code.has(n)) : [];

    if (imported.length > 0) {
        return `the mocked module lost ${list(imported)}, which the code under test imports`;
    }

    const missing =
        factory && code
            ? [...code].filter((n) => n !== "default" && !factory.has(n) && !(codeBefore?.has(n) ?? false))
            : [];

    if (missing.length > 0) {
        return `the code under test imports ${list(missing)}, which the mock does not return`;
    }

    return null;
}

function closeOf(text: string, open: number): number {
    let depth = 0;

    for (let i = open; i < text.length; i++) {
        const c = text[i]!;

        if (c === "'" || c === '"' || c === "`") {
            const q = c;
            i++;

            while (i < text.length && text[i] !== q) {
                i += text[i] === "\\" ? 2 : 1;
            }

            continue;
        }

        if (c === "(" || c === "{" || c === "[") {
            depth++;
        } else if (c === ")" || c === "}" || c === "]") {
            depth--;

            if (depth === 0) {
                return i;
            }
        }
    }

    return -1;
}

/** The index of the quote that closes the string opened at `open`. */
function stringEnd(text: string, open: number): number {
    const quote = text[open];

    for (let i = open + 1; i < text.length; i++) {
        if (text[i] === "\\") {
            i++;
        } else if (text[i] === quote) {
            return i;
        }
    }

    return text.length - 1;
}

function topLevel(text: string, sep: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let from = 0;

    for (let i = 0; i < text.length; i++) {
        const c = text[i]!;

        if (c === "'" || c === '"' || c === "`") {
            i = stringEnd(text, i);
            continue;
        }

        if (c === "(" || c === "{" || c === "[") {
            depth++;
        } else if (c === ")" || c === "}" || c === "]") {
            depth--;
        } else if (c === sep && depth === 0) {
            parts.push(text.slice(from, i));
            from = i + 1;
        }
    }

    parts.push(text.slice(from));

    return parts.map((p) => p.trim()).filter(Boolean);
}

/**
 * The names a `jest.mock`/`vi.mock` factory on `line` returns: undefined when the call has no factory
 * (an automock follows the module), null when the factory spreads an object or cannot be read.
 */
export function factoryNames(text: string, line: number, spec?: string): Set<string> | null | undefined {
    const code = stripComments(text);
    const call = /(?:jest\.mock|jest\.doMock|vi\.mock)\s*\(\s*(['"`])([^'"`\n]+)\1\s*/g;
    call.lastIndex = code
        .split("\n")
        .slice(0, line - 1)
        .join("\n").length;
    const lineEnd = code.indexOf("\n", call.lastIndex + 1);
    let m = call.exec(code);

    // Two mock calls on one line: take the one for this module, not the first one.
    while (m && spec !== undefined && m[2] !== spec && (lineEnd === -1 || m.index < lineEnd)) {
        m = call.exec(code);
    }

    // The call starts on `line`; only its argument list may run on to the lines below.
    if (!m || (lineEnd !== -1 && m.index >= lineEnd) || (spec !== undefined && m[2] !== spec)) {
        return null;
    }

    const after = m.index + m[0].length;

    if (code[after] === ")") {
        return undefined;
    }

    const end = closeOf(code, code.indexOf("(", m.index));

    if (code[after] !== "," || end === -1) {
        return null;
    }

    const factory = code.slice(after + 1, end);
    const arrow = /=>\s*\(\s*\{/.exec(factory);
    const ret = /\breturn\s*\{/.exec(factory);
    const objStart = arrow ? factory.indexOf("{", arrow.index) : ret ? factory.indexOf("{", ret.index) : -1;

    if (objStart === -1) {
        return null;
    }

    const objEnd = closeOf(factory, objStart);

    if (objEnd === -1) {
        return null;
    }

    const names = new Set<string>();

    for (const entry of topLevel(factory.slice(objStart + 1, objEnd), ",")) {
        if (entry.startsWith("...")) {
            return null;
        }

        const key = /^(?:get\s+|set\s+|async\s+)?(['"]?)([\w$]+)\1\s*(?:[:(,]|$)/.exec(entry);

        if (key && key[2] !== "__esModule") {
            names.add(key[2]!);
        }
    }

    return names;
}

/** Names that the test file and the files it imports (depth 1) import from `target`, read from `tree`. */
function codeImports(a: Analysis, tree: TreeName, testPath: string, target: string): Set<string> | null {
    const text = a.text(tree, testPath);
    const adapter = adapterFor(testPath);

    if (!text || !adapter) {
        return null;
    }

    const names = new Set<string>();
    const files = new Set<string>([testPath]);

    for (const ref of adapter.refs(text)) {
        if (ref.kind === "mock" || ref.kind === "actual") {
            continue;
        }

        const res = adapter.resolve(ref.spec, testPath, a.views[tree]);

        if (res.kind === "file" && res.path !== target) {
            files.add(res.path);
        }
    }

    for (const file of files) {
        const fileAdapter = adapterFor(file);
        const fileText = a.text(tree, file);

        if (!fileAdapter || !fileText) {
            continue;
        }

        for (const ref of fileAdapter.refs(fileText)) {
            if (ref.kind === "mock" || ref.kind === "actual" || ref.kind === "export") {
                continue;
            }

            const res = fileAdapter.resolve(ref.spec, file, a.views[tree]);

            if (res.kind === "file" && res.path === target) {
                for (const n of ref.names ?? []) {
                    names.add(n);
                }
            }
        }
    }

    return names;
}

function lyingMock(
    a: Analysis,
    path: string,
    target: string,
    line: number,
    side: "base" | "branch",
    why: string
): Finding {
    const f = a.add({
        key: `${path}|${target}`,
        tier: 1,
        class: "LYING_MOCK",
        kind: side,
        unit: target,
        path,
        sites: [{ path, line }],
        prints: a.prints(path),
        movedTo: [],
        successors: [],
        settledBy: `${why} (${target}); update the mock, then run verify again or ack <id> --verdict ok --why "<path:line> ..."`,
        group: null,
        gateKind: null,
        importProved: true,
        uses: 1,
    });
    f.settledBy = f.settledBy.replace("<id>", f.id);

    return f;
}

/** The base's test files that import or mock a module the branch changed (STALE_TEST, LYING_MOCK). */
function baseTests(a: Analysis): void {
    const changed = new Set([...a.own].filter((p) => adapterFor(p)));
    const tests = baseOnly(a).filter((p) => a.trees.B.has(p) && adapterFor(p) && a.role(p) === "test");
    a.blobs.load(tests.map((p) => shaOf(a.trees.B.get(p))));
    const side: TreeName = a.quad.mode === "plan" ? "M" : "R";

    for (const p of tests) {
        // No filename prefilter: an alias (`@app/x`) can reach a changed module without naming it.
        const text = a.text("B", p) ?? "";
        const adapter = adapterFor(p)!;

        for (const ref of adapter.refs(text)) {
            const res = adapter.resolve(ref.spec, p, a.views.B);

            if (res.kind !== "file" || !changed.has(res.path)) {
                continue;
            }

            const why = ref.kind === "mock" ? branchMockLies(a, side, "B", "T", p, res.path, ref.line) : null;

            if (why) {
                const f = lyingMock(a, p, res.path, ref.line, "branch", why);
                siteFromR(a, f, `mocks ${res.path} with a lie`, (rText, at) =>
                    lyingMockLines(a, { atR: at, atB: p }, res.path, rText)
                );
            } else {
                staleTest(a, p, `imports ${res.path}, which the branch changed`, {
                    unit: res.path,
                    lines: (rText, at) => refsTo(a, at, res.path, rText).map((r) => r.line),
                });
            }
        }
    }
}

/** The refs of a base test's text at R that still point at `target` (resolved at R, or at O when R lacks it). */
function refsTo(a: Analysis, testPath: string, target: string, text: string): Ref[] {
    const adapter = adapterFor(testPath)!;

    return adapter.refs(text).filter((ref) => {
        const atR = adapter.resolve(ref.spec, testPath, a.views.R);
        const named = atR.kind === "missing" ? adapter.resolve(ref.spec, testPath, a.views.O) : atR;

        return named.kind === "file" && named.path === target;
    });
}

/** The lines of a base test's text at R whose mock of `target` still lies. R can have renamed the test. */
function lyingMockLines(a: Analysis, test: { atR: string; atB: string }, target: string, text: string): number[] {
    return refsTo(a, test.atR, target, text)
        .filter(
            (ref) =>
                ref.kind === "mock" && branchMockLies(a, "R", "R", "R", test.atR, target, ref.line, test.atB) !== null
        )
        .map((ref) => ref.line);
}

/** A base test's mock (its text read from `testTree`) of a module the branch changed, by the rule of `mockLies`. */
function branchMockLies(
    a: Analysis,
    side: TreeName,
    testTree: TreeName,
    over: TreeName,
    testPath: string,
    target: string,
    line: number,
    pathInB = testPath
): string | null {
    if (!a.trees[over].has(target)) {
        return "the branch deleted the mocked module";
    }

    const lost = lostNames(a, over, target);

    if (!lost) {
        return null;
    }

    return mockLies(
        lost,
        factoryNames(a.text(testTree, testPath) ?? "", line),
        codeImports(a, side, testPath, target),
        codeImports(a, "B", pathInB, target)
    );
}

/** Unit grain: RESOLVED files that are not an exact union, deviations, and clean files both sides changed (BOTH). */
export function unitGrain(a: Analysis): void {
    const { O, B, T, M, R } = a.trees;
    const verify = a.quad.mode === "verify";
    const resolved = verify ? [...a.quad.conflicts.keys()].filter((p) => adapterFor(p) && R.has(p)) : [];
    const deviations = verify
        ? [...new Set([...M.keys(), ...R.keys()])].filter(
              (p) => !a.quad.conflicts.has(p) && M.get(p) !== R.get(p) && adapterFor(p) && R.has(p)
          )
        : [];
    const both = [...a.own].filter(
        (p) =>
            adapterFor(p) &&
            !a.quad.conflicts.has(p) &&
            O.has(p) &&
            B.has(p) &&
            T.has(p) &&
            O.get(p) !== B.get(p) &&
            O.get(p) !== T.get(p) &&
            B.get(p) !== T.get(p) &&
            M.get(p) === R.get(p)
    );
    const notUnion = resolved.filter((p) => !exactUnion(a, p));
    parseAll(
        a,
        [...notUnion, ...deviations, ...both].flatMap((p) =>
            (["O", "B", "T", "M", "R"] as TreeName[]).map((t): [TreeName, string] => [t, p])
        )
    );
    const idOf = (u: Unit): string => `${u.key}\0${u.kind === "re-export" ? "list" : "decl"}`;
    const print = (units: Unit[] | null, id: string): string | null =>
        units?.find((u) => idOf(u) === id)?.print ?? null;

    for (const p of [...notUnion, ...deviations, ...both]) {
        const [uo, ub, ut, um, ur] = (["O", "B", "T", "M", "R"] as TreeName[]).map((t) => unitsAt(a, t, p));

        if (!uo || !ub || !ut || !ur) {
            continue;
        }

        const ids = new Set([...uo, ...ub, ...ut, ...ur].map(idOf));

        for (const id of ids) {
            const key = id.split("\0")[0]!;
            const [o, b, t, m, r] = [print(uo, id), print(ub, id), print(ut, id), print(um, id), print(ur, id)];
            const bc = o !== b;
            const tc = o !== t;
            let cls: string | null = null;

            if (notUnion.includes(p)) {
                if (bc && tc && b !== t) {
                    cls = r === t ? "BASE_DROPPED" : r === b ? "BRANCH_DROPPED" : null;
                } else if (bc && !tc && r !== b) {
                    // A one-sided edit in a file that conflicted elsewhere: the resolution kept the side that did not change.
                    cls = r === o ? "BASE_DROPPED" : null;
                } else if (!bc && tc && r !== t) {
                    cls = r === o ? "BRANCH_DROPPED" : null;
                }
            } else if (deviations.includes(p)) {
                if (r === m) {
                    continue;
                }

                if (!bc && !tc) {
                    cls = "INVENTED";
                } else if (bc && !tc && r === o) {
                    cls = "REVERT";
                } else if (!bc && tc && r === o) {
                    cls = "LOST";
                } else if (bc && tc && b !== t) {
                    cls = r === t ? "REVERT" : r === b ? "LOST" : null;
                }
            } else if (bc && tc && b !== t) {
                cls = "BOTH";
            }

            if (!cls) {
                continue;
            }

            const both = cls === "BOTH";
            const f = a.add({
                key: `${p}#${key}`,
                tier: both ? 2 : 1,
                class: cls,
                kind: deviations.includes(p) ? "unit" : null,
                unit: `${p}#${key}`,
                path: p,
                sites: [{ path: p, line: ur.find((u) => idOf(u) === id)?.start }],
                prints: { O: o, B: b, T: t, R: r },
                movedTo: [],
                successors: [],
                settledBy: both
                    ? "the gate that sees both, or one verdict for the file"
                    : `show <id>: name the new home of the dropped change, then ack <id> --verdict ok --why "<path:line> ..."`,
                group: both ? `BOTH ${p}` : null,
                gateKind: both ? "both" : null,
                importProved: false,
                uses: 0,
            });
            f.settledBy = f.settledBy.replaceAll("<id>", f.id);
        }
    }
}

function lineCounts(text: string | null): Map<string, number> {
    const m = new Map<string, number>();

    for (const l of (text ?? "").split("\n")) {
        const t = l.trim();

        if (t) {
            m.set(t, (m.get(t) ?? 0) + 1);
        }
    }

    return m;
}

function trimmedLines(text: string | null): string[] {
    return (text ?? "")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
}

/** The lines of one side that R still holds appear in R in the same order: a moved line breaks it, a kept one does not. */
export function keptInOrder(side: string | null, result: string | null): boolean {
    const r = trimmedLines(result);
    const s = trimmedLines(side);

    // A duplicate line R holds fewer times than the side (one of two closing braces) is matched by count: the side's
    // kept lines are the ones R can hold, and they keep their order when all of them align with R in order.
    if (s.length * r.length <= ORDER_CELL_LIMIT) {
        const inR = new Map<string, number>();
        const inSide = new Map<string, number>();

        for (const line of r) {
            inR.set(line, (inR.get(line) ?? 0) + 1);
        }

        for (const line of s) {
            inSide.set(line, (inSide.get(line) ?? 0) + 1);
        }

        let kept = 0;

        for (const [line, n] of inSide) {
            kept += Math.min(n, inR.get(line) ?? 0);
        }

        return commonInOrder(s, r) === kept;
    }

    // A file too large for the table: every occurrence of a kept value must align (it may refuse a valid union).
    const inR = new Set(r);
    let at = 0;

    for (const line of s) {
        if (!inR.has(line)) {
            continue;
        }

        while (at < r.length && r[at] !== line) {
            at++;
        }

        if (at === r.length) {
            return false;
        }

        at++;
    }

    return true;
}

/** Cells of the order table keptInOrder may fill; a larger file uses the stricter check. */
const ORDER_CELL_LIMIT = 25_000_000;

/** The length of the longest common subsequence of two line lists, in two rows of memory. */
function commonInOrder(a: readonly string[], b: readonly string[]): number {
    let row = new Uint32Array(b.length + 1);
    let next = new Uint32Array(b.length + 1);

    for (const line of a) {
        for (let j = 0; j < b.length; j++) {
            next[j + 1] = line === b[j] ? row[j] + 1 : Math.max(row[j + 1], next[j]);
        }

        [row, next] = [next, row];
    }

    return row[b.length];
}

/**
 * R holds every line both sides kept or added, and none either side removed: B + T - O per line. The counts cannot see
 * a line moved into another function, so each side's kept lines must also keep their order in R.
 */
function exactUnion(a: Analysis, path: string): boolean {
    const [o, b, t, r] = (["O", "B", "T", "R"] as TreeName[]).map((x) => lineCounts(a.text(x, path)));
    const sameCounts = (x: Map<string, number>, y: Map<string, number>): boolean =>
        x.size === y.size && [...x].every(([line, n]) => y.get(line) === n);

    // A side that changed the file without adding or removing a line (a swap, a reorder) leaves no trace in the counts.
    if (
        (a.trees.O.get(path) !== a.trees.B.get(path) && sameCounts(o!, b!)) ||
        (a.trees.O.get(path) !== a.trees.T.get(path) && sameCounts(o!, t!))
    ) {
        return false;
    }

    for (const line of new Set([...o!.keys(), ...b!.keys(), ...t!.keys(), ...r!.keys()])) {
        const want = Math.max(0, (b!.get(line) ?? 0) + (t!.get(line) ?? 0) - (o!.get(line) ?? 0));

        if ((r!.get(line) ?? 0) !== want) {
            return false;
        }
    }

    return keptInOrder(a.text("B", path), a.text("R", path)) && keptInOrder(a.text("T", path), a.text("R", path));
}
