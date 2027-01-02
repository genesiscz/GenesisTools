import { median } from "@genesiscz/utils/math";
import { type Channel, indexesOf } from "../channel";
import { type Evidence, isMissing, type Missing } from "../detector";
import { DETECTORS } from "../detectors";
import { ownPitch } from "../detectors/pitch";
import { speakerOf } from "../evidence";
import type { Mark, PropertyId } from "../marks";
import type { ReadingsFile } from "../run";
import { type ScienceId, scienceOf } from "../science";
import { isInside } from "../spans";
import type { Moment } from "./moment";

/** How one clue of a moment stands against the other moments of the same speaker. */
export interface Sign {
    clue: ScienceId;
    /** In steps of what is usual for this speaker, more is positive; null when nothing was read. */
    z: number | null;
    /** About 19 of 20. */
    zError: number;
    /** Separate stretches that it was compared with. */
    runs: number;
    say: string;
}

export interface Seen {
    evidence: Evidence;
    file: ReadingsFile;
    marks: readonly Mark[];
}

type Read = Omit<Sign, "clue" | "z"> & { z: number };
type Look = (seen: Seen, moment: Moment, all: readonly Moment[]) => Read | Missing;

/** A tone is wrong in the same way over a second or two, so that many values are one look at it. */
const LOOK_SEC = 2;
/** So many times the words of the moment must stand outside it, before a rate is worth a comparison. */
const LEAST_OTHERS = 5;

const readIn = (channel: Channel, moment: Moment): number[] => {
    const { from, to } = indexesOf(channel.clock, moment);
    return Array.from(channel.values.subarray(from, to)).filter((value) => !Number.isNaN(value));
};

/** The middle of the pitch in the moment against the pitch of the same speaker outside it. */
const pitchOf: Look = ({ evidence }, moment) => {
    const heard = evidence.channel("voice.pitch", moment.of);

    if (isMissing(heard)) {
        return heard;
    }

    const own = ownPitch(heard);
    const usual = evidence.usual(own, moment.of, moment);

    if ("tooLittle" in usual) {
        return { missing: usual.tooLittle };
    }

    const middle = median(readIn(own, moment));

    if (middle === undefined) {
        return { missing: "no pitch was heard in this moment" };
    }

    const spread = Math.max(usual.spread, own.noise);
    const looks = Math.max(1, (moment.toSec - moment.fromSec) / LOOK_SEC);
    return {
        z: (middle - usual.middle) / spread,
        // A median of n looks is known to 1.25 spreads over the root of n, and the usual has an error too.
        zError: 2 * Math.hypot(1.25 / Math.sqrt(looks), usual.error / spread),
        runs: usual.runs,
        say: `${middle.toFixed(0)} Hz in this moment, ${usual.middle.toFixed(0)} Hz in the others of this speaker`,
    };
};

const wordsIn = ({ evidence }: Seen, moment: Moment): number =>
    evidence.words?.filter(
        (word) => word.speaker === speakerOf(moment.of) && word.text.trim() !== "" && isInside(moment, word.fromSec)
    ).length ?? 0;

/** The root of a count has the same spread for a small and a large one (Anscombe 1948), so a rare word gets a step too. */
const rooted = (count: number): number => 2 * Math.sqrt(count + 3 / 8);

/** How often something comes in the words of the moment, against how often it comes in the other words of the speaker. */
function rate(seen: Seen, moment: Moment, all: readonly Moment[], countIn: (one: Moment) => number, what: string) {
    const others = all.filter((one) => one.of === moment.of && one.id !== moment.id);
    const words = wordsIn(seen, moment);
    const otherWords = others.reduce((sum, one) => sum + wordsIn(seen, one), 0);

    if (words === 0) {
        return { missing: "there is no transcript of this moment" };
    }

    if (otherWords < LEAST_OTHERS * words) {
        return { missing: `${otherWords} other words to compare with, ${LEAST_OTHERS * words} are needed` };
    }

    const count = countIn(moment);
    const expected = (words * others.reduce((sum, one) => sum + countIn(one), 0)) / otherWords;
    return {
        z: rooted(count) - rooted(expected),
        // A transcript misses one or adds one.
        zError: rooted(count + 1) - rooted(count),
        runs: Math.floor(otherWords / words),
        say: `${what} ${count === 1 ? "once" : `${count} times`} in ${words} words, usually ${expected < 0.05 ? 0 : expected.toFixed(1)} times`,
    };
}

/** What its studies do not count, although it was found. */
interface Except {
    is: (seen: Seen, moment: Moment, atSec: number) => boolean;
    because: string;
}

const counted =
    (detector: string, what: string, except?: Except): Look =>
    (seen, moment, all) => {
        const ran = seen.file.ran.find((one) => one.detector === detector && one.of === moment.of);

        if (!ran || ran.answer === "missing") {
            return { missing: ran?.because ?? "it was not looked for with this speaker" };
        }

        const placesIn = (one: Moment): number[] =>
            seen.file.readings
                .filter(
                    ({ detector: { id }, of, when }) => id === detector && of === one.of && isInside(one, when.peakSec)
                )
                .map(({ when }) => when.peakSec);
        const countIn = (one: Moment) => placesIn(one).filter((atSec) => !except?.is(seen, one, atSec)).length;

        if (except && countIn(moment) === 0 && placesIn(moment).length > 0) {
            return { missing: except.because };
        }

        return rate(seen, moment, all, countIn, what);
    };

/** About one sentence, with the filler words that a reply starts with. */
const REPLY_WORDS = 15;

/** "What colour was it?" "I don't remember": the answer to a question, and no gap that somebody admits without being asked. */
const inReply: Except = {
    is: (seen, moment, atSec) => moment.question !== null && wordsIn(seen, { ...moment, toSec: atSec }) < REPLY_WORDS,
    because: "it is the reply to the question, and the studies count only a gap that nobody asked about",
};

/** Marks that a person set or agreed with. What only a model says pushes no meter. */
const marked =
    (property: PropertyId, what: string): Look =>
    (seen, moment, all) => {
        const mine = seen.marks.filter((mark) => mark.property === property);
        const held = mine.filter(({ by, agreed }) => by.kind === "person" || agreed === true);

        if (held.length === 0) {
            return {
                missing:
                    mine.length > 0
                        ? `a model marked ${mine.length}, and no person agreed with one yet`
                        : "nobody marked the words",
            };
        }

        const countIn = (one: Moment) => held.filter(({ passages }) => isInside(one, passages[0].fromSec)).length;
        return rate(seen, moment, all, countIn, what);
    };

/**
 * The clues that may push the meter, each with the reading that its studies counted. A record that says otherwise
 * ("outside-evidence") is not here: it is evidence, and no meter stands between it and a reader.
 */
export const PUSHES: Partial<Record<ScienceId, Look>> = {
    pitch: pitchOf,
    repeats: counted("repeats", "the same words again"),
    "memory-gaps": counted("memory", "says that something is not remembered", inReply),
    "verifiable-details": marked("can-be-checked", "something that can be checked"),
    contradiction: marked("does-not-fit", "a passage that does not fit another one"),
};

/** Every clue that pushes, and every other one that has a value in this moment. */
export function signsOf(seen: Seen, moment: Moment, all: readonly Moment[]): Sign[] {
    const pushing = (Object.entries(PUSHES) as Array<[ScienceId, Look]>).map(([clue, look]): Sign => {
        const read = look(seen, moment, all);
        return isMissing(read) ? { clue, z: null, zError: 0, runs: 0, say: read.missing } : { clue, ...read };
    });
    const others = new Map<ScienceId, number>();

    for (const { detector, of, when } of seen.file.readings) {
        const clue = DETECTORS.find(({ id }) => id === detector.id)?.science;

        if (clue && !(clue in PUSHES) && of === moment.of && isInside(moment, when.peakSec)) {
            others.set(clue, (others.get(clue) ?? 0) + 1);
        }
    }

    return [
        ...pushing,
        ...[...others].map(([clue, count]): Sign => {
            const say = `${count} ${count === 1 ? "value" : "values"} in this moment`;
            return { clue, z: null, zError: 0, runs: 0, say };
        }),
    ];
}

/** The difference between lies and truths of a clue, when studies found one; null when their range holds zero. */
export function differenceOf(clue: ScienceId): { value: number; near: number; far: number } | null {
    const { lie } = scienceOf(clue);

    if (!lie || lie.low === null || lie.high === null || lie.low * lie.high <= 0) {
        return null;
    }

    const [near, far] = Math.abs(lie.low) < Math.abs(lie.high) ? [lie.low, lie.high] : [lie.high, lie.low];
    return { value: lie.value, near, far };
}
