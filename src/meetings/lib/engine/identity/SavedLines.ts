import type { VoiceLibrarySnapshot } from "@genesiscz/utils/meetings/voice-library";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { Seat } from "../../sound";
import type { LineLabel } from "../../speaker-labels/types";
import type { SpokenVoice } from "../input/RecordingInputs";
import type { Hearing } from "../input/RecordingObservations";
import { staysOnItsSide } from "../learning/guess-sources";
import { dotOf, SURE_CONFIDENCE, unitOf } from "./GroupNaming";
import { peopleOf } from "./LibraryNames";
import { type LineVoiceLimits, lineVoiceLimits } from "./LineVoice";

/** How many of a person's samples a line is compared with: the nearest ones, so one bad sample decides nothing. */
const NEAREST = 3;
/** What such a name is worth: right on 12 of 12 judged lines when the rule was tested alone (ADR 0129). */
const SAVED_LINE_CONFIDENCE = 0.85;

interface SavedPerson {
    readonly person: string;
    readonly prints: ReadonlyArray<{ readonly vector: readonly number[]; readonly seat?: Seat }>;
}

/** Everybody with a saved voice, for a comparison with single lines. */
export function savedPeople(view: VoiceLibrarySnapshot, personName: (name: string) => string): SavedPerson[] {
    return peopleOf(view, personName).map(({ person, samples }) => ({
        person,
        prints: samples.flatMap((sample) => {
            const vector = unitOf(sample.embedding);
            return vector ? [{ vector, ...(staysOnItsSide(sample.source) ? { seat: sample.seat } : {}) }] : [];
        }),
    }));
}

function nearness({ prints }: SavedPerson, { vector, seat }: SpokenVoice): number | undefined {
    const near = prints
        .filter((print) => print.vector.length === vector.length && (print.seat === undefined || print.seat === seat))
        .map((print) => dotOf(print.vector, vector))
        .sort((a, b) => b - a)
        .slice(0, NEAREST);
    return near.length ? near.reduce((sum, one) => sum + one, 0) / near.length : undefined;
}

/**
 * The lines whose own sound is a saved person's, and clearly not the voice that the grouping gave them. A short sentence
 * inside the long talk of somebody else falls into that person's voice; the voice as a whole keeps its right name, and
 * only the line knows better. The name is a guess for the one line. It says nothing of the voice and gives no sample.
 */
export function savedLines(input: {
    labels: readonly LineLabel[];
    voices: ReadonlyMap<number, SpokenVoice>;
    hearings: readonly Hearing[];
    people: readonly SavedPerson[];
    /** The model of the saved voices. A vector of another one does not compare. */
    model: string | undefined;
    /**
     * Somebody who cannot be heard on this side: the owner on the call, or a person whose seat is on the other one. Or in
     * this voice, because a person took their name off it: the same samples would bring it back line by line.
     */
    elsewhere: (person: string, seat: Seat, voice: string) => boolean;
    limits?: LineVoiceLimits;
}): LineLabel[] {
    const { saved: limits } = input.limits ?? lineVoiceLimits;
    const labels = new Map(input.labels.map((label) => [label.index, label]));
    for (const { index, main } of input.hearings) {
        const voice = input.voices.get(index);
        const old = labels.get(index);
        // A label that names its line by itself, or cuts it, knows more than one sound of the whole line.
        if (
            !voice ||
            voice.model !== input.model ||
            main?.nearness === undefined ||
            old?.turns ||
            (old?.person && !old.reviewOnly)
        ) {
            continue;
        }

        const [first, second] = input.people
            .flatMap((person) => {
                const cosine = input.elsewhere(person.person, voice.seat, main.group)
                    ? undefined
                    : nearness(person, voice);
                return cosine === undefined ? [] : [{ person: person.person, cosine }];
            })
            .sort((a, b) => b.cosine - a.cosine);
        if (
            !first ||
            first.cosine < limits.cosine ||
            first.cosine - main.nearness < limits.gap ||
            first.cosine - (second?.cosine ?? 0) < limits.lead ||
            (old?.person !== undefined && sameName(old.person, first.person))
        ) {
            continue;
        }

        labels.set(index, {
            labeler: "voice",
            index,
            seat: voice.seat,
            person: first.person,
            score: SAVED_LINE_CONFIDENCE,
            band: SAVED_LINE_CONFIDENCE >= SURE_CONFIDENCE ? "sure" : "check",
            ownSound: first.cosine,
            ...(old?.person === undefined ? {} : { next: { person: old.person, score: old.score ?? 0 } }),
            ...(old?.refused ? { refused: old.refused } : {}),
            reviewOnly: true,
            reason: "named",
        });
    }

    return [...labels.values()].sort((a, b) => a.index - b.index);
}
