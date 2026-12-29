// Independent Bun engine: a pure-TypeScript + bun:ffi reimplementation of the C
// engine (native/clonesize.c), producing a byte-for-byte identical
// ClonesizeResult. Kept independent on purpose so `bench` can cross-check the two.
//
// Same algorithm as the C core: the main thread does a cheap readdir pass to
// enumerate every directory (and intern the top-level groups), then distributes
// the directories round-robin across Bun Workers. Each worker runs the shared
// bun:ffi scan core (ffi-scan.ts): getattrlistbulk gives each file's
// alloc/datalength/privatesize without opening it; fully-private single-link
// non-sparse files are counted as unique via datalength; only sharers are opened
// and extent-scanned. The merge/dedup/cluster math below matches the C engine.

import { CString, dlopen, FFIType, ptr } from "bun:ffi";
import { type Dirent, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { profiler } from "@genesiscz/utils/profile";
import {
    type CloudDomain,
    cloudBackedFrom,
    domainOf,
    emptyFolder,
    isCloudRoot,
    isDomainCandidate,
    mergeCloudFolders,
} from "./cloud";
import { ensureShim } from "./engine";
import { type ScanDirsInput, type ScanDirsResult, scanDirs } from "./ffi-scan";
import type { ClonesizeResult, CloudBackedFolder, GroupResult, ScanOptions } from "./types";

// Group-count cap (mirrors native/clonesize.c). Cross-group sharing uses a BigInt
// mask (no 64-bit limit); this is just the intern ceiling — generous so a scan root
// with many immediate children (>64) never folds into a bogus overflow bucket.
const MAX_GROUPS = 4096;
const prof = profiler.scope("du.bun");

export interface ExtentClusters {
    /** Σ of every merged-cluster length (deduped shared bytes). */
    uniqueShared: bigint;
    /** Σ of clusters that touch more than one group. */
    crossShared: bigint;
    /** Per-group cross-group shared bytes, indexed by group id. */
    groupShared: bigint[];
    /** Union-find representative for a group id (stable clone-cluster id). */
    find: (g: number) => number;
}

/**
 * Merge physical extents (half-open `[dev, dev+len)`) into clusters and account
 * cross-group sharing. Extents are considered part of the same cluster only when
 * they OVERLAP (`dev < ce`) — adjacent/touching extents (`dev === ce`) begin
 * exactly where the previous cluster ends and are NOT shared. Mirrors the C
 * engine's loop in native/clonesize.c so `bench` stays byte-for-byte.
 */
export function mergeExtentClusters(
    idxArr: number[],
    devs: BigUint64Array,
    lens: BigUint64Array,
    grps: Int32Array,
    totalExts: number,
    ngroups: number
): ExtentClusters {
    const uf = new Int32Array(MAX_GROUPS);
    for (let i = 0; i < MAX_GROUPS; i++) {
        uf[i] = i;
    }

    const find = (x: number): number => {
        while (uf[x] !== x) {
            uf[x] = uf[uf[x]!]!;
            x = uf[x]!;
        }

        return x;
    };
    const union = (a: number, b: number) => {
        a = find(a);
        b = find(b);
        if (a !== b) {
            uf[a] = b;
        }
    };

    let uniqueShared = 0n;
    let crossShared = 0n;
    const groupShared = new Array<bigint>(ngroups).fill(0n);

    let i = 0;
    while (i < totalExts) {
        const e0 = idxArr[i]!;
        const cs = devs[e0]!;
        let ce = cs + lens[e0]!;
        let mask = 1n << BigInt(grps[e0]!);
        let j = i + 1;
        while (j < totalExts) {
            const ej = idxArr[j]!;
            if (devs[ej]! >= ce) {
                break;
            }

            const en = devs[ej]! + lens[ej]!;
            if (en > ce) {
                ce = en;
            }

            mask |= 1n << BigInt(grps[ej]!);
            j++;
        }

        const clen = ce - cs;
        uniqueShared += clen;

        let pc = 0;
        let m = mask;
        while (m > 0n) {
            pc += Number(m & 1n);
            m >>= 1n;
        }

        if (pc > 1) {
            crossShared += clen;
            let first = -1;
            for (let g = 0; g < ngroups && g < MAX_GROUPS; g++) {
                if ((mask & (1n << BigInt(g))) !== 0n) {
                    groupShared[g]! += clen;
                    if (first < 0) {
                        first = g;
                    } else {
                        union(first, g);
                    }
                }
            }
        }

        i = j;
    }

    return { uniqueShared, crossShared, groupShared, find };
}

/**
 * A shallow, bounded breadth-first split of the tree. Intern the top-level groups,
 * then expand level by level until we have enough "frontier" directories to keep
 * every worker busy. Interior dirs (whose subtrees were split off) get their DIRECT
 * files scanned non-recursively; frontier dirs are recursed by the workers. This
 * keeps the main thread's readdir work tiny (a few hundred dirs) — the deep,
 * expensive part of the walk happens in parallel inside the workers.
 */
export interface CloudProbe {
    /** The File Provider domain `path` roots, or null. */
    domain(path: string): CloudDomain | null;
    isDataless(path: string): boolean;
    /** Turns dataless materialization OFF for this thread, and returns what puts the previous policy back. */
    guard(): () => void;
}

function openCloudProbe(shim: string): CloudProbe & { close(): void } {
    const lib = dlopen(shim, {
        cs_fp_domain: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
        cs_is_dataless: { args: [FFIType.ptr], returns: FFIType.i32 },
        cs_materialize_guard: { args: [], returns: FFIType.i32 },
        cs_materialize_restore: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    const provBuf = new Uint8Array(128);
    return {
        domain(path) {
            const buf = Buffer.from(`${path}\0`, "utf8");
            if (lib.symbols.cs_fp_domain(ptr(buf), ptr(provBuf), provBuf.length) < 0) {
                return null;
            }

            return { path, provider: new CString(ptr(provBuf)).toString() };
        },
        isDataless(path) {
            return lib.symbols.cs_is_dataless(ptr(Buffer.from(`${path}\0`, "utf8"))) !== 0;
        },
        guard() {
            const prev = lib.symbols.cs_materialize_guard();
            return () => {
                lib.symbols.cs_materialize_restore(prev);
            };
        },
        close() {
            lib.close();
        },
    };
}

/** The domain the scan root sits in: the root or its nearest ancestor that is a domain root. */
function rootDomain(root: string, probe: CloudProbe): CloudDomain | null {
    let dir = root;
    for (;;) {
        const d = probe.domain(dir);
        if (d) {
            return d;
        }

        const up = dirname(dir);
        if (up === dir) {
            return null;
        }

        dir = up;
    }
}

export interface PlanCloud {
    includeCloud: boolean;
    probe: CloudProbe;
    domains: CloudDomain[];
    /** Dataless folders the planner did not enter, per bucket. */
    folders: Map<string, CloudBackedFolder>;
}

export interface WorkPlan {
    frontier: string[];
    interior: string[];
    groupIndex: Map<string, number>;
    groupNames: string[];
}

/**
 * The breadth-first split, run with dataless materialization OFF unless the scan includes cloud content, so no
 * listing it reads makes a provider fetch a folder.
 */
export function planWork(root: string, excludes: Set<string>, target: number, cloud: PlanCloud): WorkPlan {
    const restore = cloud.includeCloud ? null : cloud.probe.guard();
    try {
        return planWorkGuarded(root, excludes, target, cloud);
    } finally {
        restore?.();
    }
}

function planWorkGuarded(root: string, excludes: Set<string>, target: number, cloud: PlanCloud): WorkPlan {
    const groupNames: string[] = [];
    const groupIndex = new Map<string, number>();
    const intern = (name: string): void => {
        if (groupIndex.has(name)) {
            return;
        }
        if (groupNames.length < MAX_GROUPS) {
            groupNames.push(name);
            groupIndex.set(name, groupNames.length - 1);
        } else {
            groupIndex.set(name, MAX_GROUPS - 1);
        }
    };

    // The dataless folders found under each listed directory. Only an interior directory's are counted here: the
    // workers count a frontier directory's own when they recurse it, and a leaf stays in the frontier and is
    // listed again on every later round, so counting at listing time counted one folder several times.
    const skipped = new Map<string, { key: string; owner: CloudDomain | null }[]>();

    const subDirs = (dir: string): string[] => {
        let entries: Dirent<string>[];
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return [];
        }
        const out: string[] = [];
        const dataless: { key: string; owner: CloudDomain | null }[] = [];
        skipped.set(dir, dataless);
        for (const e of entries) {
            if (!e.isDirectory()) {
                continue;
            }
            const p = join(dir, e.name);
            if (excludes.has(p) || (!cloud.includeCloud && isCloudRoot(dir, e.name))) {
                continue;
            }

            const parentDomain = domainOf(dir, cloud.domains);
            let childDomain = parentDomain;
            if (!childDomain && isDomainCandidate(dir, e.name)) {
                childDomain = cloud.probe.domain(p);
                if (childDomain) {
                    cloud.domains.push(childDomain);
                }
            }

            // Same rule as the walk: a dataless folder is counted, never entered.
            if (!cloud.includeCloud && cloud.probe.isDataless(p)) {
                const owner = childDomain ?? null;
                dataless.push({ key: owner ? owner.path : dir, owner });
                continue;
            }

            out.push(p);
        }
        return out;
    };

    // Listing a dataless root is what makes its provider fetch it; the C engine's guarded open fails there too.
    if (!cloud.includeCloud && cloud.probe.isDataless(root)) {
        return { frontier: [], interior: [], groupIndex, groupNames };
    }

    // Every immediate child of root (file OR dir) is a group.
    for (const e of readdirSync(root, { withFileTypes: true })) {
        if (!excludes.has(join(root, e.name))) {
            intern(e.name);
        }
    }

    const interior: string[] = [root];
    let frontier: string[] = subDirs(root);

    // Expand the frontier level by level until it is large enough to balance.
    while (frontier.length < target) {
        const next: string[] = [];
        let expanded = false;
        for (const d of frontier) {
            const subs = subDirs(d);
            if (subs.length > 0) {
                interior.push(d);
                for (const s of subs) {
                    next.push(s);
                }
                expanded = true;
            } else {
                next.push(d); // leaf dir — nothing to split
            }
        }
        if (!expanded) {
            break;
        }
        frontier = next;
    }

    for (const dir of interior) {
        for (const { key, owner } of skipped.get(dir) ?? []) {
            let b = cloud.folders.get(key);
            if (!b) {
                b = emptyFolder(key, owner);
                cloud.folders.set(key, b);
            }

            b.dataless_dirs++;
        }
    }

    return { frontier, interior, groupIndex, groupNames };
}

export async function scanWithBun(opts: ScanOptions): Promise<ClonesizeResult> {
    const root = resolve(opts.path);
    const shim = ensureShim();
    const excludes = new Set((opts.exclude ?? []).map((p) => resolve(p)));

    let nthreads = opts.threads && opts.threads > 0 ? opts.threads : Math.min(4, navigator.hardwareConcurrency || 4);
    if (nthreads < 1) {
        nthreads = 1;
    }

    const endPlan = prof.start("plan(bfs)");
    const includeCloud = !!opts.includeCloud;
    const probe = openCloudProbe(shim);
    const start = rootDomain(root, probe);
    const planCloud: PlanCloud = { includeCloud, probe, domains: start ? [start] : [], folders: new Map() };
    // Expand the frontier well past the worker count so giant subtrees (a whole
    // node_modules) get split into many small frontier dirs — otherwise one worker
    // inherits the whole thing and everyone else idles.
    let plan: ReturnType<typeof planWork>;
    try {
        plan = planWork(root, excludes, nthreads * 256, planCloud);
    } finally {
        probe.close();
    }

    const { frontier, interior, groupIndex, groupNames } = plan;
    endPlan();
    const ngroups = groupNames.length;
    const excludeList = [...excludes];

    // Round-robin the frontier directories across workers to balance load.
    const nBuckets = Math.min(nthreads, Math.max(1, frontier.length));
    const buckets: string[][] = Array.from({ length: nBuckets }, () => []);
    for (let i = 0; i < frontier.length; i++) {
        buckets[i % nBuckets]!.push(frontier[i]!);
    }

    const workerURL = new URL("./scan-worker.ts", import.meta.url);
    const runBucket = (dirsForWorker: string[]): Promise<ScanDirsResult> =>
        new Promise((resolvePromise, reject) => {
            const worker = new Worker(workerURL);
            worker.onmessage = (ev: MessageEvent<ScanDirsResult>) => {
                resolvePromise(ev.data);
                worker.terminate();
            };
            worker.onerror = (err) => {
                reject(err);
                worker.terminate();
            };
            const msg: ScanDirsInput = {
                shim,
                root,
                dirs: dirsForWorker,
                recurse: true,
                excludes: excludeList,
                groupIndex,
                ngroups,
                minBytes: opts.minBytes ?? 0,
                freeable: !!opts.freeable,
                includeCloud,
                domains: planCloud.domains,
            };
            worker.postMessage(msg);
        });

    // Workers recurse the frontier; meanwhile the main thread scans the interior
    // dirs' direct files (non-recursive) — the two run concurrently.
    const endScan = prof.start("workers+interior");
    const workerPromises = buckets.map(runBucket);
    const interiorResult = scanDirs({
        shim,
        root,
        dirs: interior,
        recurse: false,
        excludes: excludeList,
        groupIndex,
        ngroups,
        minBytes: opts.minBytes ?? 0,
        freeable: !!opts.freeable,
        includeCloud,
        domains: planCloud.domains,
    });
    const results = [interiorResult, ...(await Promise.all(workerPromises))];
    endScan();

    const endMerge = prof.start("merge");
    // ---- merge worker outputs ----
    let totalExts = 0;
    let scanned = 0;
    let listed = 0;
    let opened = 0;
    let naive = 0n;
    let uniquePrivate = 0n;
    let uniquePrivateAlloc = 0n;
    let privSum = 0n;
    const gNaive = new Array<number>(ngroups).fill(0);
    const gFiles = new Array<number>(ngroups).fill(0);
    const gPrivate = new Array<number>(ngroups).fill(0);
    for (const r of results) {
        totalExts += r.devs.length;
        scanned += r.scanned;
        listed += r.listed;
        opened += r.opened;
        naive += BigInt(r.naive);
        uniquePrivate += BigInt(r.uniquePrivate);
        uniquePrivateAlloc += BigInt(r.uniquePrivateAlloc ?? 0);
        privSum += BigInt(r.privSum);
        for (let g = 0; g < ngroups; g++) {
            gNaive[g]! += r.gNaive[g] ?? 0;
            gFiles[g]! += r.gFiles[g] ?? 0;
            gPrivate[g]! += r.gPrivate[g] ?? 0;
        }
    }

    const devs = new BigUint64Array(totalExts);
    const lens = new BigUint64Array(totalExts);
    const grps = new Int32Array(totalExts);
    let k = 0;
    for (const r of results) {
        devs.set(r.devs, k);
        lens.set(r.lens, k);
        grps.set(r.grps, k);
        k += r.devs.length;
    }

    // sort indices by device offset
    const idxArr = Array.from({ length: totalExts }, (_v, i) => i);
    idxArr.sort((a, b) => {
        const da = devs[a]!;
        const db = devs[b]!;
        return da < db ? -1 : da > db ? 1 : 0;
    });

    // merge overlapping clusters, track group bitmask
    const { uniqueShared, crossShared, groupShared, find } = mergeExtentClusters(
        idxArr,
        devs,
        lens,
        grps,
        totalExts,
        ngroups
    );

    // Second merge over block-aligned extents: what the volume actually spends
    // on the shared clusters. Mirrors merge_pass(align=1) in the C engine.
    const BLK = 4096n;
    const aDevs = new BigUint64Array(totalExts);
    const aLens = new BigUint64Array(totalExts);
    for (let e = 0; e < totalExts; e++) {
        const start = devs[e]! & ~(BLK - 1n);
        const end = (devs[e]! + lens[e]! + BLK - 1n) & ~(BLK - 1n);
        aDevs[e] = start;
        aLens[e] = end - start;
    }
    const aligned = mergeExtentClusters(idxArr, aDevs, aLens, grps, totalExts, ngroups);

    const naiveNum = Number(naive);
    const uniqueNum = Number(uniquePrivate + uniqueShared);
    const uniqueAllocNum = Number(uniquePrivateAlloc + aligned.uniqueShared);
    // naive is allocated bytes, so sharing is measured against the allocated
    // unique; the mapped/allocated gap is tail-block slack, never sharing.
    const shared = naiveNum > uniqueAllocNum ? naiveNum - uniqueAllocNum : 0;
    const pct = naiveNum ? (100 * shared) / naiveNum : 0;

    const groupsOut: GroupResult[] = [];
    const compressed = results.reduce(
        (sum, item) => ({
            files: sum.files + item.compressed.files,
            logical_bytes: sum.logical_bytes + item.compressed.logical_bytes,
            allocated_bytes: sum.allocated_bytes + item.compressed.allocated_bytes,
        }),
        { files: 0, logical_bytes: 0, allocated_bytes: 0 }
    );
    for (let g = 0; g < ngroups; g++) {
        if (gNaive[g]! === 0) {
            continue;
        }
        const gn = gNaive[g]!;
        const gs = Number(groupShared[g]!);
        const group: GroupResult = {
            name: groupNames[g]!,
            naive_bytes: gn,
            files: gFiles[g]!,
            cross_group_shared_bytes: gs,
            shared_pct: gn ? Number(((100 * gs) / gn).toFixed(2)) : 0,
            clone_cluster: find(g),
            clone_flagged: gs >= 0.3 * gn && gs > 0,
        };
        if (opts.freeable) {
            group.private_bytes = gPrivate[g]!;
        }
        groupsOut.push(group);
    }

    const result: ClonesizeResult = {
        path: opts.path,
        files_scanned: scanned,
        files_listed: listed,
        files_opened: opened,
        compressed,
        extents: totalExts,
        threads: nthreads,
        naive_bytes: naiveNum,
        unique_bytes: uniqueNum,
        unique_allocated_bytes: uniqueAllocNum,
        shared_bytes: shared,
        shared_pct: Number(pct.toFixed(2)),
        cross_group_shared_bytes: Number(crossShared),
        groups: groupsOut,
    };
    if (opts.freeable) {
        result.private_sum_bytes = Number(privSum);
    }

    result.cloud_backed = cloudBackedFrom({
        folders: mergeCloudFolders([[...planCloud.folders.values()], ...results.map((r) => r.cloud)]),
        includeCloud,
        guard: results.every((r) => r.guard),
    });

    endMerge();
    prof.summary("bun engine");
    return result;
}
