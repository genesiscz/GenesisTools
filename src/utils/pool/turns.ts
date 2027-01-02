import type { JobClass } from "./kinds";

/** One request for a turn, as its ticket says it. */
export interface Ask {
    id: string;
    /** The workers it can use, from the row of its kind or from its caller. Once it runs: the cores it counts with. */
    cores: number;
    /** The pool hands it a number of workers. The others run as they are and are only counted. */
    sized: boolean;
    /** It runs in the normal class, so the person can feel it. Work at `utility` nobody feels. */
    felt: boolean;
    /** Two jobs with one key never run side by side: the tool would stop the second one in a lock of its own. */
    key: string | null;
    askedAt: number;
    /** Its kind runs at `utility` beside a person. One that started in the normal class is stepped back (`step-back.ts`). */
    stepsBack?: boolean;
    /** The user wants exact numbers from this run (`tools pool skip`): all others make room for it. */
    exact?: boolean;
}

/** What the mode gives away now. */
export interface Room {
    /** For all jobs together. */
    cores: number;
    /** Of these, for jobs that the person can feel. The one number that protects them. */
    felt: number;
}

/**
 * The class in this room. Stepping back is for the person in front of the Mac. In a mode without a limit on what one can
 * feel nobody is there, and at `utility` a build would only lose against the tests of other agents: on a full Mac a
 * video job starved there until its caller gave up after 4 minutes.
 */
export const classIn = (wanted: JobClass, { cores, felt }: Room): JobClass => (felt >= cores ? "normal" : wanted);

/** The room for everybody else: beside an exact run, builds step back and a new suite gets two workers. */
export function roomBeside(room: Room, running: readonly Ask[]): Room {
    return running.some((job) => job.exact) ? { ...room, felt: Math.min(room.felt, room.cores - 1) } : room;
}

/** Whether the person can feel this running job in the room of now: not when it was stepped back. */
export const isFeltIn = (job: Ask, room: Room): boolean =>
    job.felt && !(job.stepsBack === true && classIn("utility", room) === "utility");

/** It starts now with so many cores, or it waits for the job that has its key. Nothing ever waits for cores. */
export type Turn = { cores: number } | { key: string; by: string };

/** A job never gets fewer workers than this, however full the Mac is. */
export const FEWEST = 2;

/**
 * As many workers as are free under the limit of its class and under the sum, up to its own number, and never fewer
 * than two. One key is given in the order of asking. Pure: the waiter, the list and the tests ask the same function.
 */
export function turnOf(me: Ask, waiting: readonly Ask[], running: readonly Ask[], room: Room): Turn {
    if (me.key !== null) {
        const isBefore = (job: Ask): boolean =>
            job.askedAt < me.askedAt || (job.askedAt === me.askedAt && job.id < me.id);
        const holder =
            running.find((job) => job.key === me.key) ?? waiting.find((job) => job.key === me.key && isBefore(job));

        if (holder) {
            return { key: me.key, by: holder.id };
        }
    }

    if (!me.sized) {
        return { cores: me.cores };
    }

    const free = Math.min(
        room.cores - given(running),
        me.felt ? room.felt - given(running.filter(isFelt)) : room.cores
    );
    return { cores: Math.max(Math.min(me.cores, FEWEST), Math.min(me.cores, free)) };
}

const isFelt = (job: Ask): boolean => job.felt;

/** The cores that these jobs count with together. */
export function given(jobs: readonly Ask[]): number {
    return jobs.reduce((sum, job) => sum + job.cores, 0);
}
