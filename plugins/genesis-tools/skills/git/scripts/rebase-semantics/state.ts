import { dlopen, FFIType } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import {
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomicSync } from "../../../../lib/plugin-config.ts";
import { commonDir, git } from "./git";

export interface RunBranch {
    name: string;
    ref: string;
    parent: string | null;
    /** The tip before the move: the run file's own value for a move already pushed, else the ref, recorded once. */
    oldTip?: string;
}

export interface RunFile {
    base: string;
    oldBase: string | null;
    branches: RunBranch[];
    order: string[];
}

export interface VerdictRecord {
    verdict: "ok" | "fixed" | "intended";
    why: string;
    /** The R print the verdict judged; the verdict dies when the print changes. */
    rPrint: string | null;
    layer: string;
    tier: number;
    class: string;
    at: string;
}

export interface GateRecord {
    id: string;
    exit: number;
    tree: string;
    log: string;
    at: string;
    /** The command and paths the gate named when it was acknowledged: a receipt counts only for that same gate. */
    cmd?: string;
    paths?: string[];
}

export interface CauseRecord {
    path: string;
    because: string;
    why: string | null;
    layer: string;
    at: string;
}

export interface Ledger {
    verdicts: Record<string, VerdictRecord>;
    gates: GateRecord[];
    causes: CauseRecord[];
}

export interface DeviationRecord {
    layer: string;
    path: string;
    /** Entries ("<mode> <sha>" or null) at O, B and T: the input triple. */
    triple: [string | null, string | null, string | null];
    result: string | null;
    conflict: boolean;
    causes: string[];
}

export interface Store {
    records: DeviationRecord[];
}

export interface GateConfig {
    id: string;
    cmd: string;
    takesPaths?: boolean;
    covers?: string[];
    sees?: string[];
    when?: "each" | "last";
    branches?: string[];
    serial?: string;
    mandatory?: boolean;
    /** Set by `readConfig` for a mandatory gate the config does not define. */
    placeholder?: boolean;
}

export interface SemanticsConfig {
    gates: GateConfig[];
    generated: { globs: string[]; regenerate: string | null };
    tier1Scopes: string[];
    roles: Record<string, string[]>;
    /** False when the repo has no `git.semantics`; the two mandatory gates are then placeholders. */
    configured: boolean;
}

/** The state root: `<git common dir>/gt-semantics`, or GT_SEMANTICS_STATE_DIR (tests, dry runs). */
export function stateRoot(cwd: string): string {
    return process.env.GT_SEMANTICS_STATE_DIR || join(commonDir(cwd), "gt-semantics");
}

export function stateDir(cwd: string, baseSha: string): string {
    const dir = join(stateRoot(cwd), baseSha);
    mkdirSync(join(dir, "blobs"), { recursive: true });

    return dir;
}

export function readJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) {
        return fallback;
    }

    return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** The plugin's atomic write: parallel runs on one state folder never leave a torn file. */
export const writeAtomic = writeAtomicSync;

export function writeJson(path: string, value: unknown): void {
    writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

const LOCK_WAIT_MS = 90_000;
/** Every hold is one read, change and write; a lock older than this was left by a process that died. */
const LOCK_STALE_MS = 30_000;
const pause = new Int32Array(new SharedArrayBuffer(4));

function unlinkIfThere(path: string): void {
    try {
        unlinkSync(path);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
        }
    }
}

/**
 * Removes `lock` only when it is still the file that was judged stale. Reclaimers take `<lock>.reclaim` one at a time,
 * so a waiter that saw the old file cannot delete the fresh lock another waiter created after the first one cleared it.
 */
function reclaimStale(lock: string, ino: number): boolean {
    const held = takeGuard(`${lock}.reclaim`);

    if (!held) {
        return false;
    }

    try {
        const again = statSync(lock, { throwIfNoEntry: false });

        if (again && again.ino === ino && Date.now() - again.mtimeMs > LOCK_STALE_MS) {
            unlinkIfThere(lock);
        }
    } finally {
        releaseGuard(held);
    }

    return true;
}

/**
 * `flock(2)`, which holds the reclaim guard: the kernel drops the lock when its holder exits, so a guard is never
 * reclaimed by its path. Reclaiming by path let a waiter that saw an old guard remove the fresh one of a third
 * process. Null where libc cannot be opened (Windows); the guard is then a file only one process can create.
 */
const flock = (() => {
    const libc =
        process.platform === "darwin"
            ? "/usr/lib/libSystem.B.dylib"
            : process.platform === "linux"
              ? "libc.so.6"
              : null;

    if (!libc) {
        return null;
    }

    try {
        return dlopen(libc, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } }).symbols.flock;
    } catch {
        return null;
    }
})();
const LOCK_EX = 2;
const LOCK_NB = 4;

/** A reclaim guard this process holds: the open file whose flock it holds, or the file it created without flock. */
export type Guard = { fd: number } | { path: string };

/** Takes `guard`; null while another process holds it. The file stays on disk: removing it would break the flock. */
export function takeGuard(guard: string): Guard | null {
    if (flock) {
        const fd = openSync(guard, "a");

        if (flock(fd, LOCK_EX | LOCK_NB) === 0) {
            return { fd };
        }

        closeSync(fd);
        return null;
    }

    try {
        closeSync(openSync(guard, "wx"));
        return { path: guard };
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
            throw err;
        }

        const left = statSync(guard, { throwIfNoEntry: false });

        if (left && Date.now() - left.mtimeMs > LOCK_STALE_MS) {
            unlinkIfThere(guard);
        }

        return null;
    }
}

/** Gives `held` back: closing the file drops its flock; the file made without flock is removed. */
export function releaseGuard(held: Guard): void {
    if ("fd" in held) {
        closeSync(held.fd);
    } else {
        unlinkIfThere(held.path);
    }
}

/**
 * Removes `lock` when it still holds `token`. The check and the removal run under the reclaim guard, so no reclaimer
 * can replace the file between them. A guard that stays taken past the wait leaves the lock to go stale.
 */
function releaseLock(lock: string, token: string): void {
    const guard = `${lock}.reclaim`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let held = takeGuard(guard);

    while (!held) {
        if (Date.now() > deadline) {
            return;
        }

        Atomics.wait(pause, 0, 0, 5);
        held = takeGuard(guard);
    }

    try {
        if (ownsLock(lock, token)) {
            unlinkIfThere(lock);
        }
    } finally {
        releaseGuard(held);
    }
}

/** Runs `fn` while this process holds `<path>.lock`, a file only one process can create at a time. */
function withLock<T>(path: string, fn: () => T): T {
    const lock = `${path}.lock`;
    // The lock holds this run's token: a lock reclaimed as stale belongs to its successor, and release leaves it.
    const token = `${process.pid}:${randomUUID()}`;
    mkdirSync(dirname(path), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;

    for (;;) {
        try {
            writeFileSync(lock, token, { flag: "wx" });
            break;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
                throw err;
            }

            if (process.env.GT_SEMANTICS_LOCK_TRACE) {
                closeSync(openSync(process.env.GT_SEMANTICS_LOCK_TRACE, "a"));
            }
        }

        const held = statSync(lock, { throwIfNoEntry: false });

        // A reclaim another waiter holds goes through the pause and the deadline below, never a tight retry.
        if (held && Date.now() - held.mtimeMs > LOCK_STALE_MS && reclaimStale(lock, held.ino)) {
            continue;
        }

        if (Date.now() > deadline) {
            throw new Error(`${lock} was held for ${LOCK_WAIT_MS / 1000} s by another run on this state folder`);
        }

        Atomics.wait(pause, 0, 0, 25);
    }

    try {
        return fn();
    } finally {
        releaseLock(lock, token);
    }
}

function ownsLock(lock: string, token: string): boolean {
    try {
        return readFileSync(lock, "utf8") === token;
    } catch {
        return false;
    }
}

/** Reads a state file, changes it and writes it back under its lock, so parallel runs lose no update. */
function updateJson<T>(path: string, fallback: () => T, change: (value: T) => void): T {
    return withLock(path, () => {
        const value = readJson<T>(path, fallback());
        change(value);
        writeJson(path, value);

        return value;
    });
}

const emptyLedger = (): Ledger => ({ verdicts: {}, gates: [], causes: [] });

export function loadLedger(dir: string): Ledger {
    return readJson<Ledger>(join(dir, "ledger.json"), emptyLedger());
}

export function updateLedger(dir: string, change: (ledger: Ledger) => void): Ledger {
    return updateJson(join(dir, "ledger.json"), emptyLedger, change);
}

export function loadStore(dir: string): Store {
    return readJson<Store>(join(dir, "store.json"), { records: [] });
}

export function updateStore(dir: string, change: (store: Store) => void): Store {
    return updateJson<Store>(join(dir, "store.json"), () => ({ records: [] }), change);
}

export function loadRun(dir: string): RunFile | null {
    return readJson<RunFile | null>(join(dir, "run.json"), null);
}

export function updateRun(dir: string, fallback: RunFile, change: (run: RunFile) => void): RunFile {
    return updateJson(join(dir, "run.json"), () => fallback, change);
}

/**
 * A layer name usable as a file name. A ref the cleanup had to change gets a digest of the ref, so
 * `feature/topic` and `feature-topic` never share a state file.
 */
export function layerName(ref: string): string {
    const short = ref.replace(/^refs\/heads\//, "");
    const clean = short.replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "");

    return clean === short ? clean : `${clean}-${createHash("sha1").update(short).digest("hex").slice(0, 8)}`;
}

/** Every state folder of the clone, newest first. */
export function stateDirs(cwd: string): string[] {
    const root = stateRoot(cwd);

    if (!existsSync(root)) {
        return [];
    }

    return readdirSync(root)
        .map((name) => join(root, name))
        .filter((p) => statSync(p).isDirectory())
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

export function now(): string {
    return new Date().toISOString();
}

const TEST_GATE: GateConfig = {
    id: "tests",
    cmd: "<test command>",
    takesPaths: true,
    covers: ["**"],
    sees: ["body", "value", "both", "stale-test", "dep-declared"],
    mandatory: true,
    placeholder: true,
};

const TYPECHECK_GATE: GateConfig = {
    id: "typecheck",
    cmd: "<typecheck command>",
    covers: ["**"],
    sees: ["gone", "renamed", "interface", "dangling"],
    mandatory: true,
    placeholder: true,
};

/**
 * Master 5 and 13.6: G0 (every gate that takes the test paths) and the typecheck are mandatory
 * whatever the config says; a config without one gets a placeholder for it.
 */
export function withMandatoryGates(gates: GateConfig[]): GateConfig[] {
    const isTypecheck = (g: GateConfig): boolean => g.id === "typecheck" || (g.sees ?? []).includes("interface");
    const out = gates.map((g) => (g.takesPaths || isTypecheck(g) ? { ...g, mandatory: true } : { ...g }));

    if (!out.some((g) => g.takesPaths)) {
        out.unshift({ ...TEST_GATE });
    }

    if (!out.some(isTypecheck)) {
        out.push({ ...TYPECHECK_GATE });
    }

    return out;
}

/**
 * The repository config, in the order `tools git config show` reads it (src/utils/git/repo-config.ts):
 * `<checkout>/.claude/genesis-tools.config.json`, then the file in the common git dir. The plugin runs without the
 * app's modules, so the order is repeated here; the checkout and main-checkout roots stay as older fallbacks.
 */
export function configCandidates(cwd: string): string[] {
    const top = git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
    const common = commonDir(cwd);

    return [
        join(top, ".claude", "genesis-tools.config.json"),
        join(common, "genesis-tools.config.json"),
        join(top, "genesis-tools.config.json"),
        join(dirname(common), "genesis-tools.config.json"),
    ];
}

export function readConfig(cwd: string): SemanticsConfig {
    const file = configCandidates(cwd).find((p) => existsSync(p));
    const raw = file
        ? ((JSON.parse(readFileSync(file, "utf8")) as { git?: { semantics?: Partial<SemanticsConfig> } }).git
              ?.semantics ?? null)
        : null;

    return {
        gates: withMandatoryGates(raw?.gates ?? []),
        generated: { globs: raw?.generated?.globs ?? [], regenerate: raw?.generated?.regenerate ?? null },
        tier1Scopes: raw?.tier1Scopes ?? [],
        roles: raw?.roles ?? {},
        configured: raw !== null,
    };
}
