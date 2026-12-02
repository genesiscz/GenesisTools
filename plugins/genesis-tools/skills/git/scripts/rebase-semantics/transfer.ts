import { rmSync } from "node:fs";
import { join } from "node:path";
import { adapterFor, type TreeView } from "./adapters";
import { type Analysis, TABLE_CLASSES } from "./analyze";
import { must, shaOf } from "./git";
import type { Doc } from "./report";
import { type DeviationRecord, loadRun, loadStore, type Store, stateDirs, updateStore, writeJson } from "./state";

function sameTriple(r: DeviationRecord, a: Analysis, path: string): boolean {
    return (
        r.triple[0] === (a.trees.O.get(path) ?? null) &&
        r.triple[1] === (a.trees.B.get(path) ?? null) &&
        r.triple[2] === (a.trees.T.get(path) ?? null)
    );
}

/** `verify` stores a passed layer's deviation records: every path where R differs from M. */
export function storeRecords(
    a: Analysis,
    { causes, writeDoc }: { causes: Array<{ path: string; because: string }>; writeDoc: () => void }
): void {
    const { M, R } = a.trees;
    const records: DeviationRecord[] = [];

    for (const p of new Set([...M.keys(), ...R.keys()])) {
        if (M.get(p) === R.get(p)) {
            continue;
        }

        const finding = a.findings.find((f) => f.path === p && TABLE_CLASSES.has(f.class));
        records.push({
            layer: a.quad.layer,
            path: p,
            triple: [a.trees.O.get(p) ?? null, a.trees.B.get(p) ?? null, a.trees.T.get(p) ?? null],
            result: R.get(p) ?? null,
            conflict: a.quad.conflicts.has(p),
            causes: [
                ...new Set([
                    ...(finding?.causeLinks ?? []),
                    ...causes.filter((c) => c.path === p).map((c) => c.because),
                ]),
            ],
        });
    }

    updateStore(a.dir, (store) => {
        writeDoc();
        store.records = [...store.records.filter((r) => r.layer !== a.quad.layer), ...records];
    });
}

/** `RESOLUTION_DIVERGES`: a conflict file (or a deviation with a shared cause) whose stored triple has another result. */
export function divergences(a: Analysis, store: Store): void {
    if (a.quad.mode !== "verify") {
        return;
    }

    for (const r of store.records) {
        if (r.layer === a.quad.layer || !sameTriple(r, a, r.path) || r.result === (a.trees.R.get(r.path) ?? null)) {
            continue;
        }

        const own = a.findings.find((f) => f.path === r.path && TABLE_CLASSES.has(f.class));
        const shared = r.causes.some((c) => own?.causeLinks.includes(c));

        if (!a.quad.conflicts.has(r.path) && !shared) {
            continue;
        }

        a.add({
            key: `${r.layer}|${r.path}`,
            tier: 1,
            class: "RESOLUTION_DIVERGES",
            kind: a.quad.conflicts.has(r.path) ? "conflict" : "shared-cause",
            unit: null,
            path: r.path,
            sites: [
                {
                    path: r.path,
                    text: `${r.layer} resolved the same inputs to ${shaOf(r.result ?? undefined) ?? "a deletion"}`,
                },
            ],
            prints: a.prints(r.path),
            movedTo: [],
            successors: [],
            settledBy: `compare with ${r.layer}'s result, then a fix or ack <id> --verdict ok --why "<path:line> ..."`,
            group: null,
            gateKind: null,
            importProved: false,
            uses: 0,
        });
    }
}

export interface TransferResult {
    to: string;
    from: string[];
    tree: string;
    copied: Array<{ path: string; from: string; why: string }>;
    unmatched: Array<{ path: string; from: string | null; why: string }>;
    tag: string;
}

/** M with every copied result laid over it: the tree the transfer builds, which is what a copied test imports against. */
function copiedView(a: Analysis, copied: Map<string, { record: DeviationRecord; why: string }>): TreeView {
    const files = new Map(a.trees.M);

    for (const [path, { record }] of copied) {
        if (record.result) {
            files.set(path, record.result);
        } else {
            files.delete(path);
        }
    }

    a.blobs.load([...copied.values()].map((c) => shaOf(c.record.result ?? undefined)));

    return { name: "M+copied", files, read: (path) => a.blobs.text(shaOf(files.get(path))), memo: new Map() };
}

/** The state folder that holds the target layer and stored records of every source layer. */
export function transferDir(cwd: string, from: string[], to: string): string | null {
    for (const dir of stateDirs(cwd)) {
        const run = loadRun(dir);
        const store = loadStore(dir);

        if (run?.branches.some((b) => b.name === to) && from.every((f) => store.records.some((r) => r.layer === f))) {
            return dir;
        }
    }

    return null;
}

/**
 * The candidate tree: the target's M, with a stored result copied when (a) the input triple is
 * identical and (b) the target holds the cause (a conflict or finding site of its own plan, a
 * companion of a copied conflict, or a test file that imports a copied path). Writes objects only.
 */
export function transfer(a: Analysis, plan: Doc, from: string[]): TransferResult {
    const store = loadStore(a.dir);
    const sources = from.flatMap((layer) => store.records.filter((r) => r.layer === layer));
    const sites = new Set<string>([...a.quad.conflicts.keys()]);
    // A cause is a join finding that asks for an edit (tier 0 or 1); a tier 2 row is settled by a gate run.
    const causes = plan.findings.filter((f) => f.tier <= 1 && !TABLE_CLASSES.has(f.class));
    const ids = new Set(causes.map((f) => f.id));

    for (const f of causes) {
        for (const s of f.sites) {
            sites.add(s.path);
        }
    }

    const copied = new Map<string, { record: DeviationRecord; why: string }>();
    const take = (r: DeviationRecord, why: string): boolean => {
        if (copied.has(r.path) || !sameTriple(r, a, r.path)) {
            return false;
        }

        copied.set(r.path, { record: r, why });

        return true;
    };

    for (const r of sources) {
        if (a.quad.conflicts.has(r.path)) {
            take(r, "conflict");
        } else if (sites.has(r.path)) {
            take(r, "finding site");
        } else if (r.causes.some((c) => ids.has(c))) {
            take(r, "cause in the target's plan");
        }
    }

    for (let changed = true; changed; ) {
        changed = false;
        const withCopied = copiedView(a, copied);

        for (const r of sources) {
            if (copied.has(r.path)) {
                continue;
            }

            if (r.causes.some((c) => copied.has(c) || [...copied.values()].some((x) => x.record.causes.includes(c)))) {
                changed = take(r, "companion of a copied path") || changed;
                continue;
            }

            if (a.role(r.path) === "test" && r.result) {
                a.blobs.load([shaOf(r.result)]);
                const adapter = adapterFor(r.path);
                const text = a.blobs.text(shaOf(r.result)) ?? "";
                const hit = adapter?.refs(text).some((ref) => {
                    const res = adapter.resolve(ref.spec, r.path, withCopied);

                    return res.kind === "file" && copied.has(res.path);
                });

                if (hit) {
                    changed = take(r, "test of a copied path") || changed;
                }
            }
        }
    }

    const unmatched: TransferResult["unmatched"] = [];

    for (const r of sources) {
        const picked = copied.get(r.path)?.record;

        if (picked) {
            // Another layer's record for a copied path stays visible when it disagrees with the one taken.
            const agrees = picked.result === r.result && picked.triple.every((x, i) => x === r.triple[i]);

            if (picked !== r && !agrees) {
                unmatched.push({
                    path: r.path,
                    from: r.layer,
                    why: `superseded by ${picked.layer}'s record, which differs`,
                });
            }

            continue;
        }

        const absent = !a.trees.O.has(r.path) && !a.trees.B.has(r.path) && !a.trees.T.has(r.path);
        unmatched.push({
            path: r.path,
            from: r.layer,
            why: !sameTriple(r, a, r.path)
                ? absent
                    ? "absent in the target"
                    : "the input triple differs"
                : "the target does not hold the cause",
        });
    }

    for (const p of a.quad.conflicts.keys()) {
        if (!copied.has(p)) {
            unmatched.push({ path: p, from: null, why: "a conflict with no stored result: resolve it by hand" });
        }
    }

    const index = join(a.dir, `transfer.${process.pid}.${Date.now()}.index`);
    const env = { GIT_INDEX_FILE: index };
    let tree: string;

    try {
        must(a.cwd, ["read-tree", a.quad.M], { env });

        // A deletion first: a new file named like a directory the index still holds is refused without --replace.
        for (const [path, { record }] of copied) {
            if (!record.result) {
                must(a.cwd, ["update-index", "--force-remove", "--", path], { env });
            }
        }

        for (const [path, { record }] of copied) {
            if (record.result) {
                const [mode, sha] = record.result.split(" ");
                must(a.cwd, ["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`], { env });
            }
        }

        tree = must(a.cwd, ["write-tree"], { env }).trim();
    } finally {
        rmSync(index, { force: true });
    }
    const result: TransferResult = {
        to: a.quad.layer,
        from,
        tree,
        copied: [...copied].map(([path, c]) => ({ path, from: c.record.layer, why: c.why })),
        unmatched,
        tag: `git tag transfer/${a.quad.layer} ${tree}`,
    };
    writeJson(join(a.dir, `${a.quad.layer}.transfer.json`), result);

    return result;
}

export function renderTransfer(r: TransferResult): string {
    const lines = [
        `transfer ${r.from.join(", ")} -> ${r.to}: ${r.copied.length} path(s) copied, ${r.unmatched.length} not matched; tree ${r.tree}`,
        ...r.copied.map((c) => `  copied ${c.path} (from ${c.from}: ${c.why})`),
        ...r.unmatched.map((u) => `  not matched ${u.path}${u.from ? ` (from ${u.from})` : ""}: ${u.why}`),
        `next: verify --result ${r.tree}; when it passes: ${r.tag}`,
    ];

    return `${lines.join("\n")}\n`;
}
