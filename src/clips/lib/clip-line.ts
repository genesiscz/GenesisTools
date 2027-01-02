import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "@genesiscz/utils/logger";
import { LockTimeoutError, withFileLock } from "@genesiscz/utils/storage/file-lock";

/**
 * The one line of a clip. Its edit, the list of its proposals and its steps are three files that belong together, and a
 * change reads all of them, works for a while and writes them. Two changes at once lost one of the two answers, and its cut
 * stayed in the movie. So every change of a clip waits here for the one before it, in this process and between the
 * service, a command and an agent.
 */

/** A change takes a second or two. What loads or asks a model does that before it takes the line. */
const LONGEST_WAIT_MS = 30_000;
const BUSY = "Somebody else changes this clip at the moment. Try it again.";

/** The clips whose line this piece of work has. A turn that is over does not count for work that it left behind. */
const held = new AsyncLocalStorage<ReadonlyMap<string, { isOpen: boolean }>>();
/** The newest change of each clip in this process, so that two clicks go in as they came. */
const newest = new Map<string, Promise<void>>();

const holds = (movie: string): boolean => held.getStore()?.get(movie)?.isOpen === true;

/** Runs a change of a clip when it is its turn. A change that calls another one of the same clip does not wait for itself. */
export function onClip<T>(
    movie: string,
    work: () => Promise<T>,
    { waitMs = LONGEST_WAIT_MS }: { waitMs?: number } = {}
): Promise<T> {
    if (holds(movie)) {
        return work();
    }

    const before = newest.get(movie) ?? Promise.resolve();
    const mine = turnAfter(before, { movie, waitMs }).then(() => locked(movie, work));
    // Also a change that gave up: the next one still waits for what it waited for.
    const over = Promise.allSettled([before, mine]).then(() => undefined);
    newest.set(movie, over);
    void over.then(() => {
        if (newest.get(movie) === over) {
            newest.delete(movie);
        }
    });
    return mine;
}

/** Waits for the changes before this one. One that waited too long gives up, and then it never runs. */
function turnAfter(before: Promise<void>, { movie, waitMs }: { movie: string; waitMs: number }): Promise<void> {
    return new Promise((resolve, reject) => {
        const deadline = setTimeout(() => {
            logger.warn({ movie, waitMs }, "[clips] the line of a clip did not get free");
            reject(new Error(BUSY));
        }, waitMs);
        void before.then(() => {
            clearTimeout(deadline);
            resolve();
        });
    });
}

async function locked<T>(movie: string, work: () => Promise<T>): Promise<T> {
    const turn = { isOpen: false };

    try {
        return await withFileLock(
            `${movie}.line`,
            async () => {
                turn.isOpen = true;

                try {
                    return await held.run(new Map([...(held.getStore() ?? []), [movie, turn]]), work);
                } finally {
                    turn.isOpen = false;
                }
            },
            { timeoutMs: LONGEST_WAIT_MS }
        );
    } catch (error) {
        if (!(error instanceof LockTimeoutError) || error.message.includes(`${movie}.line`) === false) {
            throw error;
        }

        logger.warn({ error, movie }, "[clips] the line of a clip did not get free");
        throw new Error(BUSY, { cause: error });
    }
}

/** Every function that writes a part of a clip says so. Without the line it would write over the change of somebody else. */
export function mustHoldClip(movie: string): void {
    if (!holds(movie)) {
        throw new Error(`${movie} is changed outside of its line: wrap the whole change in onClip`);
    }
}
