import type { Moment } from "./find-score";
import type { Reason, Why } from "./reasons";

/** Why a moment stands where it does in the list; a lower step comes first, and inside a step the score decides. */
const STEPS = ["told", "viewers", "chat", "seen", "heard"] as const;
export type Step = (typeof STEPS)[number];

/** Sound without anything beside it: the weakest sign that a moment is one. */
const ONLY_HEARD: ReadonlySet<string> = new Set([
    ...["loudness", "loud", "shout", "scream", "laugh", "sing"],
    ...["laugh-after-silence", "quiet-after-loud"],
]);

/** YouTube counts replays in parts of two minutes, so its curve says that something is there and not where. */
const COARSE = "replayed";

type Rated = Pick<Moment, "why" | "score"> & { told?: unknown };

/**
 * Words that somebody read come first, then what viewers cut out, then the chat: these three know that a moment is one.
 * Counted words, what a game writes and a voice together with his face say that something happened. A loud second alone
 * says the least.
 */
export function stepOf({ why, told }: Omit<Rated, "score">): Step {
    const has = (test: (part: Why) => boolean) => why.some(test);

    if (told) {
        return "told";
    }

    if (has(({ reason, signal }) => reason === "viewers" && signal !== COARSE)) {
        return "viewers";
    }

    if (has(({ reason }) => reason === "chat")) {
        return "chat";
    }

    return has(({ signal, isHis }) => !ONLY_HEARD.has(signal) || isHis === true) ? "seen" : "heard";
}

/**
 * The order of the list. What a person gave more dots than the app does (`raised`) stands beside the chat, where the
 * score with his dots decides: the steps are what the app knows, and he knows his streamer.
 */
export function byStep(raised: ReadonlySet<Reason> = new Set()): (a: Rated, b: Rated) => number {
    const place = (moment: Rated) => {
        const isRaised = moment.why.some(({ reason }) => raised.has(reason));
        return Math.min(STEPS.indexOf(stepOf(moment)), isRaised ? STEPS.indexOf("chat") : STEPS.length);
    };
    return (a, b) => place(a) - place(b) || b.score - a.score;
}
