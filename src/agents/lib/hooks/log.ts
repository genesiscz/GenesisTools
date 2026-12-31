import {
    appendFileSync,
    chmodSync,
    closeSync,
    existsSync,
    linkSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    type Stats,
    statSync,
    unlinkSync,
    writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
// From its home, not through ./config: config imports the diff section, which imports diff/full, which imports this
// file, so a process that loaded diff/full first met FULL_DIFF_MODES before its initialization.
import { defaultLogPath } from "./sections/core";

export interface DecisionRecord {
    at: string;
    phase: "pre" | "post" | "guard" | "diag" | "stop" | "question" | "orders";
    harness: string;
    session?: string;
    toolUseId?: string;
    decision: string;
    reason: string;
    [key: string]: unknown;
}

/**
 * 🛑 This module and everything it reaches runs on the hot path of EVERY Bash call, so it
 * deliberately does NOT import `@genesiscz/utils/logger`. Measured 2026-09-20: importing the
 * pino facade costs 14.9 ms and `Storage` another 16.2 ms, against a whole-hook budget of
 * about 45 ms. Diagnostics go into the same JSONL as the decisions, which is also where a
 * reader is already looking.
 */
let diagPath = defaultLogPath();

export function setDiagLogPath(path: string): void {
    diagPath = path;
}

/**
 * The decision log can hold the command verbatim (see `logCommands`), so it is created mode
 * 0600 inside a 0700 directory rather than inheriting the umask's 0644/0755. A log that
 * pre-dates this code keeps whatever mode it was created with, so it is tightened once per
 * process — not per record, because a hook writes one or two records and then exits.
 */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** Log paths whose MODE has been checked in this process; the stat happens once. */
const tightened = new Set<string>();

/**
 * Bytes believed to be in each log, seeded from one `stat` and then tracked in memory.
 *
 * The size is checked on EVERY record, not once per process. A hook binary writes one or two
 * records and exits, so a per-process check was enough for it — but `logDecision` is exported
 * and a long-lived writer would then never rotate, however far past the cap it went. Counting
 * in memory keeps that exact without a `stat` per record.
 */
const sizes = new Map<string, number>();

/**
 * Rotate once past this many bytes, keeping ONE generation. The cap is settable
 * (`maxLogBytes`); this is the fallback for `hookDiag`, which has no config in hand.
 *
 * Append-only with no cap grows forever, and while `logCommands` is `"shadow"` — the shipped
 * default — every command is in there verbatim. `hooks gc` sweeps captures and never touched
 * this file.
 */
let maxBytes = 16_000_000;

export function setMaxLogBytes(bytes: number): void {
    maxBytes = bytes;
}

/** A rotation lock older than this belongs to a process that died holding it. */
const STALE_ROTATION_MS = 10_000;

/** The size on disk right now, 0 when there is no log. */
function sizeOnDisk(path: string): number {
    try {
        return statSync(path).size;
    } catch {
        // No log: nothing has been written yet, or another process just rotated it away.
        return 0;
    }
}

/** Creates `lock` only when absent and writes a token into it, so its release can tell whose it is. */
function createLock(lock: string): string | null {
    const token = `${process.pid}-${Math.random().toString(36).slice(2)}`;

    try {
        const fd = openSync(lock, "wx", FILE_MODE);

        try {
            writeSync(fd, token);
        } finally {
            closeSync(fd);
        }

        return token;
    } catch {
        // Held by someone else. Logging here would recurse into `append`.
        return null;
    }
}

/**
 * Takes the rotation lock, clearing one left behind by a crashed rotator. Returns this holder's
 * token, or `null` when another process holds it.
 *
 * A stale lock is renamed aside, never unlinked in place: two processes could both judge it stale,
 * and the second unlink then deleted the lock the first had just created, so both believed they
 * held it. After the rename the moved file must be the SAME inode that was judged stale. When a
 * fresh lock was taken in between, it is linked back (a link never overwrites) and this process
 * backs off.
 *
 * @internal exported for the lock tests
 */
export function takeRotationLock(lock: string): string | null {
    const token = createLock(lock);

    if (token !== null) {
        return token;
    }

    let stale: Stats;

    try {
        stale = statSync(lock);
    } catch {
        // Released between our attempt and this stat: try once more.
        return createLock(lock);
    }

    if (Date.now() - stale.mtimeMs < STALE_ROTATION_MS) {
        return null;
    }

    const claimed = `${lock}.${process.pid}.stale`;

    try {
        renameSync(lock, claimed);
    } catch {
        // Another process moved it first; that one takes over.
        return null;
    }

    try {
        if (statSync(claimed).ino !== stale.ino) {
            try {
                linkSync(claimed, lock);
            } catch {
                // A newer lock already exists; its holder's token still guards its release.
            }

            return null;
        }
    } finally {
        try {
            unlinkSync(claimed);
        } catch {
            // Already gone; nothing is left to clean.
        }
    }

    return createLock(lock);
}

/**
 * Releases the lock only while it still holds this token: a lock another process took over is
 * theirs to release.
 *
 * @internal exported for the lock tests
 */
export function releaseRotationLock(lock: string, token: string): void {
    try {
        if (readFileSync(lock, "utf8") === token) {
            unlinkSync(lock);
        }
    } catch {
        // Already gone: taken over as stale, or released. Nothing is ours to remove.
    }
}

/**
 * Renames the log to `<path>.1`, replacing any previous generation, if it is STILL over the cap.
 *
 * Every hook is its own process with its own cached size, so two can cross the cap together.
 * Without one rotator, the second renamed the FIRST one's fresh log over `.1`: the previous
 * generation was lost and a new record was stranded in `.1`. The `wx` lock lets exactly one
 * process rotate while the rest just append, and the real size is re-read under it because
 * another process may have rotated since this one counted. It costs a lock only on the record
 * that crosses the cap, never on the hot path.
 */
function rotate(path: string, incoming: number): void {
    const lock = `${path}.rotating`;
    const token = takeRotationLock(lock);

    if (token === null) {
        sizes.set(path, sizeOnDisk(path));
        return;
    }

    try {
        if (sizeOnDisk(path) + incoming > maxBytes) {
            renameSync(path, `${path}.1`);
        }
    } catch {
        // A log that cannot be rotated keeps growing, which is better than losing the write.
    } finally {
        sizes.set(path, sizeOnDisk(path));
        releaseRotationLock(lock, token);
    }
}

/** Current size, from the in-memory count, seeded from disk the first time. */
function sizeOf(path: string): number {
    const known = sizes.get(path);

    if (known !== undefined) {
        return known;
    }

    let seeded = 0;

    try {
        seeded = statSync(path).size;
    } catch {
        // No log yet; `appendFileSync` creates it with the right mode.
    }

    sizes.set(path, seeded);

    return seeded;
}

function append(path: string, record: Record<string, unknown>): void {
    try {
        const dir = dirname(path);

        if (!existsSync(dir)) {
            mkdirSync(dir, { recursive: true, mode: DIR_MODE });
            chmodSync(dir, DIR_MODE);
        }

        if (!tightened.has(path)) {
            // A log that pre-dates this code keeps whatever mode it was created with, so the
            // fix would never reach a machine that already had one. Checked ONCE per process,
            // not per record: a hook writes one or two records and then exits.
            tightened.add(path);

            try {
                const stat = statSync(path);

                if ((stat.mode & 0o077) !== 0) {
                    chmodSync(path, FILE_MODE);
                }

                sizes.set(path, stat.size);
            } catch {
                // The log does not exist yet. `appendFileSync`'s mode creates it correctly.
            }
        }

        // `appendFileSync` with a mode, never `writeFileSync(path, "")` first: that
        // TRUNCATES, and two hook processes running for parallel Bash calls can both see the
        // file as absent, so the second erases the line the first just wrote. The mode
        // applies at creation only, which is exactly what is wanted.
        const line = `${SafeJSON.stringify(record)}\n`;

        // Rotate BEFORE the write that would cross the cap, so the ceiling holds for every
        // writer rather than only for a process that exits after one record.
        if (sizeOf(path) + line.length > maxBytes) {
            rotate(path, line.length);
        }

        appendFileSync(path, line, { mode: FILE_MODE });
        sizes.set(path, sizeOf(path) + line.length);
    } catch {
        // Losing a log line is strictly better than failing the user's command, and there is
        // no second channel to report the failure on: pino is exactly what this avoids.
    }
}

/** The log of fired guard decisions beside the decision log: `agents-hooks.jsonl` → `agents-hooks-fired.jsonl`. */
export function firedLogPath(logPath: string): string {
    return logPath.replace(/(\.jsonl)?$/, "-fired.jsonl");
}

export interface DecisionLogRead {
    records: Record<string, unknown>[];
    /** Torn or partial lines: concurrent hook processes append to the file, so one is a realistic state. */
    skipped: number;
}

/** How many times {@link readDecisionLog} reads both generations again when a rotation moved them mid-read. */
const SNAPSHOT_TRIES = 3;

/** The inode of `<path>.1`, or null when there is none: a rotation renames the current log over it. */
function rotatedInode(path: string): bigint | null {
    return statSync(`${path}.1`, { bigint: true, throwIfNoEntry: false })?.ino ?? null;
}

/**
 * Every record of a hooks log, oldest first: the generation a rotation moved to `<path>.1`, then `<path>`, so the
 * newest records a reader asks for are still there right after a rotation. A generation that does not exist (ENOENT)
 * is empty; with `missingOk: false` the read still throws when neither exists. Any other error throws, so a folder or
 * file that refuses the read is never reported as an empty log.
 *
 * A writer can rotate between the two reads: `<path>` then becomes `<path>.1`, and the records it held are in neither
 * text read. So the inode of `<path>.1` is taken before and after, and a change reads both again, up to
 * {@link SNAPSHOT_TRIES} times. `read` is the file reader (a test passes one that rotates between the reads).
 */
export function readDecisionLog(
    path: string,
    { missingOk }: { missingOk: boolean },
    read: (file: string) => string = (file) => readFileSync(file, "utf8")
): DecisionLogRead {
    for (let attempt = 1; ; attempt++) {
        const before = rotatedInode(path);
        const snapshot = readGenerations(path, missingOk, read);

        if (attempt === SNAPSHOT_TRIES || rotatedInode(path) === before) {
            if (snapshot.missing !== null) {
                throw snapshot.missing;
            }

            return snapshot.log;
        }
    }
}

/** One read of `<path>.1` then `<path>`; `missing` is the ENOENT to throw when neither exists and it is not ok. */
function readGenerations(
    path: string,
    missingOk: boolean,
    read: (file: string) => string
): { log: DecisionLogRead; missing: unknown } {
    const records: Record<string, unknown>[] = [];
    let skipped = 0;
    let missing: unknown = null;
    let found = 0;

    for (const file of [`${path}.1`, path]) {
        let text: string;

        try {
            text = read(file);
        } catch (err) {
            if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
                throw err;
            }

            missing = err;
            continue;
        }

        found += 1;

        for (const line of text.split("\n")) {
            if (line.length === 0) {
                continue;
            }

            try {
                records.push(SafeJSON.parse(line, { strict: true }) as Record<string, unknown>);
            } catch {
                skipped += 1;
            }
        }
    }

    return { log: { records, skipped }, missing: found === 0 && !missingOk ? missing : null };
}

/** One line per hook run. A log failure must never break the tool call. */
export function logDecision(record: DecisionRecord, logPath: string): void {
    append(logPath, record);

    // Allowed calls fill the decision log to its cap in about a day, so an audit of what the guard
    // blocked lost everything older. The few firings also go to a log of their own, under the same cap.
    if (record.phase === "guard" && record.decision !== "allow") {
        append(firedLogPath(logPath), record);
    }
}

/** One record into a hook's own JSONL log, with the same modes and rotation as the hooks log; never throws. */
export function appendHookRecord(path: string, record: Record<string, unknown>): void {
    append(path, record);
}

/** A caught error on the hot path. Never thrown, never swallowed: it lands in the log. */
export function hookDiag(reason: string, fields: Record<string, unknown> = {}): void {
    append(diagPath, {
        at: new Date().toISOString(),
        phase: "diag",
        decision: "caught",
        reason,
        ...fields,
        ...(fields.err instanceof Error ? { err: `${fields.err.name}: ${fields.err.message}` } : {}),
    });
}
