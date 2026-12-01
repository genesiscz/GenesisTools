import { posix } from "node:path";
import { adapterFor, changeKind, type Ref, type Unit } from "./adapters";
import type { Analysis, Site, TreeName } from "./analyze";
import { shaOf } from "./git";
import { baseOnly, branchUnitChanges, staleTest } from "./reverse";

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

    return (
        text
            .split("\n")
            .slice(u.start - 1, u.end)
            .join("\n")
            .match(EXIT)?.length ?? 0
    );
}

function exportedTop(units: Unit[] | null): Unit[] {
    return (units ?? []).filter((u) => u.exported && !u.parent);
}

interface Use {
    names: Set<string> | null;
    sites: Site[];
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
    const own = [...a.own].filter((p) => a.trees[side].has(p) && adapterFor(p) && !a.quad.conflicts.has(p));
    a.blobs.load(own.map((p) => shaOf(a.trees[side].get(p))));
    const uses = new Map<string, Use>();
    const mocks: Array<{ path: string; target: string; line: number }> = [];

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
                mocks.push({ path: p, target: res.path, line: ref.line });
            }

            if (O.get(res.path) === B.get(res.path) || ref.kind === "mock" || ref.kind === "export") {
                continue;
            }

            const use = uses.get(res.path) ?? { names: new Set<string>(), sites: [] };

            if (ref.names === null) {
                use.names = null;
            } else if (use.names) {
                for (const n of ref.names) {
                    use.names.add(n);
                }
            }

            use.sites.push({ path: p, line: ref.line });
            uses.set(res.path, use);

            if (a.role(p) === "test") {
                staleTest(a, p, `imports ${res.path}, which the base changed`);
            }
        }

        const real = mockedModule(a, side, p);

        if (real) {
            mocks.push({ path: p, target: real, line: 1 });
        }
    }

    const targets = new Set([...uses.keys(), ...mocks.map((m) => m.target)]);
    parseAll(
        a,
        [...targets].flatMap((t) => (["O", "B", "T", side] as TreeName[]).map((tree): [TreeName, string] => [tree, t]))
    );
    usesChanged(a, side, uses);
    lyingMocks(a, mocks);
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

            if (!kind) {
                continue;
            }

            const b = after.find((x) => x.key === u.key);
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
                sites: use.sites,
                prints: {
                    O: u.print,
                    B: b?.print ?? null,
                    T: atT.find((x) => x.key === u.key)?.print ?? null,
                    R: atR.find((x) => x.key === u.key)?.print ?? null,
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
                uses: use.sites.length,
            });
            f.settledBy = f.settledBy.replace("<id>", f.id);
        }
    }
}

function lyingMocks(a: Analysis, mocks: Array<{ path: string; target: string; line: number }>): void {
    for (const m of mocks) {
        const before = unitsAt(a, "O", m.target);
        const after = unitsAt(a, "B", m.target);

        if (!before || !after || a.trees.O.get(m.target) === a.trees.B.get(m.target)) {
            continue;
        }

        const names = (units: Unit[]) =>
            exportedTop(units)
                .map((u) => u.name)
                .sort()
                .join(",");
        const interfaceChanged = exportedTop(before).some((u) => changeKind(u, after) === "interface");

        if (names(before) === names(after) && !interfaceChanged) {
            continue;
        }

        lyingMock(a, m.path, m.target, m.line, "base");
    }
}

function lyingMock(a: Analysis, path: string, target: string, line: number, side: "base" | "branch"): void {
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
        settledBy: `the ${side === "base" ? "base" : "branch"} changed the exports of ${target}; update the mock, then ack <id> --verdict fixed --why "<path:line> ..."`,
        group: null,
        gateKind: null,
        importProved: true,
        uses: 1,
    });
    f.settledBy = f.settledBy.replace("<id>", f.id);
}

/** The base's test files that import or mock a module the branch changed (STALE_TEST, LYING_MOCK). */
function baseTests(a: Analysis): void {
    const changed = new Set([...a.own].filter((p) => adapterFor(p)));
    const tests = baseOnly(a).filter((p) => a.trees.B.has(p) && adapterFor(p) && a.role(p) === "test");
    const stems = new Set([...changed].map((p) => posix.basename(p).replace(/\..*$/, "")));
    a.blobs.load(tests.map((p) => shaOf(a.trees.B.get(p))));
    const exportsChanged = new Set<string>();

    for (const c of branchUnitChanges(a)) {
        if (!c.unit.parent && (c.kind === "gone" || c.kind === "renamed" || c.kind === "interface")) {
            exportsChanged.add(c.file);
        }
    }

    for (const p of tests) {
        const text = a.text("B", p) ?? "";

        if (![...stems].some((s) => text.includes(s))) {
            continue;
        }

        const adapter = adapterFor(p)!;

        for (const ref of adapter.refs(text)) {
            const res = adapter.resolve(ref.spec, p, a.views.B);

            if (res.kind !== "file" || !changed.has(res.path)) {
                continue;
            }

            if (ref.kind === "mock" && (exportsChanged.has(res.path) || !a.trees.T.has(res.path))) {
                lyingMock(a, p, res.path, ref.line, "branch");
            } else {
                staleTest(a, p, `imports ${res.path}, which the branch changed`);
            }
        }
    }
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
    const print = (units: Unit[] | null, key: string): string | null =>
        units?.find((u) => u.key === key)?.print ?? null;

    for (const p of [...notUnion, ...deviations, ...both]) {
        const [uo, ub, ut, um, ur] = (["O", "B", "T", "M", "R"] as TreeName[]).map((t) => unitsAt(a, t, p));

        if (!uo || !ub || !ut || !ur) {
            continue;
        }

        const keys = new Set([...uo, ...ub, ...ut, ...ur].map((u) => u.key));

        for (const key of keys) {
            const [o, b, t, m, r] = [print(uo, key), print(ub, key), print(ut, key), print(um, key), print(ur, key)];
            const bc = o !== b;
            const tc = o !== t;
            let cls: string | null = null;

            if (notUnion.includes(p)) {
                if (bc && tc && b !== t) {
                    cls = r === t ? "BASE_DROPPED" : r === b ? "BRANCH_DROPPED" : null;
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
                sites: [{ path: p, line: ur.find((u) => u.key === key)?.start }],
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

/** R holds every line both sides kept or added, and none either side removed: B + T - O per line. */
function exactUnion(a: Analysis, path: string): boolean {
    const [o, b, t, r] = (["O", "B", "T", "R"] as TreeName[]).map((x) => lineCounts(a.text(x, path)));

    for (const line of new Set([...o!.keys(), ...b!.keys(), ...t!.keys(), ...r!.keys()])) {
        const want = Math.max(0, (b!.get(line) ?? 0) + (t!.get(line) ?? 0) - (o!.get(line) ?? 0));

        if ((r!.get(line) ?? 0) !== want) {
            return false;
        }
    }

    return true;
}
