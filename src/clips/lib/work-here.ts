import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { pausedNow } from "./auto";
import { actorHere } from "./clip-decision";
import { StoppedError, WorkRegister } from "./work-register";

/**
 * The register of a program that is not the service: a command, a call of an agent. No service reaches it there, so it
 * looks itself whether somebody pressed "Stop all".
 */
const here = new WorkRegister();
const LOOK_MS = 500;

export const ONLY_HE = `The person stopped all work, so nothing loads and no program starts. Only he can press Go on: in the Clips window, or with ${toolCommand("clips go-on")} in a terminal of his own.`;

interface Watch {
    paused: boolean;
    users: number;
    timer: ReturnType<typeof setInterval>;
    onStop: Set<() => void>;
}
let watch: Watch | null = null;

function look(): void {
    const paused = pausedNow();

    if (watch && paused && !watch.paused) {
        here.stopAll();

        for (const told of watch.onStop) {
            told();
        }
    }

    if (watch) {
        watch.paused = paused;
    }
}

/** While somebody works here, one timer looks. Answers what ends it. */
function watching(onStop?: () => void): () => void {
    watch ??= { paused: pausedNow(), users: 0, timer: setInterval(look, LOOK_MS), onStop: new Set() };
    watch.timer.unref();
    watch.users += 1;

    if (onStop) {
        watch.onStop.add(onStop);
    }

    return () => {
        if (watch && --watch.users === 0) {
            clearInterval(watch.timer);
            watch = null;
        }
    };
}

/** An agent starts nothing against the word of the person. He himself may, because then he asked for it by hand. */
const mayStart = () => {
    if (watch?.paused && actorHere().kind === "agent") {
        throw new StoppedError(ONLY_HE);
    }
};

/** One command. `onStop` ends the program, because not every command listens to a signal. */
export async function workHere<T>(what: string, work: () => Promise<T>, onStop?: () => void): Promise<T> {
    const end = watching(onStop);

    try {
        return await here.run({ what, mayStart }, work);
    } finally {
        end();
    }
}

type Call = (...args: unknown[]) => unknown;
const isCall = (value: unknown): value is Call => typeof value === "function";

function oneCall(what: string, call: Call): Call {
    const inHere: Call = (...args) => {
        const end = watching();

        try {
            const answer = here.call({ what, mayStart }, () => call(...args));

            if (answer instanceof Promise) {
                return answer.finally(end);
            }

            end();
            return answer;
        } catch (error) {
            end();
            throw error;
        }
    };
    // "words.fix" is a function on the function "words".
    return Object.assign(inHere, callsHere(what, { ...call }));
}

/** The same functions, each of them in the register while it works. What is no function stays as it is. */
export function callsHere<T extends object>(name: string, calls: T): T {
    const entries = Reflect.ownKeys(calls).map((key) => {
        const value: unknown = Reflect.get(calls, key);
        return [key, isCall(value) && typeof key === "string" ? oneCall(`${name}.${key}`, value) : value] as const;
    });
    return Object.assign({ ...calls }, Object.fromEntries(entries));
}
