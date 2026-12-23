import type { GroupBasis } from "../GroupNaming";
import { alone } from "./alone";
import { callOfTwo } from "./call-of-two";
import { leftOver } from "./left-over";
import { muted } from "./muted";
import { notHere } from "./not-here";
import { mostlyOneSpeaker, oneSpeaker } from "./one-speaker";
import { ownerLabel } from "./owner-label";
import { transcript } from "./transcript";
import type { VoiceWitness } from "./types";

export const WITNESS_IDS = [
    "one-speaker",
    "mostly-one-speaker",
    "alone",
    "call-of-two",
    "owner-label",
    "transcript",
    "muted",
    "not-here",
    "left-over",
] as const;
export type WitnessId = (typeof WITNESS_IDS)[number];

/**
 * What a witness may do with a voice that nothing else names. `names`: the name stands, and no question asks about it.
 * `guesses`: the name shows, and the question asks. Two witnesses that rest on different facts and agree name together.
 * `proposes`: only the question says the name, and the lines keep their number.
 */
export type WitnessPower = "names" | "guesses" | "proposes";

export interface WitnessRow {
    readonly witness: VoiceWitness;
    /** The basis of a name that this witness gives. Absent for one that proposes, or only says who it is not. */
    readonly basis?: GroupBasis;
    readonly power: WitnessPower;
    /** The fact behind it. Two witnesses of one fact are one witness. */
    readonly rests: "call-window" | "who-was-there";
    /** It reads the names of the other voices, so it speaks in a second round and only of voices without a name. */
    readonly after?: true;
    /** Voices on which it was compared with an ear or with a sure sound match, and on how many it was right (ADR 0125). */
    readonly measured: { readonly judged: number; readonly right: number };
}

/** Alone a witness names from this share of right voices, over at least so many of them. From `guess` it shows a guess. */
export const WITNESS_LIMITS = { name: 0.95, judged: 15, guess: 0.8 } as const;

/** Every fact of a meeting that says who a voice is. A new witness is one file and one row. */
export const witnesses: Readonly<Record<WitnessId, WitnessRow>> = Object.freeze({
    "one-speaker": {
        witness: oneSpeaker,
        basis: "call",
        power: "names",
        rests: "call-window",
        measured: { judged: 18, right: 18 },
    },
    "mostly-one-speaker": {
        witness: mostlyOneSpeaker,
        basis: "call",
        power: "guesses",
        rests: "call-window",
        measured: { judged: 5, right: 4 },
    },
    alone: {
        witness: alone,
        basis: "alone",
        power: "guesses",
        rests: "who-was-there",
        measured: { judged: 7, right: 7 },
    },
    "call-of-two": {
        witness: callOfTwo,
        basis: "call-of-two",
        power: "guesses",
        rests: "who-was-there",
        measured: { judged: 2, right: 2 },
    },
    "owner-label": {
        witness: ownerLabel,
        basis: "owner-label",
        power: "guesses",
        rests: "call-window",
        measured: { judged: 5, right: 5 },
    },
    // The source program builds its names from the call window, so it is no second fact beside `one-speaker`.
    transcript: {
        witness: transcript,
        basis: "transcript",
        power: "guesses",
        rests: "call-window",
        measured: { judged: 17, right: 17 },
    },
    muted: { witness: muted, power: "guesses", rests: "call-window", measured: { judged: 29, right: 29 } },
    "not-here": { witness: notHere, power: "guesses", rests: "who-was-there", measured: { judged: 11, right: 11 } },
    "left-over": {
        witness: leftOver,
        power: "proposes",
        rests: "who-was-there",
        after: true,
        // Counted with the name of one judged voice hidden at a time: a real voice without a name is rare.
        measured: { judged: 11, right: 11 },
    },
});

/** A witness that was right each time is still not certain: one more right and one more wrong voice count (Laplace). */
export function measuredShare({ measured: { judged, right } }: Pick<WitnessRow, "measured">): number {
    return (right + 1) / (judged + 2);
}
