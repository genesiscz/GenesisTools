import { createHash } from "node:crypto";
import { type Dirent, readdirSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { listBigFiles } from "@app/du/lib/engine";
import {
    type CandidateLister,
    type CandidateListing,
    emptyFindDuplicatesStats,
    type FileMetaCacheLike,
    type FindDuplicatesStage,
    findDuplicateFiles,
    type WalkProgress,
} from "@genesiscz/utils/fs/disk-usage";
import { logger } from "@genesiscz/utils/logger";
import { getCloneId, getPrivateSize } from "@genesiscz/utils/macos/apfs";
import { Stopwatch } from "@genesiscz/utils/Stopwatch";
import { passesGlobs } from "./filters";
import { clonesProfile } from "./profile";
import type { DuplicateSet, DuplicatesReport } from "./render/types";

const log = logger.child({ component: "clones:collapse" });

export interface CollapseArgs {
    roots: string[];
    /** Drop file-groups whose per-file size is below this (bytes). */
    minSize?: number;
    /** Glob patterns: keep only files whose RELPATH or any path-segment matches. */
    include?: string[];
    /** Glob patterns: exclude files whose RELPATH or any path-segment matches (wins). */
    exclude?: string[];
    /** Aborts the underlying walk + hash. Hooked to SIGINT by the CLI. */
    signal?: AbortSignal;
    /** Directory pruning predicate forwarded to the walk. Lets the CLI skip
     *  entire `node_modules` / `.git` subtrees before any syscall is spent
     *  on them — far cheaper than post-filtering globs. */
    shouldEnter?: (dir: string) => boolean;
    /** Directory names never entered. Prefer this over `shouldEnter`: a name
     *  list keeps the native walk available. */
    pruneNames?: string[];
    /** `false` forces the in-process walk (tests, or a machine without clang). */
    nativeWalk?: boolean;
    /** Folder states of `tools du growth` (`dirStatesCovering()`): the native walk then lists only folders that
     *  changed or that hold a file of `minSize`. For unattended runs only: a small old file that grew in place
     *  is not seen before the next full growth walk. */
    dirStates?: string[];
    /** Forwarded to `walkFiles` — called per directory entered (high rate;
     *  cheap callback only). CLI uses this to drive a live spinner. Never
     *  fires on the native walk, which has no per-directory event. */
    onDirEntered?: (dir: string) => void;
    /** Coarse walk progress counted in FILES, from whichever walker ran. This
     *  is the only progress the native walk emits. */
    onWalkProgress?: (p: WalkProgress) => void;
    /** Forwarded to `findDuplicateFiles`: one call per finished stage. */
    onStage?: (stage: FindDuplicatesStage) => void;
    /** Forwarded to `findDuplicateFiles`. When provided, the hash phase
     *  reuses cached sha for unchanged files. */
    cache?: FileMetaCacheLike;
    /** P3 — opt-in prefix-hash pre-filter. Forwarded to `findDuplicateFiles`. */
    prefixHash?: boolean;
    /** Package-manager stores. A member under one of these always wins `keep`,
     *  is never a replace target, and stops the directory rollup. */
    keepOnlyRoots?: string[];
    /** Keep-only roots whose files may still be the REPLACE side when a byte-identical
     *  file elsewhere in the same store is the keep (`--rewrite-stores`). */
    rewritableRoots?: string[];
    /** Forwarded to `findDuplicateFiles` — injects keep-partner candidates. */
    partnerFor?: (path: string, size: number) => string[];
}

/** True when `path` equals `root` or sits below it. The filesystem root `/`
 *  already ends in the separator, so it contains every absolute path. */
function contains(root: string, path: string): boolean {
    return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** True when `path` equals one of `roots` or sits below it. */
export function isUnderAny(path: string, roots: readonly string[]): boolean {
    return roots.some((r) => contains(r, path));
}

/** Which root contains `absPath`? Used to relativize for glob matching across
 *  multi-root scans. Returns the first root that's an ancestor. */
function rootOf(absPath: string, roots: string[]): string | null {
    for (const r of roots) {
        if (contains(r, absPath)) {
            return r;
        }
    }

    return null;
}

interface DirInfo {
    fileCount: number;
    hash: string | null;
    bytes: number;
}

function commonAncestor(paths: string[]): string {
    if (paths.length === 0) {
        return "/";
    }

    const split = paths.map((p) => p.split(sep));
    const first = split[0];
    let i = 0;
    for (; i < first.length; i++) {
        if (!split.every((s) => s[i] === first[i])) {
            break;
        }
    }

    return first.slice(0, i).join(sep) || "/";
}

interface ListedFiles {
    files: string[];
    /** A dir named in `pruneNames` sits somewhere below: its contents are
     *  unknown, so the listing can never prove two dirs identical. */
    pruned: boolean;
}

/** Recursively gather every regular file under `dir` (no symlinks), never
 *  entering a dir whose name is in `prune` (the walk's own `pruneNames`). */
function listFiles(dir: string, prune: ReadonlySet<string>): ListedFiles {
    const out: ListedFiles = { files: [], pruned: false };
    let entries: Dirent[];
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
        log.debug({ err, dir }, "listFiles read failed");
        return out;
    }

    for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isSymbolicLink()) {
            continue;
        }

        if (e.isDirectory()) {
            if (prune.has(e.name)) {
                out.pruned = true;
                continue;
            }

            const sub = listFiles(p, prune);
            out.files.push(...sub.files);
            out.pruned ||= sub.pruned;
        } else if (e.isFile()) {
            out.files.push(p);
        }
    }

    return out;
}

function dirInfo(
    dir: string,
    { files, pruned }: ListedFiles,
    shaOf: Map<string, string>,
    sizeOf: Map<string, number>
): DirInfo {
    if (pruned) {
        return { fileCount: files.length, hash: null, bytes: 0 };
    }

    let bytes = 0;
    const h = createHash("sha256");
    for (const f of files) {
        const sha = shaOf.get(f);
        const size = sizeOf.get(f);
        if (sha === undefined || size === undefined) {
            return { fileCount: files.length, hash: null, bytes };
        }

        bytes += size;
        // dir identity = (relpath, sha) per file. Mode is intentionally NOT
        // hashed: cloning preserves each replace's original mode via dedupeFile's
        // chmodSync restore, so two dirs that differ only in file perms still
        // collapse cleanly into one DuplicateSet — fewer rows, same reclaim.
        h.update(relative(dir, f));
        h.update("\0");
        h.update(sha);
        h.update("\0");
    }

    return { fileCount: files.length, hash: h.digest("hex"), bytes };
}

function isAtOrAboveRoot(dir: string, roots: string[]): boolean {
    return roots.some((root) => dir === root || !relative(dir, root).startsWith(".."));
}

interface KeepRank {
    shared: boolean;
    priv: number;
}

/** Rank a keep candidate. A directory is ranked from its files: a cloned tree
 *  has nonzero clone ids and near-zero private bytes; a full copy does not. A
 *  FILE is ranked directly — calling `listFiles` on one is a guaranteed
 *  ENOTDIR plus a debug stack trace, and one 11.7 s duplicates run over two
 *  cloned node_modules copies wrote 24.9 MB of those into the day log. */
function keepRank(path: string, kind: "dir" | "file", listDirFiles: (dir: string) => string[]): KeepRank {
    if (kind === "file") {
        const id = getCloneId(path);
        const n = getPrivateSize(path);
        return {
            shared: id !== null && id !== 0n,
            priv: n === null ? Number.POSITIVE_INFINITY : n,
        };
    }

    let priv = 0;
    let shared = false;
    for (const f of listDirFiles(path)) {
        const id = getCloneId(f);
        if (id !== null && id !== 0n) {
            shared = true;
        }

        const n = getPrivateSize(f);
        if (n !== null) {
            priv += n;
        }
    }

    return { shared, priv };
}

/** Prefer a member that already shares extents so --apply clonefile's onto it
 *  (and frees the private copy) instead of the other way around. Lex path is
 *  the stable tie-break when clone-id and private size match. */
function pickKeep({
    members,
    kind,
    keepOnlyRoots,
    listDirFiles,
}: {
    members: string[];
    kind: "dir" | "file";
    keepOnlyRoots: readonly string[];
    listDirFiles: (dir: string) => string[];
}): string {
    if (keepOnlyRoots.length > 0) {
        const keepOnly = members.filter((m) => isUnderAny(m, keepOnlyRoots)).sort();
        if (keepOnly.length > 0) {
            return keepOnly[0];
        }
    }

    let best = members[0];
    let bestRank = keepRank(best, kind, listDirFiles);
    for (let i = 1; i < members.length; i++) {
        const candidate = members[i];
        const rank = keepRank(candidate, kind, listDirFiles);
        if (rank.shared !== bestRank.shared) {
            if (rank.shared) {
                best = candidate;
                bestRank = rank;
            }

            continue;
        }

        if (rank.priv !== bestRank.priv) {
            if (rank.priv < bestRank.priv) {
                best = candidate;
                bestRank = rank;
            }

            continue;
        }

        if (candidate < best) {
            best = candidate;
        }
    }

    return best;
}

/** Below this floor the native lister would return most of the tree as candidates and the JSON hand-off costs more
 *  than the in-process walk saves. It stood at 1 MB until 2026-12-30, so every saved plan (they use 100 KB) took the
 *  in-process walk each night, although less than 1% of the files of a checkout reach 100 KB. */
export const NATIVE_WALK_MIN_SIZE = 64 * 1024;

async function listCandidates(
    { roots, minSize, pruneNames, signal, onProgress }: Parameters<CandidateLister>[0],
    dirStates: string[] | undefined
): Promise<CandidateListing> {
    const endWalk = clonesProfile.start("walk.native");
    try {
        // The C walker reports once per 200k FILES, never per directory —
        // feeding that into a per-directory hook made a 378k-file tree render
        // "Scanned 1 dirs" and left trees under 200k files with no progress
        // at all.
        const r = await listBigFiles({ roots, minBytes: minSize, pruneNames, dirStates, signal, onProgress });
        logger.debug(
            {
                roots: roots.length,
                files: r.filesListed,
                dirs: r.dirs,
                deniedDirs: r.deniedDirs,
                big: r.files.length,
                dirsReused: r.dirsReused,
                dirStates: r.dirStates,
                walkMs: r.walkMs,
            },
            "collapse: native walk complete"
        );
        return {
            files: r.files.map((f) => ({ path: f.path, size: f.size, mtimeNs: f.mtimeNs })),
            walkedFiles: r.filesListed,
            walkedDirs: r.dirs,
            deniedDirs: r.deniedDirs,
        };
    } finally {
        endWalk();
    }
}

export async function collapseDuplicates({
    roots,
    minSize,
    include,
    exclude,
    signal,
    shouldEnter,
    pruneNames,
    nativeWalk,
    dirStates,
    onDirEntered,
    onWalkProgress,
    onStage,
    cache,
    prefixHash,
    keepOnlyRoots = [],
    rewritableRoots = [],
    partnerFor,
}: CollapseArgs): Promise<DuplicatesReport> {
    const sw = new Stopwatch();
    const shaOf = new Map<string, string>();
    const sizeOf = new Map<string, number>();
    const fileGroups: { sha256: string; size: number; paths: string[] }[] = [];
    // One stats accumulator across all roots — findDuplicateFiles ADDS to its
    // counters, so we get sum-of-roots in `stats` at the end.
    const stats = emptyFindDuplicatesStats();

    // ONE walk over every root, bucketed together: a file that is alone in its
    // own root still meets its twin in another root (the worktree case).
    const findOpts: Parameters<typeof findDuplicateFiles>[1] = { stats };
    if (minSize !== undefined) {
        findOpts.minSize = minSize;
    }
    if (signal !== undefined) {
        findOpts.signal = signal;
    }
    if (shouldEnter !== undefined) {
        findOpts.shouldEnter = shouldEnter;
    }
    if (pruneNames !== undefined) {
        findOpts.pruneNames = pruneNames;
    }
    if (nativeWalk !== false && process.platform === "darwin" && (minSize ?? 0) >= NATIVE_WALK_MIN_SIZE) {
        findOpts.candidateLister = (args) => listCandidates(args, dirStates);
    }
    if (onDirEntered !== undefined) {
        findOpts.onDirEntered = onDirEntered;
    }
    if (onWalkProgress !== undefined) {
        findOpts.onWalkProgress = onWalkProgress;
    }
    if (onStage !== undefined) {
        findOpts.onStage = onStage;
    }
    if (cache !== undefined) {
        findOpts.cache = cache;
    }
    if (prefixHash === true) {
        findOpts.prefixHash = true;
    }
    if (partnerFor !== undefined) {
        findOpts.partnerFor = partnerFor;
    }
    for (const g of await findDuplicateFiles(roots, findOpts)) {
        // If include/exclude prunes the group below 2 paths it is no longer a
        // duplicate — drop it. Keep-partner paths live outside every root and
        // are never glob-filtered.
        const filtered =
            (include && include.length > 0) || (exclude && exclude.length > 0)
                ? g.paths.filter((p) => {
                      const containingRoot = rootOf(p, roots);
                      if (containingRoot === null) {
                          return true;
                      }

                      return passesGlobs(relative(containingRoot, p), include, exclude);
                  })
                : g.paths;
        if (filtered.length < 2) {
            continue;
        }

        for (const p of filtered) {
            shaOf.set(p, g.sha256);
            sizeOf.set(p, g.size);
        }

        fileGroups.push({ sha256: g.sha256, size: g.size, paths: filtered });
    }

    // The ancestor walk re-enumerates the same dirs many times — once per
    // file group, once per cursor level. Memoise both the sorted file list
    // and the derived DirInfo so each dir is walked exactly once.
    // The rollup honours the walk's pruneNames: under `--targets all` it climbs
    // to whole checkouts, and must never read their `.git` databases.
    const prune = new Set(pruneNames ?? []);
    const filesCache = new Map<string, ListedFiles>();
    const listedCached = (dir: string): ListedFiles => {
        const hit = filesCache.get(dir);
        if (hit) {
            return hit;
        }

        const out = listFiles(dir, prune);
        out.files.sort();
        filesCache.set(dir, out);
        return out;
    };
    const listFilesCached = (dir: string): string[] => listedCached(dir).files;

    const dirCache = new Map<string, DirInfo>();
    const infoFor = (dir: string): DirInfo => {
        const cached = dirCache.get(dir);
        if (cached) {
            return cached;
        }

        const info = dirInfo(dir, listedCached(dir), shaOf, sizeOf);
        dirCache.set(dir, info);
        return info;
    };

    // Keep-only roots join the hard stop so a cache-side rollup can never
    // ascend into (or above) the package-manager store.
    const hardStopRoots = [...roots, ...keepOnlyRoots];
    const consumed = new Set<string>();
    const sets: DuplicateSet[] = [];
    const ancestor = commonAncestor(roots);
    // Name a set after the member that lives inside a scan root, so a set whose
    // keep is a store file does not read as "../../<store>/…".
    const displayName = (members: string[]): string => {
        const inRoot = members.find((m) => rootOf(m, roots) !== null) ?? members[0];
        return relative(ancestor, inRoot) || inRoot;
    };

    for (const g of fileGroups) {
        if (g.paths.some((p) => consumed.has(p))) {
            continue;
        }

        let bestDirs: string[] | null = null;
        let bestInfo: DirInfo | null = null;
        let cursor = g.paths.map((p) => dirname(p));

        while (cursor.every((d) => !isAtOrAboveRoot(d, hardStopRoots))) {
            const infos = cursor.map(infoFor);
            const counts = new Set(infos.map((i) => i.fileCount));
            // Null-hashed dirs must compare distinct from every other dir; key
            // on the dir path so the sentinel stays deterministic across runs.
            const hashes = new Set(infos.map((i, idx) => i.hash ?? `__null:${cursor[idx]}`));
            const basenames = new Set(cursor.map((d) => basename(d)));
            if (counts.size === 1 && hashes.size === 1 && basenames.size === 1 && infos[0].hash !== null) {
                bestDirs = [...cursor];
                bestInfo = infos[0];
                cursor = cursor.map((d) => dirname(d));
                continue;
            }

            break;
        }

        if (bestDirs && bestInfo) {
            const members = [...new Set(bestDirs)].sort();
            if (members.length >= 2) {
                for (const m of members) {
                    for (const f of listFilesCached(m)) {
                        consumed.add(f);
                    }
                }

                sets.push({
                    kind: "dir",
                    what: displayName(members),
                    copies: members.length,
                    eachBytes: bestInfo.bytes,
                    reclaimable: (members.length - 1) * bestInfo.bytes,
                    members,
                    // The rollup already listed every member with the memoised
                    // lister; ranking must not walk them a second time.
                    keep: pickKeep({ members, kind: "dir", keepOnlyRoots, listDirFiles: listFilesCached }),
                });
            }
        }
    }

    for (const g of fileGroups) {
        const remaining = g.paths.filter((p) => !consumed.has(p)).sort();
        if (remaining.length < 2) {
            continue;
        }

        for (const p of remaining) {
            consumed.add(p);
        }

        sets.push({
            kind: "file",
            what: displayName(remaining),
            copies: remaining.length,
            eachBytes: g.size,
            reclaimable: (remaining.length - 1) * g.size,
            members: remaining,
            keep: pickKeep({ members: remaining, kind: "file", keepOnlyRoots, listDirFiles: listFilesCached }),
        });
    }

    // A keep-only member that is not the keep can never be replaced, so it must
    // not inflate `copies` or `reclaimable`. It still holds blocks, so it is
    // kept aside as a store member for the freeable measure.
    const fixedRoots = keepOnlyRoots.filter((r) => !rewritableRoots.includes(r));
    const normalizedSets = sets.flatMap((set) => {
        const isFixed = (m: string): boolean => m !== set.keep && isUnderAny(m, fixedRoots);
        const members = set.members.filter((m) => !isFixed(m));
        if (members.length === set.members.length) {
            return [set];
        }

        if (members.length < 2) {
            return [];
        }

        return [
            {
                ...set,
                members,
                storeMembers: set.members.filter(isFixed),
                copies: members.length,
                reclaimable: (members.length - 1) * set.eachBytes,
            },
        ];
    });
    const totalReclaimable = normalizedSets.reduce((s, x) => s + x.reclaimable, 0);
    const dirSets = normalizedSets.filter((s) => s.kind === "dir").length;
    const fileSets = normalizedSets.length - dirSets;
    log.info(
        {
            roots,
            rootCount: roots.length,
            fileGroups: fileGroups.length,
            dirSets,
            fileSets,
            totalReclaimable,
            cacheHits: stats.cacheHits,
            cacheMisses: stats.cacheMisses,
            sha256Calls: stats.sha256Calls,
            elapsedMs: Math.round(sw.elapsedMs),
        },
        "collapseDuplicates complete"
    );
    return { roots, sets: normalizedSets, totalReclaimable, grouped: false, hardStop: roots, stats };
}
