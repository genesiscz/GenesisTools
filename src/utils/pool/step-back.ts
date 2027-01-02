import { existsSync, readFileSync } from "node:fs";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { claimPidFile, clearPidFile, type PidRecord } from "@genesiscz/utils/process/pidfile";
import { setBackground } from "@genesiscz/utils/process/priority";
import { descendantPids } from "@genesiscz/utils/process/processes";
import { atomicWriteFileSync, isMissingFileError } from "@genesiscz/utils/storage/atomic-file";
import type { RoomNow } from "./room";
import { isSwitchedOff, poolDir, readRoom, ticketsDir } from "./state";
import { hasEnded, ownerRecord, readLine, type Ticket } from "./tickets";
import { classIn, roomBeside } from "./turns";

/**
 * A build that started while nobody was at the Mac runs in the normal class. Its class cannot change any more, but
 * macOS can hold a running process in its background class from outside and let it go again, without root. So one
 * small process looks every few seconds while such builds run: somebody is back, they step back; nobody is there, or
 * the pool is off, they run as before.
 *
 * Only jobs of a kind that runs at `utility` anyway. Tests never: on a full Mac a process of the background class got
 * 8% of the time of a normal one (2027-01-02), and their time limits would run out. A nice value is no way: only root
 * can take it back.
 */
const LOOK_MS = 4_000;
/** The `off` file is asked for more often: the switch must work at once. */
const OFF_MS = 1_000;

export const STEP_BACK_FLAG = "--step-back";
const heldFile = (): string => poolDir("stepped-back.json");
const claimFile = (): string => poolDir("step-back.pid");

export interface StepBackDeps {
    dir: string;
    readRoom(): Promise<RoomNow>;
    isOff(session: string): boolean;
    /** The process and all below it. */
    treeOf(pid: number): number[];
    setBackground(pid: number, on: boolean): boolean;
}

const realDeps = (): StepBackDeps => ({
    dir: ticketsDir(),
    readRoom: () => readRoom(),
    isOff: isSwitchedOff,
    treeOf: (pid) => [pid, ...descendantPids(pid)],
    setBackground,
});

/** The jobs that one could step back: they run in the normal class, and their kind does not need it. */
const watched = (running: readonly Ticket[], deps: Pick<StepBackDeps, "isOff">): Ticket[] =>
    running.filter((job) => job.stepsBack === true && job.class === "normal" && !deps.isOff(job.session));

/** The processes that are held in the background class now, by pid, with the record that says it is still the same one. */
export type Held = Map<number, PidRecord>;

function letGo(held: Held, pids: readonly number[], deps: Pick<StepBackDeps, "setBackground">): void {
    for (const pid of pids) {
        const record = held.get(pid);

        // Another process can have this pid now, and its class is its own.
        if (record && !hasEnded(record)) {
            deps.setBackground(pid, false);
        }

        held.delete(pid);
    }
}

/** One look: holds what should be held, lets go of the rest, and answers whether there is still a job to watch. */
export async function stepBackOnce(held: Held, deps: StepBackDeps): Promise<boolean> {
    const { running } = readLine(Date.now(), deps.dir);
    const jobs = watched(running, deps);
    const isBack =
        jobs.length > 0 && classIn("utility", roomBeside((await deps.readRoom()).room, running)) === "utility";
    const wanted = new Set(isBack ? jobs.flatMap((job) => deps.treeOf(job.owner.pid)) : []);

    letGo(
        held,
        [...held.keys()].filter((pid) => !wanted.has(pid)),
        deps
    );

    for (const pid of wanted) {
        if (!held.has(pid) && deps.setBackground(pid, true)) {
            held.set(pid, ownerRecord(pid));
        }
    }

    return jobs.length > 0;
}

function writeHeld(held: Held): void {
    atomicWriteFileSync(heldFile(), SafeJSON.stringify([...held.values()]));
}

function readHeld(): Held {
    try {
        const value: unknown = SafeJSON.parse(readFileSync(heldFile(), "utf8"), { strict: true });
        const records = Array.isArray(value) ? value.filter(isRecord) : [];
        return new Map(records.map((record) => [record.pid, record]));
    } catch (error) {
        if (!isMissingFileError(error)) {
            logger.debug({ error }, "pool: the list of the processes that stepped back could not be read");
        }

        return new Map();
    }
}

const isRecord = (value: unknown): value is PidRecord =>
    typeof value === "object" && value !== null && "pid" in value && typeof value.pid === "number";

/** Lets every process go that a step back still holds, also one whose watcher was killed. */
export function endStepBack(deps: Pick<StepBackDeps, "setBackground"> = { setBackground }): number {
    const held = readHeld();
    const count = held.size;

    if (count > 0) {
        letGo(held, [...held.keys()], deps);
        writeHeld(held);
    }

    return count;
}

/** Runs while there is a job to watch. One for the Mac: a second one ends at once. */
export async function runStepBack(deps: StepBackDeps = realDeps()): Promise<void> {
    // A job can start while the last look of another watcher ends, and its own watcher found that one still there.
    while (watched(readLine(Date.now(), deps.dir).running, deps).length > 0) {
        if ((await claimPidFile(claimFile())).status !== "claimed") {
            return;
        }

        // A watcher that was killed left its list behind.
        endStepBack(deps);
        const held: Held = new Map();
        const end = (): void => {
            letGo(held, [...held.keys()], deps);
            writeHeld(held);
            clearPidFile(claimFile());
        };
        const onSignal = (): void => {
            end();
            process.exit(0);
        };
        process.on("SIGTERM", onSignal).on("SIGINT", onSignal);

        try {
            while (await stepBackOnce(held, deps)) {
                writeHeld(held);

                for (let slept = 0; slept < LOOK_MS && !(held.size > 0 && deps.isOff("")); slept += OFF_MS) {
                    await Bun.sleep(OFF_MS);
                }
            }
        } finally {
            end();
            process.off("SIGTERM", onSignal).off("SIGINT", onSignal);
        }
    }
}

/** Starts the watcher in a session of its own, from the one built file of the pool. */
export function startStepBack(): void {
    const front = poolDir("front.js");

    if (!existsSync(front)) {
        return;
    }

    try {
        const watcher = Bun.spawn([process.execPath, "--no-install", front, STEP_BACK_FLAG], {
            cwd: poolDir(),
            env: {
                HOME: env.paths.getHome(),
                PATH: "/usr/bin:/bin",
                ...(env.tools.hasExplicitHome() ? { GENESIS_TOOLS_HOME: env.tools.getHome() } : {}),
            },
            stdio: ["ignore", "ignore", "ignore"],
            detached: true,
        });
        watcher.unref();
    } catch (error) {
        logger.warn({ error }, "pool: nobody steps this build back when the person returns");
    }
}
