import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { classifyPidRecord, parsePidRecord } from "@genesiscz/utils/process/pidfile";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";
import { toolDataDir } from "@genesiscz/utils/storage/root";

const heavyLock = () => toolDataDir("locks", "heavy.lock");
const heavyNote = () => toolDataDir("locks", "heavy.json");

/** Set inside a turn, so that heavy work which calls heavy work does not wait for itself. */
const inside = new AsyncLocalStorage<true>();

export interface HeavyHolder {
    what: string;
    pid: number;
}

/** What has the turn now, or had it last; a sentence for a person who waits. */
export function heavyHolder(): HeavyHolder | null {
    try {
        const note: unknown = SafeJSON.parse(readFileSync(heavyNote(), "utf8"), { strict: true });

        if (typeof note === "object" && note !== null && "what" in note && "pid" in note) {
            return { what: String(note.what), pid: Number(note.pid) };
        }
    } catch (error) {
        logger.debug({ error }, "heavy turn: no note of a holder");
    }

    return null;
}

/** The holder that the lock names. It can be released at any moment, so the file is read without a look before. */
function lockOwner(): ReturnType<typeof parsePidRecord> {
    try {
        return parsePidRecord(readFileSync(heavyLock(), "utf8"));
    } catch (error) {
        logger.debug({ error }, "heavy turn: no lock to read");
        return null;
    }
}

/** What another program does with the whole Mac now: the lock is held by a living process that is not this one. */
export function heavyElsewhere(): HeavyHolder | null {
    const owner = lockOwner();

    if (!owner || owner.pid === process.pid || !["live", "unverified"].includes(classifyPidRecord(owner).status)) {
        return null;
    }

    const note = heavyHolder();
    return note?.pid === owner.pid ? note : { what: "Another program works with the whole Mac", pid: owner.pid };
}

export interface HeavyTurnOptions {
    signal?: AbortSignal;
    /** Called once when the turn is taken by other work, before the wait. */
    onWait?: (holder: HeavyHolder | null) => void;
}

/** One heavy piece of work on this Mac, whichever tool or terminal started it. A dead holder is taken over. */
export async function heavyTurn<T>(what: string, work: () => Promise<T>, options: HeavyTurnOptions = {}): Promise<T> {
    if (inside.getStore()) {
        return work();
    }

    const { signal, onWait } = options;
    let started = false;
    const turn = () => {
        started = true;
        atomicWriteFileSync(heavyNote(), SafeJSON.stringify({ what, pid: process.pid }));
        return inside.run(true, work);
    };

    try {
        return await withFileLock(heavyLock(), turn, { timeoutMs: 0, signal });
    } catch (error) {
        if (started || !(error instanceof LockTimeoutError)) {
            throw error;
        }
    }

    const holder = heavyHolder();
    logger.info({ what, holder }, "heavy work waits for its turn");
    onWait?.(holder);
    return withFileLock(heavyLock(), turn, { timeoutMs: 12 * 3_600_000, signal });
}
