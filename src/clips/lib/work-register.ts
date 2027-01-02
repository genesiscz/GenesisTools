import { AsyncLocalStorage } from "node:async_hooks";
import { endPrograms, isStillThere, type WorkScope, withScope } from "@genesiscz/utils/process/child-scope";
import { buildPidRecord, type PidRecord } from "@genesiscz/utils/process/pidfile";
import { readPaused } from "./auto";

/** So long a program has to end by itself: "Stop all" promises that everything has ended after two seconds. */
const BY_ITSELF_MS = 1_000;

export class StoppedError extends Error {
    constructor(say = "You stopped all work. Press Go on, and this works again.") {
        super(say);
        this.name = "StoppedError";
    }
}

export interface WorkAsk {
    /** What it does, for the line at the foot of the window: "Loads more of a clip". Null: nobody has to read of it. */
    what: string | null;
    /** The caller's own signal. It ends this work and nothing else. */
    signal?: AbortSignal;
    /** Hears of each program, to write its number down. */
    onProgram?: (pid: number) => void;
    /** Asked at "Stop all": true for a post that the site may have already, and for the chat of a stream that runs. */
    goesOn?: () => boolean;
    /** Throws when no program and no load may start here. */
    mayStart?: () => void;
}

interface Entry extends WorkAsk {
    since: number;
    /** It started a program or a load. */
    works?: boolean;
    abort: AbortController;
    programs: PidRecord[];
}

const inside = new AsyncLocalStorage<Entry>();

/** The work around this call loads what comes only once, so "Stop all" leaves it alone. */
export function goesOnAlways(): void {
    const entry = inside.getStore();

    if (entry) {
        entry.goesOn = () => true;
    }
}

/**
 * Everything that works or loads for the clips stands here while it does: a job of the queue, what a page asks for, small
 * work beside the queue, a command, a call of an agent. Its programs and its loads belong to it (child-scope.ts), so
 * "Stop all" reaches them also where nobody handed a signal on.
 */
export class WorkRegister {
    private readonly open = new Set<Entry>();
    /** Programs whose work is over: the app that waits for the next picture. */
    private left: PidRecord[] = [];
    private outside = new AbortController();
    private stoppedAt = 0;

    async run<T>(ask: WorkAsk, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const { inside: here, signal, over, asStopped } = this.enter(ask);

        try {
            return await here(() => work(signal));
        } catch (error) {
            throw asStopped(error);
        } finally {
            over();
        }
    }

    /** A call that may answer at once: then its answer is no promise either. */
    call(ask: WorkAsk, work: () => unknown): unknown {
        const { inside: here, over, asStopped } = this.enter(ask);
        const failed = (error: unknown) => {
            over();
            throw asStopped(error);
        };

        try {
            const answer = here(work);

            if (answer instanceof Promise) {
                return answer.then((value: unknown) => {
                    over();
                    return value;
                }, failed);
            }

            over();
            return answer;
        } catch (error) {
            return failed(error);
        }
    }

    private enter(ask: WorkAsk) {
        const entry: Entry = { ...ask, since: Date.now(), abort: new AbortController(), programs: [] };
        const signal = ask.signal ? AbortSignal.any([ask.signal, entry.abort.signal]) : entry.abort.signal;
        const endHard = () => setTimeout(() => endPrograms(entry.programs.splice(0)), BY_ITSELF_MS);
        const scope: WorkScope = {
            signal,
            mayStart: () => {
                ask.mayStart?.();
                entry.works = true;
            },
            onStart: (pid) => {
                ask.onProgram?.(pid);

                if (signal.aborted) {
                    endPrograms([buildPidRecord(pid)]);
                } else {
                    (this.open.has(entry) ? entry.programs : this.left).push(buildPidRecord(pid));
                }
            },
        };
        signal.addEventListener("abort", endHard, { once: true });
        this.open.add(entry);
        return {
            signal,
            inside: <T>(work: () => T): T => inside.run(entry, () => withScope(scope, work)),
            asStopped: (error: unknown) => (entry.abort.signal.aborted ? entry.abort.signal.reason : error),
            over: () => {
                this.open.delete(entry);

                if (!signal.aborted) {
                    signal.removeEventListener("abort", endHard);
                    this.left = [...this.left, ...entry.programs].filter(isStillThere);
                }
            },
        };
    }

    /** Small work that nobody waits for, such as the hill of an old clip. Nothing of it starts while all work is stopped. */
    async beside<T>(ask: WorkAsk, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (await readPaused()) {
            throw new StoppedError();
        }

        return this.run(ask, work);
    }

    /** For what a process starts outside of all this (`setProcessScope`), so that nothing is forgotten. */
    readonly strays: WorkScope = Object.defineProperty(
        { onStart: (pid: number) => void this.left.push(buildPidRecord(pid)) },
        "signal",
        { get: () => this.outside.signal }
    );

    /** Ends everything but what goes on, and the call that asks for it. Nothing of this needs room on the disk. */
    stopAll(): void {
        const me = inside.getStore();
        this.stoppedAt = Date.now();

        for (const entry of this.open) {
            if (entry !== me && !entry.goesOn?.()) {
                entry.abort.abort(new StoppedError());
            }
        }

        const left = this.left;
        this.left = [];
        this.outside.abort(new StoppedError());
        this.outside = new AbortController();
        setTimeout(() => endPrograms(left), BY_ITSELF_MS);
    }

    /** What runs a program or loads although he stopped all work, because he asked for it after that. In words. */
    startedSinceStop(): string[] {
        return [...this.open].flatMap(({ what, works, since, abort }) =>
            works && what !== null && !abort.signal.aborted && since >= this.stoppedAt ? [what] : []
        );
    }

    /** Something that was stopped has not ended yet. */
    isStopping(): boolean {
        return [...this.open].some(({ abort }) => abort.signal.aborted);
    }

    /** What works beside the jobs for longer than a moment, in words. */
    working(at = Date.now()): string[] {
        return [...this.open].flatMap(({ what, since, abort }) =>
            what !== null && !abort.signal.aborted && at - since > 1_500 ? [what] : []
        );
    }
}
