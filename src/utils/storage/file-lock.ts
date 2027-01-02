import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import {
    type ArbitrationResult,
    arbitrationPath,
    isArbitrationBusy,
    tryWithPathArbitration,
    withPathArbitrationSync,
} from "@genesiscz/utils/process/path-arbitration";
import {
    buildPidRecord,
    classifyPidRecord,
    type PidRecord,
    parsePidRecord,
    readPidRecord,
    serializePidRecord,
    takeOverStaleClaim,
    takeOverStaleClaimAsync,
} from "@genesiscz/utils/process/pidfile";
import { isProcessAliveSince } from "@genesiscz/utils/process-identity";

const DEFAULT_TIMEOUT_MS = 5000;
const POLL_INTERVAL_MS = 50;
/** A wait shorter than this is not worth a line. */
const WAIT_NOTICE_MS = 1000;

/**
 * Wait budget for a lock whose HOLDER runs a network call inside it, rather than
 * a plain config edit.
 *
 * `DEFAULT_TIMEOUT_MS` was sized for the edit case, so a token refresh holding the
 * config lock across its HTTP round trip timed every other caller out (observed
 * 2026-09-06: nine accounts, one DNS outage, `LockTimeoutError` on every account
 * but the first). Every refresh path that takes the config lock passes this, and
 * bounds its own request with a deadline that fits inside it — an unbounded
 * request would make any wait budget meaningless.
 */
export const NETWORKED_LOCK_WAIT_MS = 60_000;

export class LockTimeoutError extends Error {
    constructor(lockPath: string, timeout: number) {
        super(`Failed to acquire file lock at ${lockPath} within ${timeout}ms. Another process may be holding it.`);
        this.name = "LockTimeoutError";
    }
}

function isEexist(err: unknown): boolean {
    return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EEXIST";
}

function isEnoent(err: unknown): boolean {
    return err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "ENOENT";
}

/** The `wx` create of this process's record; false when the lock file exists. */
async function createLock(lockPath: string): Promise<boolean> {
    const dir = dirname(lockPath);

    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
    }

    try {
        await writeFile(lockPath, serializePidRecord(buildPidRecord()), { flag: "wx" });
        return true;
    } catch (err) {
        if (!isEexist(err)) {
            // Real I/O error (EACCES, ENOSPC, etc.) — fail fast rather than timing out
            throw err;
        }

        return false;
    }
}

/**
 * Identity, not just liveness: a holder that died and had its number reissued would otherwise look alive forever,
 * and every acquirer would time out against a lock nobody holds. Same verdict as inspectPidFile (command + startedAt),
 * including when the recycled pid is ours.
 */
function holderIsGone(lockPath: string, holder: PidRecord): boolean {
    const identity = classifyPidRecord(holder);

    if (identity.status === "live" || identity.status === "unverified") {
        return false;
    }

    logger.debug({ lockPath, pid: holder.pid, status: identity.status }, "taking over a stale lock");
    return true;
}

export class PathLockBusyError extends Error {
    readonly code = "ELOCKED";

    constructor(readonly targetPath: string) {
        super(`Lock file is already being held: ${targetPath}`);
        this.name = "PathLockBusyError";
    }
}

/**
 * A synchronous writer shares the exact lock name with older proper-lockfile writers, but its
 * exclusive create records the process identity. The short takeover arbiter never spans fn.
 */
export function withRecoverablePathArbitrationSync<T>(targetPath: string, fn: () => T): T {
    const lockPath = `${arbitrationPath(targetPath)}.lock`;
    mkdirSync(dirname(lockPath), { recursive: true });
    const record = serializePidRecord(buildPidRecord());
    const create = () => {
        try {
            writeFileSync(lockPath, record, { flag: "wx", mode: 0o600 });
            return true;
        } catch (err) {
            if (!isEexist(err)) {
                throw err;
            }
            return false;
        }
    };

    if (!create()) {
        if (lstatSync(lockPath, { throwIfNoEntry: false })?.isDirectory()) {
            // A legacy directory has no PID. Only its heartbeat protocol may retire it.
            try {
                withPathArbitrationSync(targetPath, () => {});
            } catch (error) {
                if (!isArbitrationBusy(error)) {
                    throw error;
                }
                throw new PathLockBusyError(targetPath);
            }
        } else {
            const verdict = takeOverStaleClaim(lockPath, {
                arbiter: lockPath,
                holderIsStale: (holder) => holderIsGone(lockPath, holder),
            });
            if (verdict === "held") {
                throw new PathLockBusyError(targetPath);
            }
        }
        if (!create()) {
            throw new PathLockBusyError(targetPath);
        }
    }

    try {
        return fn();
    } finally {
        unlinkIfOwned(lockPath);
    }
}

/** Wait until the path can be taken or the caller's deadline signal fires. A dying process need not emit a file event. */
export async function waitForPathArbitration(targetPath: string, deadlineSignal: AbortSignal): Promise<boolean> {
    const { watchFileFeed } = await import("@genesiscz/utils/fs/file-feed-watcher");
    let available = false;
    let failure: unknown;
    await watchFileFeed({
        path: `${arbitrationPath(targetPath)}.lock`,
        signal: deadlineSignal,
        onChange: () => {
            try {
                withRecoverablePathArbitrationSync(targetPath, () => {});
                available = true;
            } catch (error) {
                if (error instanceof PathLockBusyError) {
                    return;
                }
                failure = error;
            }
            return { done: true };
        },
    });
    if (failure) {
        throw failure;
    }
    return available && !deadlineSignal.aborted;
}

/**
 * Try to acquire a lock file atomically: an O_CREAT|O_EXCL create (writeFile flag:'wx'), and when the file exists,
 * the shared fenced takeover (`takeOverStaleClaimAsync` in pidfile.ts, which also owns the rule for an empty lock)
 * followed by the create again, so exactly one racer wins.
 *
 * Exported for direct concurrency testing (see claim-takeover.test.ts).
 */
export async function tryAcquireLock(lockPath: string): Promise<boolean> {
    if (await createLock(lockPath)) {
        return true;
    }

    const outcome = await takeOverStaleClaimAsync(lockPath, {
        arbiter: lockPath,
        holderIsStale: (holder) => holderIsGone(lockPath, holder),
    });

    // After a lost race the holder may be gone (a sweeper reaped it), so the create is tried again; it stays atomic.
    return outcome === "held" ? false : await createLock(lockPath);
}

/**
 * Delete the lock when it still names this process. Best-effort: it runs in
 * `withFileLock`'s `finally`, so a throw here would replace fn's own outcome.
 */
function unlinkIfOwned(lockPath: string): void {
    try {
        if (!existsSync(lockPath)) {
            return;
        }

        if (parsePidRecord(readFileSync(lockPath, "utf-8"))?.pid === process.pid) {
            unlinkSync(lockPath);
        }
    } catch (error) {
        if (!isEnoent(error)) {
            logger.error({ err: error, lockPath }, "Failed to release lock");
        }
    }
}

/**
 * Release a lock file by deleting it.
 *
 * Arbitration keeps the unlink from racing a stale takeover. When the arbiter
 * stays busy past the deadline, the ownership-checked unlink still runs: no
 * stealer takes a lock whose holder is this live process, and leaving it would
 * block every other acquirer until this process exits.
 */
export async function releaseLock(lockPath: string): Promise<void> {
    const deadline = Date.now() + DEFAULT_TIMEOUT_MS;
    while (Date.now() <= deadline) {
        let arbitration: ArbitrationResult<void>;
        try {
            arbitration = await tryWithPathArbitration(lockPath, async () => unlinkIfOwned(lockPath));
        } catch (error) {
            logger.warn({ err: error, lockPath }, "Lock release arbitration failed; unlinking without it");
            break;
        }

        if (arbitration.acquired) {
            return;
        }

        await sleep(POLL_INTERVAL_MS);
    }

    logger.warn(`Lock release at ${lockPath}: claim arbitration unavailable, using the ownership-checked unlink`);
    unlinkIfOwned(lockPath);
}

/**
 * Sleep for a given number of milliseconds.
 */
function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Execute a function while holding a file lock.
 *
 * Uses atomic O_CREAT|O_EXCL to guarantee mutual exclusion between processes.
 * If another live process holds the lock, waits up to `timeout` ms.
 * If the lock is stale (owning process is dead), steals it.
 *
 * @param lockPath - Absolute path for the lock file
 * @param fn - Async function to execute while holding the lock
 * @param wait - Maximum time in ms to wait for lock acquisition (default: 5000), or `{ timeoutMs, signal }`: an
 *   aborted signal stops the wait with its reason, and a lock taken after the abort is released before `fn` runs
 * @returns The result of fn()
 */
export async function withFileLock<T>(
    lockPath: string,
    fn: () => Promise<T>,
    wait: number | FileLockWait = DEFAULT_TIMEOUT_MS
): Promise<T> {
    const {
        timeoutMs = DEFAULT_TIMEOUT_MS,
        signal,
        onWait,
    }: FileLockWait = typeof wait === "number" ? { timeoutMs: wait } : wait;
    const startTime = Date.now();
    let told = false;

    signal?.throwIfAborted();

    while (!(await tryAcquireLock(lockPath))) {
        const elapsed = Date.now() - startTime;

        if (elapsed >= timeoutMs) {
            throw new LockTimeoutError(lockPath, timeoutMs);
        }

        if (onWait && !told && elapsed >= WAIT_NOTICE_MS) {
            told = true;
            onWait(readPidRecord(lockPath));
        }

        await sleep(POLL_INTERVAL_MS);
        signal?.throwIfAborted();
    }

    try {
        // A caller that gave up while the lock was being taken never starts its locked work.
        signal?.throwIfAborted();
        return await fn();
    } finally {
        await releaseLock(lockPath);
    }
}

/** How `withFileLock` waits: its deadline, a signal that cancels the wait, and a line for the person who waits. */
export interface FileLockWait {
    timeoutMs?: number;
    signal?: AbortSignal;
    /**
     * Called once when the wait passes `WAIT_NOTICE_MS`, with the holder's record (null when it does not read), and for a
     * queued lock with the number of callers that come between the holder and this one.
     */
    onWait?: (holder: PidRecord | null, between?: number) => void;
}

/** How often a queued caller looks whether its turn came; the work it waits behind takes far longer. */
const QUEUE_POLL_MS = 100;
/** A ticket this long past its own deadline belongs to a caller that gave up without removing it. */
const QUEUE_TICKET_GRACE_MS = 60_000;
let queueTickets = 0;

/** A caller in the line of a queued lock. The one that holds the lock keeps its ticket until it is done. */
export interface QueuedCaller {
    pid: number;
    /** When it came, and when it stops waiting (epoch ms). */
    at: number;
    until: number;
    /** It has the lock now: its ticket stays past the deadline of its wait. Absent in a ticket of older code. */
    holds?: boolean;
    /** Somebody put it in front of the others (`putNext`). */
    isNext: boolean;
    /** For a list: where it runs and what. Absent in a ticket of older code. */
    cwd?: string;
    command?: string;
}

const queueOf = (lockPath: string): string => `${lockPath}.queue`;
/** A hidden file, so older code that reads the line passes over it. */
const NEXT_MARK = ".next-";
/** `<time>-<count>-<pid>`, and the mark `.next-<pid>`. */
const pidOfName = (name: string): number => Number(name.slice(name.lastIndexOf("-") + 1));

/** A queue ticket: the waiting process, when it wrote the ticket, and the moment it stops waiting (its timeout). */
function parseTicket(raw: string): Omit<QueuedCaller, "isNext"> | null {
    try {
        const parsed: unknown = SafeJSON.parse(raw, { strict: true });

        if (
            typeof parsed === "object" &&
            parsed !== null &&
            "pid" in parsed &&
            "at" in parsed &&
            "until" in parsed &&
            typeof parsed.pid === "number" &&
            typeof parsed.at === "number" &&
            typeof parsed.until === "number"
        ) {
            const { pid, at, until } = parsed;
            return {
                pid,
                at,
                until,
                ...("cwd" in parsed && typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
                ...("command" in parsed && typeof parsed.command === "string" ? { command: parsed.command } : {}),
                ...("holds" in parsed && parsed.holds === true ? { holds: true } : {}),
            };
        }
    } catch (error) {
        logger.debug({ error }, "file-lock queue: a ticket does not parse");
    }

    return null;
}

function removeQuietly(path: string): void {
    try {
        unlinkSync(path);
    } catch (error) {
        if (!isEnoent(error)) {
            throw error;
        }
    }
}

/** The tickets in the order in which they are served: those that somebody put in front, then by arrival. */
function servingOrder(queue: string): string[] {
    const names = readdirSync(queue);
    const marked = new Set(names.filter((name) => name.startsWith(NEXT_MARK)).map(pidOfName));
    const tickets = names.filter((name) => !name.startsWith(".")).sort();
    const isMarked = (name: string): boolean => marked.has(pidOfName(name));

    return [...tickets.filter(isMarked), ...tickets.filter((name) => !isMarked(name))];
}

/** The caller of a ticket that still waits; null for one that is gone or abandoned. */
function waitingCaller(queue: string, name: string): QueuedCaller | null {
    let raw: string;

    try {
        raw = readFileSync(join(queue, name), "utf-8");
    } catch (error) {
        // Gone meanwhile: its owner finished.
        if (isEnoent(error)) {
            return null;
        }

        throw error;
    }

    const ticket = parseTicket(raw);

    // A process that started after its ticket was written is another program on a recycled pid.
    if (!ticket || !isProcessAliveSince(ticket.pid, ticket.at)) {
        return null;
    }

    // The deadline is that of a wait. Who has the lock keeps its ticket for as long as the lock names it.
    const hasLock = (): boolean =>
        ticket.holds === true && readPidRecord(queue.slice(0, -".queue".length))?.pid === ticket.pid;

    if (Date.now() > ticket.until + QUEUE_TICKET_GRACE_MS && !hasLock()) {
        return null;
    }

    return { ...ticket, isNext: existsSync(join(queue, `${NEXT_MARK}${ticket.pid}`)) };
}

/** The tickets in front of `own`. One that somebody removed by mistake keeps its place by arrival. */
function ticketsBefore(queue: string, own: string): string[] {
    const order = servingOrder(queue);
    const at = order.indexOf(own);

    return at === -1 ? order.filter((name) => name < own) : order.slice(0, at);
}

/**
 * Whether nobody in front of `own` still waits. It stops at the first one that does, because a line of hundreds of
 * frames looks here all the time. A ticket of a dead process, one past its own deadline and one that does not parse
 * are removed on sight, so an abandoned waiter never holds up the queue.
 */
function firstInQueue(queue: string, own: string): boolean {
    for (const name of ticketsBefore(queue, own)) {
        if (waitingCaller(queue, name)) {
            return false;
        }

        logger.debug({ queue, ticket: name }, "file-lock queue: an abandoned ticket is removed");
        removeQuietly(join(queue, name));
        removeQuietly(join(queue, `${NEXT_MARK}${pidOfName(name)}`));
    }

    return true;
}

/** Who stands in the line of a queued lock, in the order of service. The holder is in it too. It changes nothing. */
export function queuedCallers(lockPath: string): QueuedCaller[] {
    const queue = queueOf(lockPath);

    return existsSync(queue) ? servingOrder(queue).flatMap((name) => waitingCaller(queue, name) ?? []) : [];
}

/** Puts a waiting process in front of the line. False when it does not wait there. Who holds the lock keeps it. */
export function putNext(lockPath: string, pid: number): boolean {
    const isWaiting = (): boolean => queuedCallers(lockPath).some((caller) => caller.pid === pid);

    if (!isWaiting()) {
        return false;
    }

    const mark = join(queueOf(lockPath), `${NEXT_MARK}${pid}`);
    writeFileSync(mark, "");

    // It may have finished in between; a mark that stays would count for the next program with this pid.
    if (!isWaiting()) {
        removeQuietly(mark);
        return false;
    }

    return true;
}

/**
 * {@link withFileLock}, served in arrival order across processes. Each caller puts a ticket into `<lockPath>.queue/`
 * (named by its arrival time) and takes the lock only when no older ticket still waits, so a process that releases
 * the lock and takes it again in a loop (a scan of hundreds of frames) cannot keep a waiting caller from its turn.
 * The timeout covers the queue and the lock together; on expiry it throws {@link LockTimeoutError}.
 */
export async function withQueuedFileLock<T>(
    lockPath: string,
    fn: () => Promise<T>,
    wait: number | FileLockWait = DEFAULT_TIMEOUT_MS
): Promise<T> {
    const {
        timeoutMs = DEFAULT_TIMEOUT_MS,
        signal,
        onWait,
    }: FileLockWait = typeof wait === "number" ? { timeoutMs: wait } : wait;
    signal?.throwIfAborted();
    const started = Date.now();
    const deadline = started + timeoutMs;
    const queue = queueOf(lockPath);
    mkdirSync(queue, { recursive: true });
    queueTickets += 1;
    const name = `${String(started).padStart(15, "0")}-${String(queueTickets).padStart(9, "0")}-${process.pid}`;
    const ticket = join(queue, name);
    // Written whole under a hidden name first, so a reader never meets half a ticket.
    const draft = join(queue, `.${name}`);
    const command = process.argv.slice(1).join(" ").slice(0, 300);
    const writeOwnTicket = (holds: boolean): void => {
        const content = { pid: process.pid, at: started, until: deadline, cwd: process.cwd(), command };
        writeFileSync(draft, SafeJSON.stringify(holds ? { ...content, holds } : content));
        renameSync(draft, ticket);
    };
    writeOwnTicket(false);
    let told = false;

    try {
        for (;;) {
            // Asked at every look and not once: a caller that is put in front later goes before this one.
            if (firstInQueue(queue, name) && (await tryAcquireLock(lockPath))) {
                break;
            }

            const left = deadline - Date.now();

            if (left <= 0) {
                throw new LockTimeoutError(lockPath, timeoutMs);
            }

            if (onWait && !told && Date.now() - started >= WAIT_NOTICE_MS) {
                told = true;
                const holder = readPidRecord(lockPath);
                const before = ticketsBefore(queue, name).flatMap((one) => waitingCaller(queue, one) ?? []);
                // By the ticket and not by the pid: one process can hold the lock and wait for it a second time.
                onWait(holder, before.filter((caller) => !caller.holds).length);
            }

            await sleep(Math.min(QUEUE_POLL_MS, left));
            signal?.throwIfAborted();
        }

        try {
            // A caller that gave up while the lock was being taken never starts its locked work.
            signal?.throwIfAborted();

            try {
                writeOwnTicket(true);
            } catch (error) {
                logger.debug({ err: error, ticket }, "file-lock queue: the ticket does not say that it holds");
            }

            return await fn();
        } finally {
            await releaseLock(lockPath);
        }
    } finally {
        try {
            removeQuietly(ticket);
            removeQuietly(join(queue, `${NEXT_MARK}${process.pid}`));
        } catch (error) {
            logger.warn({ err: error, ticket }, "file-lock queue: the ticket could not be removed");
        }
    }
}
