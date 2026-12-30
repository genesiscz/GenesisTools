// C-engine runner: compiles native/clonesize.c on demand (cached, rebuilt only
// when the source is newer). Two ways to invoke the same native core:
//   • scanWithCFfi — DEFAULT. dlopen the compiled dylib and call it via bun:ffi
//     (no subprocess). The parallel pthread/getattrlistbulk core runs in native
//     code; bun just passes args and reads back the JSON string.
//   • scanWithC   — reference/fallback. runs the compiled binary as a subprocess.
//
// This is the fast path used by `tools du clonesize` — the whole point of the
// tool is speed on huge clonefile trees, and the parallel C core is what delivers
// it (~4.7s on GenesisTools' 388k files, ~56% faster than the pre-skip engine).

import { CString, dlopen, FFIType, ptr, suffix } from "bun:ffi";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { type PerformanceMode, performanceCode } from "./performance";
import type {
    ClonesizeResult,
    CloudBackedResult,
    CloudFileEntry,
    CloudFilesResult,
    DuSizeWire,
    PartnersResult,
    ScanOptions,
    VolumeInfo,
} from "./types";

const prof = profiler.scope("du.engine");

const NATIVE_DIR = join(import.meta.dir, "..", "native");
const SRC = join(NATIVE_DIR, "clonesize.c");
const BIN = join(NATIVE_DIR, "clonesize");
const DYLIB = join(NATIVE_DIR, `libclonesize.${suffix}`);
const SHIM_SRC = join(NATIVE_DIR, "l2p_shim.c");
const SHIM = join(NATIVE_DIR, "libl2pshim.dylib");

/**
 * Xcode or the Command Line Tools are installed. `xcode-select -p` never prompts, while /usr/bin/clang and
 * /usr/bin/swiftc exist on every Mac and, without the tools, open the "install the developer tools" dialog instead
 * of compiling.
 */
export function hasDeveloperTools(): boolean {
    const found = spawnSync("xcode-select", ["-p"], { encoding: "utf8" });
    return found.status === 0 && existsSync(found.stdout.trim());
}

/** Throws an actionable error, before clang can open the install dialog, when nothing can compile `src`. */
export function assertCanCompile(src: string, developerTools: () => boolean = hasDeveloperTools): void {
    if (developerTools()) {
        return;
    }

    throw new Error(
        `The native engine (${basename(src)}) is not compiled yet, and compiling it needs Xcode or the Command Line Tools.\n` +
            `  source: ${src}\n` +
            `  Install them with \`xcode-select --install\`, then run the command again.`
    );
}

/**
 * Compiles beside `out` and renames over it, so a program that runs or has loaded the old file keeps it. Writing
 * into the file itself changes the code under a live `tools du`.
 */
function compileTo(out: string, args: string[]): void {
    const partial = `${out}.${process.pid}.tmp`;

    try {
        execFileSync("clang", [...args, "-o", partial], { stdio: "pipe" });
        renameSync(partial, out);
    } finally {
        rmSync(partial, { force: true });
    }
}

/**
 * Ensure the non-variadic fcntl shim dylib exists (needed by the Bun engine's
 * FFI path — see scan-worker.ts). Compiled on demand and cached.
 */
export function ensureShim(): string {
    const needBuild =
        !existsSync(SHIM) || (existsSync(SHIM_SRC) && statSync(SHIM_SRC).mtimeMs > statSync(SHIM).mtimeMs);
    if (needBuild) {
        assertCanCompile(SHIM_SRC);
        logger.debug({ src: SHIM_SRC, out: SHIM }, "du: compiling l2p_shim.c");
        compileTo(SHIM, ["-O2", "-dynamiclib", SHIM_SRC]);
    }
    return SHIM;
}

/**
 * Ensure the C binary exists and is newer than its source. Compiles with clang
 * (cc is aliased to `claude` on this machine — never use cc). Returns the binary
 * path. Throws with an actionable message if clang is unavailable.
 */
export function ensureBinary(): string {
    const needBuild = !existsSync(BIN) || (existsSync(SRC) && statSync(SRC).mtimeMs > statSync(BIN).mtimeMs);

    if (needBuild) {
        assertCanCompile(SRC);
        logger.debug({ src: SRC, bin: BIN }, "du: compiling clonesize.c");
        try {
            compileTo(BIN, ["-O2", "-pthread", SRC]);
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
                `Failed to compile the clonesize C engine with clang.\n` +
                    `  source: ${SRC}\n` +
                    `  Ensure the Xcode command-line tools are installed (xcode-select --install).\n` +
                    `  Underlying error: ${detail}`
            );
        }
    }

    return BIN;
}

/**
 * Ensure the C engine compiled as a shared library (for the bun:ffi path).
 * Compiled on demand and cached, rebuilt when the source is newer.
 */
export function ensureDylib(): string {
    const needBuild = !existsSync(DYLIB) || (existsSync(SRC) && statSync(SRC).mtimeMs > statSync(DYLIB).mtimeMs);

    if (needBuild) {
        assertCanCompile(SRC);
        logger.debug({ src: SRC, dylib: DYLIB }, "du: compiling clonesize.c as dylib");
        try {
            compileTo(DYLIB, ["-O2", "-pthread", "-dynamiclib", SRC]);
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new Error(
                `Failed to compile the clonesize C engine as a dylib with clang.\n` +
                    `  source: ${SRC}\n` +
                    `  Ensure the Xcode command-line tools are installed (xcode-select --install).\n` +
                    `  Underlying error: ${detail}`
            );
        }
    }

    return DYLIB;
}

type ClonesizeLib = ReturnType<typeof openLib>;
let libCache: ClonesizeLib | null = null;

function openLib() {
    const path = ensureDylib();
    return dlopen(path, {
        // char* clonesize_run_json(const char* path, int threads, int freeable,
        //                          unsigned long long min_bytes,
        //                          const char* const* excludes, int nexcludes,
        //                          int depth, int freeable_tree,
        //                          unsigned long long changed_since,
        //                          const char* cache_dir, int cache_read, int include_cloud)
        //
        // Sentinels the C side expects, none of which are valid values:
        //   threads       0  => what clonesize_set_performance decides
        //   min_bytes     0  => keep every file
        //   depth        -1  => no per-directory tree
        //   changed_since 0  => mtime filter OFF (g_mtime_min in clonesize.c). NOT
        //                       "epoch zero": a real cutoff is always > 0, and the
        //                       CLI rejects a zero-length window before reaching here.
        //   cache_dir  NULL  => extent cache disabled entirely
        clonesize_run_json: {
            args: [
                FFIType.ptr,
                FFIType.i32,
                FFIType.i32,
                FFIType.u64,
                FFIType.ptr,
                FFIType.i32,
                FFIType.i32,
                FFIType.i32,
                FFIType.u64,
                FFIType.ptr,
                FFIType.i32,
                FFIType.i32,
            ],
            returns: FFIType.ptr,
        },
        // void clonesize_set_performance(int mode): 0 auto, 1 low, 2 balanced, 3 fast; holds until the next call
        clonesize_set_performance: { args: [FFIType.i32], returns: FFIType.void },
        // char* clonesize_volume_json(const char* mount)
        clonesize_volume_json: { args: [FFIType.ptr], returns: FFIType.ptr },
        // char* clonesize_partners_json(const char* target, const char* root, int threads, int topn)
        clonesize_partners_json: {
            args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.i32],
            returns: FFIType.ptr,
        },
        // char* clonesize_cloudfiles_json(const char* root, int threads, unsigned long long min_bytes, int include_cloud)
        clonesize_cloudfiles_json: {
            args: [FFIType.ptr, FFIType.i32, FFIType.u64, FFIType.i32],
            returns: FFIType.ptr,
        },
        clonesize_free: { args: [FFIType.ptr], returns: FFIType.void },
    });
}

function getLib(): ClonesizeLib {
    if (!libCache) {
        libCache = openLib();
    }
    return libCache;
}

/**
 * Run the C engine via bun:ffi (dlopen'd dylib) — no subprocess. This is the
 * preferred native path: the parallel pthread/getattrlistbulk core runs in
 * optimized native code, invoked directly through FFI instead of a fork+exec+JSON
 * pipe. Falls back cleanly to the subprocess path (scanWithC) on any FFI error.
 */
export function scanWithCFfi(opts: ScanOptions): ClonesizeResult {
    const { symbols } = getLib();
    symbols.clonesize_set_performance(performanceCode(opts.performance));

    // Build a char*[] for --exclude (kept referenced until after the call so the
    // GC can't move/free the underlying buffers mid-FFI).
    const exStrings = opts.exclude ?? [];
    const exBufs = exStrings.map((e) => Buffer.from(`${e}\0`, "utf8"));
    const exPtrs = new BigUint64Array(exBufs.length);
    for (let i = 0; i < exBufs.length; i++) {
        exPtrs[i] = BigInt(ptr(exBufs[i]!));
    }

    const pathBuf = Buffer.from(`${opts.path}\0`, "utf8");
    const cacheBuf = opts.cacheDir ? Buffer.from(`${opts.cacheDir}\0`, "utf8") : null;

    const end = prof.start("c-ffi.run");
    const resPtr = symbols.clonesize_run_json(
        ptr(pathBuf),
        opts.threads && opts.threads > 0 ? opts.threads : 0,
        opts.freeable ? 1 : 0,
        BigInt(opts.minBytes && opts.minBytes > 0 ? opts.minBytes : 0),
        exBufs.length > 0 ? ptr(exPtrs) : null,
        exBufs.length,
        opts.depth !== undefined && opts.depth >= 0 ? opts.depth : -1,
        opts.freeableTree ? 1 : 0,
        BigInt(opts.changedSince && opts.changedSince > 0 ? opts.changedSince : 0),
        cacheBuf ? ptr(cacheBuf) : null,
        opts.noCache ? 0 : 1,
        opts.includeCloud ? 1 : 0
    );
    end();

    if (!resPtr) {
        throw new Error("clonesize dylib returned NULL (scan failed)");
    }

    const json = new CString(resPtr).toString();
    symbols.clonesize_free(resPtr);
    // keep the arg buffers alive until here
    void exBufs;
    void cacheBuf;
    return SafeJSON.parse(json) as ClonesizeResult;
}

interface CloudFilesJson {
    files_listed: number;
    dirs: number;
    denied_dirs: number;
    read_errors?: number;
    cloud_backed: CloudBackedResult;
    skipped_cloud: string[];
    files: { path: string; size: number; alloc: number; domain?: string; provider?: string }[];
}

/**
 * Cloud-backed files under `root` that are on this disk: inside a File Provider
 * domain, not dataless, allocated at least `minBytes`. One listing walk; no file
 * is opened, a dataless folder is not entered, and the walk threads run with
 * dataless materialization OFF.
 */
export function listCloudFiles(opts: {
    root: string;
    minBytes?: number;
    threads?: number;
    includeCloud?: boolean;
}): CloudFilesResult {
    const { symbols } = getLib();
    symbols.clonesize_set_performance(performanceCode());
    const rootBuf = Buffer.from(`${opts.root}\0`, "utf8");
    const end = prof.start("c-ffi.cloudfiles");
    const resPtr = symbols.clonesize_cloudfiles_json(
        ptr(rootBuf),
        opts.threads && opts.threads > 0 ? opts.threads : 0,
        BigInt(Math.max(0, Math.floor(opts.minBytes ?? 0))),
        opts.includeCloud ? 1 : 0
    );
    end();
    if (!resPtr) {
        throw new Error("clonesize dylib returned NULL (cloud file listing failed)");
    }

    const json = new CString(resPtr).toString();
    symbols.clonesize_free(resPtr);
    const raw = SafeJSON.parse(json) as CloudFilesJson;
    const files: CloudFileEntry[] = raw.files.map((f) => ({
        path: f.path,
        size: f.size,
        alloc: f.alloc,
        domain: f.domain ?? "",
        provider: f.provider ?? "",
    }));
    files.sort((a, b) => b.alloc - a.alloc || a.path.localeCompare(b.path));
    logger.debug(
        { root: opts.root, listed: raw.files_listed, local: files.length, dataless: raw.cloud_backed.dataless_files },
        "du: listed downloaded cloud files"
    );
    return {
        root: opts.root,
        filesListed: raw.files_listed,
        dirs: raw.dirs,
        deniedDirs: raw.denied_dirs,
        readErrors: raw.read_errors ?? 0,
        skippedCloud: raw.skipped_cloud,
        cloud: raw.cloud_backed,
        files,
    };
}

/** What `clonesize --dusize <root>` answers (`tools du size`). */
export interface DuSizeResult {
    /** What `du -sk` prints: allocated KiB, rounded up. */
    kib: number;
    bytes: number;
    files: number;
    dirs: number;
    hardlinkedInodes: number;
    walkMs: number;
    deniedDirs: number;
    readErrors: number;
    /** Cloud-provider roots and dataless folders the walk did not enter, where du would. */
    skippedCloud: number;
    /** Mounted volumes inside the root the walk did not cross, where du would; null when the reply did not say. */
    skippedMounts: number | null;
}

/**
 * The reply of `clonesize --dusize <root>`: what `du -sk root` reports, from the engine's listing walk (one parallel
 * getattrlistbulk pass, no file opened, a hard-linked inode once). A root that could not be read answers with `dirs`
 * 0. Throws on a reply that is not JSON.
 */
export function parseDuSize(json: string): DuSizeResult {
    const raw = SafeJSON.parse(json) as DuSizeWire;
    return {
        kib: raw.kib,
        bytes: raw.bytes,
        files: raw.files,
        dirs: raw.dirs,
        hardlinkedInodes: raw.hardlinked_inodes,
        walkMs: raw.walk_ms,
        deniedDirs: raw.denied_dirs,
        readErrors: raw.read_errors,
        skippedCloud: raw.skipped_cloud,
        // A reply without the field (an older binary) does not say; null keeps that apart from a counted 0.
        skippedMounts: raw.skipped_mounts ?? null,
    };
}

/** Read the volume's authoritative used/free bytes (ATTR_VOL_*) for a mount point. */
export function readVolumeInfo(mount: string): VolumeInfo {
    const { symbols } = getLib();
    const buf = Buffer.from(`${mount}\0`, "utf8");
    const resPtr = symbols.clonesize_volume_json(ptr(buf));
    if (!resPtr) {
        throw new Error(`Could not read volume attributes for ${mount} (is it a mount point?)`);
    }

    const json = new CString(resPtr).toString();
    symbols.clonesize_free(resPtr);
    return SafeJSON.parse(json) as VolumeInfo;
}

/**
 * Two-phase clone-partner query: scan `target` for the blocks it shares, then
 * scan `root` for every other file holding those same blocks.
 */
export function scanPartners(opts: {
    target: string;
    root: string;
    threads?: number;
    performance?: PerformanceMode;
    top?: number;
}): PartnersResult {
    const { symbols } = getLib();
    symbols.clonesize_set_performance(performanceCode(opts.performance));
    const targetBuf = Buffer.from(`${opts.target}\0`, "utf8");
    const rootBuf = Buffer.from(`${opts.root}\0`, "utf8");

    const end = prof.start("c-ffi.partners");
    const resPtr = symbols.clonesize_partners_json(
        ptr(targetBuf),
        ptr(rootBuf),
        opts.threads && opts.threads > 0 ? opts.threads : 0,
        opts.top && opts.top > 0 ? opts.top : 30
    );
    end();

    if (!resPtr) {
        throw new Error("clonesize dylib returned NULL (partner scan failed)");
    }

    const json = new CString(resPtr).toString();
    symbols.clonesize_free(resPtr);
    return SafeJSON.parse(json) as PartnersResult;
}

/** Run the C engine as a subprocess and return the parsed result. */
export function scanWithC(opts: ScanOptions): ClonesizeResult {
    const bin = ensureBinary();
    const args = ["--format", "json", "--performance", opts.performance ?? "auto"];
    if (opts.threads && opts.threads > 0) {
        args.push("--threads", String(opts.threads));
    }
    if (opts.freeable) {
        args.push("--freeable");
    }
    if (opts.minBytes && opts.minBytes > 0) {
        args.push("--min-bytes", String(opts.minBytes));
    }
    if (opts.depth !== undefined && opts.depth >= 0) {
        args.push("--depth", String(opts.depth));
    }
    if (opts.freeableTree) {
        args.push("--freeable-tree");
    }
    if (opts.changedSince && opts.changedSince > 0) {
        args.push("--changed-since", String(opts.changedSince));
    }
    if (opts.cacheDir) {
        args.push("--cache-dir", opts.cacheDir);
    }
    if (opts.noCache) {
        args.push("--no-cache");
    }
    if (opts.includeCloud) {
        args.push("--include-cloud");
    }
    for (const ex of opts.exclude ?? []) {
        args.push("--exclude", ex);
    }
    args.push(opts.path);

    logger.debug({ bin, args }, "du: running C engine");
    // node_modules trees can emit a lot of JSON; give a generous buffer.
    const end = prof.start("c-subprocess.run");
    const stdout = execFileSync(bin, args, { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 });
    end();
    return SafeJSON.parse(stdout) as ClonesizeResult;
}

export interface BigFileEntry {
    path: string;
    size: number;
    alloc: number;
    fileid: number;
    /** APFS mtime in nanoseconds; past 2^53, so it travels as a string in the JSON. */
    mtimeNs: bigint;
    nlink: number;
    flags: number;
    cloneId: string;
}

export interface BigFilesResult {
    filesListed: number;
    dirs: number;
    walkMs: number;
    threads: number;
    deniedDirs: number;
    /** Roots the walker accepted. Compared against the roots we sent, so a
     *  silently dropped root can never read as "that tree holds nothing". */
    roots: number;
    /** Directory listings that failed part way. Non-zero also makes the C
     *  binary exit non-zero, so this never arrives here on its own. */
    readErrors: number;
    /** Folders taken from `dirStates` instead of a listing; 0 without them. */
    dirsReused: number;
    /** What became of each `dirStates` file: `used`, or why it could not serve (`missing`, `other-options`, …). */
    dirStates: string[];
    files: BigFileEntry[];
}

interface BigFilesJson {
    files_listed: number;
    dirs: number;
    roots?: number;
    walk_ms: number;
    threads: number;
    denied_dirs: number;
    read_errors?: number;
    dirs_reused?: number;
    dir_states?: string[];
    files: {
        path: string;
        size: number;
        alloc: number;
        fileid: number;
        mtime_ns: string;
        nlink: number;
        flags: number;
        clone_id: string;
    }[];
}

interface BigFilesProgress {
    files: number;
    dir: string;
}

export interface ListBigFilesOptions {
    roots: string[];
    /** Files with a logical size below this are not returned (they are still walked). */
    minBytes: number;
    /** Directory names never entered (`.git`). */
    pruneNames?: string[];
    /** List only files with one of these extensions (after the last dot, any case). Empty or absent: every one. */
    exts?: string[];
    /** A file whose name starts with one of these is listed whatever its size, extension or flags. */
    keepPrefixes?: string[];
    /** List only UF_COMPRESSED (decmpfs) files. */
    compressedOnly?: boolean;
    /**
     * State files of an `--index` walk (`dirStatesCovering()`). A folder they prove unchanged and without a file of
     * `minBytes` is not listed. Not with `keepPrefixes`, which asks for files below `minBytes`.
     */
    dirStates?: string[];
    threads?: number;
    /** Kills the subprocess; the returned promise then rejects with `signal.reason`. */
    signal?: AbortSignal;
    /** One call per 200k FILES listed, with the directory the walker was in.
     *  There is no per-directory event on this path. */
    onProgress?: (p: BigFilesProgress) => void;
}

/**
 * Every regular file at or above `minBytes` under `roots`, from ONE parallel
 * getattrlistbulk pass of the C engine (`--bigfiles`). This is the walk
 * `findDuplicateFiles` uses on macOS: it never opens a file and never asks for
 * PRIVATESIZE, so it lists about 370k files per second per tree, against
 * roughly 27k for the in-process walk. Runs as a subprocess so the event loop
 * stays free for spinners and SIGINT while the kernel does the work.
 */
export async function listBigFiles(opts: ListBigFilesOptions): Promise<BigFilesResult> {
    const bin = ensureBinary();
    const args = ["--bigfiles", "--min-bytes", String(Math.max(0, Math.floor(opts.minBytes)))];
    if (opts.threads && opts.threads > 0) {
        args.push("--threads", String(opts.threads));
    }
    for (const name of opts.pruneNames ?? []) {
        args.push("--prune-name", name);
    }
    for (const ext of opts.exts ?? []) {
        args.push("--ext", ext);
    }
    for (const prefix of opts.keepPrefixes ?? []) {
        args.push("--keep-prefix", prefix);
    }
    if (opts.compressedOnly) {
        args.push("--compressed-only");
    }
    for (const state of opts.dirStates ?? []) {
        args.push("--dir-state", state);
    }
    args.push(...opts.roots);

    // An "abort" listener never fires for a signal that is already aborted,
    // so check first: otherwise the whole native walk runs before the throw.
    opts.signal?.throwIfAborted();
    logger.debug({ bin, roots: opts.roots.length, minBytes: opts.minBytes }, "du: listing big files natively");
    const end = prof.start("c-subprocess.bigfiles");
    const proc = Bun.spawn([bin, ...args], { stdout: "pipe", stderr: "pipe" });
    const onAbort = () => proc.kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const stderrTail: string[] = [];
    const drainStderr = async () => {
        let pending = "";
        for await (const chunk of proc.stderr) {
            pending += Buffer.from(chunk).toString("utf8");
            const lines = pending.split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
                if (line.startsWith('{"progress":true')) {
                    const p = SafeJSON.parse(line) as BigFilesProgress;
                    opts.onProgress?.(p);
                    continue;
                }

                if (line.length > 0) {
                    logger.debug({ line }, "du: bigfiles stderr");
                    stderrTail.push(line);
                    if (stderrTail.length > 5) {
                        stderrTail.shift();
                    }
                }
            }
        }
    };

    try {
        const [stdout] = await Promise.all([new Response(proc.stdout).text(), drainStderr()]);
        const code = await proc.exited;
        opts.signal?.throwIfAborted();
        if (code !== 0) {
            throw new Error(`clonesize --bigfiles exited with ${code}: ${stderrTail.join(" | ")}`);
        }

        const raw = SafeJSON.parse(stdout) as BigFilesJson;
        const rootsWalked = raw.roots ?? opts.roots.length;
        if (rootsWalked !== opts.roots.length) {
            throw new Error(`clonesize --bigfiles walked ${rootsWalked} of ${opts.roots.length} root(s)`);
        }

        return {
            filesListed: raw.files_listed,
            dirs: raw.dirs,
            walkMs: raw.walk_ms,
            threads: raw.threads,
            deniedDirs: raw.denied_dirs,
            roots: rootsWalked,
            readErrors: raw.read_errors ?? 0,
            dirsReused: raw.dirs_reused ?? 0,
            dirStates: raw.dir_states ?? [],
            files: raw.files.map((f) => ({
                path: f.path,
                size: f.size,
                alloc: f.alloc,
                fileid: f.fileid,
                mtimeNs: BigInt(f.mtime_ns),
                nlink: f.nlink,
                flags: f.flags,
                cloneId: f.clone_id,
            })),
        };
    } catch (err) {
        // Without this the multi-threaded walker keeps draining to completion
        // while the caller has already started its in-process fallback over
        // the same roots, and the parent cannot exit until it finishes.
        proc.kill();
        throw err;
    } finally {
        opts.signal?.removeEventListener("abort", onAbort);
        end();
    }
}

/** Metadata contract for transparent compression. The CLI injects these records
 * into the shared engine, keeping @genesiscz/utils independent of @app/du. */
export interface CompressionFileEntry {
    path: string;
    size: number;
    allocated: number;
    flags: number;
    ino: number;
    mtimeMs: number;
    nlink: number;
    mtimeNs?: string;
    cloneId: string;
}

/** What the walker may leave out at discovery, so a broad root never returns every regular file. */
export type CompressionListBounds = Partial<
    Pick<ListBigFilesOptions, "minBytes" | "exts" | "keepPrefixes" | "compressedOnly">
>;

export async function listCompressionFiles(
    root: string,
    bounds: CompressionListBounds = {}
): Promise<CompressionFileEntry[]> {
    return (await listCompressionListing(root, bounds)).entries;
}

/** The bounded listing plus how many regular files the walk saw, so a caller can report what discovery left out. */
export async function listCompressionListing(
    root: string,
    bounds: CompressionListBounds = {}
): Promise<{ entries: CompressionFileEntry[]; walked: number }> {
    const result = await listBigFiles({ ...bounds, roots: [root], minBytes: bounds.minBytes ?? 0 });

    if (result.deniedDirs > 0 || result.readErrors > 0) {
        throw new Error("Compression listing is incomplete: unreadable directories");
    }

    const entries = result.files.map((file) => ({
        path: file.path,
        size: file.size,
        allocated: file.alloc,
        flags: file.flags,
        ino: file.fileid,
        mtimeMs: Number(file.mtimeNs) / 1e6,
        mtimeNs: file.mtimeNs.toString(),
        nlink: file.nlink,
        cloneId: file.cloneId === "0" ? "" : file.cloneId,
    }));

    return { entries, walked: result.filesListed };
}
