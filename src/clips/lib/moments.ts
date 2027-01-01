import type { FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";

/** One reaction: the voice jumps, somebody laughs, the chat answers. Several effects build on the same moment. */
export interface Moment {
    /** The peak: the loudest moment, else the start of the laugh. */
    atSec: number;
    toSec: number;
    loudness: number;
    laugh: number;
    shout: number;
    people: number;
    /** 0..1: how much stands behind it. */
    score: number;
    /** What was found, in words for the person. */
    why: string[];
}

const LOUD_Z = 2;
/** Chat answers late: a spike belongs to the voice up to this many seconds before it. */
const CHAT_DELAY_SEC = 8;
const JOIN_SEC = 1.5;

function voiceEvents(facts: FactsFile): Array<{ fromSec: number; toSec: number; atSec: number; z: number }> {
    const loud = factsOf(facts, "loudness").filter((fact) => fact.z >= LOUD_Z);
    const sounds = factsOf(facts, "sound").filter(
        (fact) => (fact.label === "laugh" || fact.label === "shout") && fact.score >= 0.5
    );
    const events = [
        ...loud.map((fact) => ({ fromSec: fact.atSec, toSec: fact.atSec, atSec: fact.atSec, z: fact.z })),
        ...sounds.map((fact) => ({ fromSec: fact.fromSec, toSec: fact.toSec, atSec: fact.fromSec, z: 0 })),
    ].sort((a, b) => a.fromSec - b.fromSec);
    const joined: typeof events = [];

    for (const event of events) {
        const last = joined.at(-1);

        if (last && event.fromSec - last.toSec <= JOIN_SEC) {
            last.toSec = Math.max(last.toSec, event.toSec);

            if (event.z > last.z) {
                last.z = event.z;
                last.atSec = event.atSec;
            }
        } else {
            joined.push({ ...event });
        }
    }

    return joined;
}

export function findMoments(facts: FactsFile): Moment[] {
    const spikes = factsOf(facts, "chat-spike");
    const sounds = factsOf(facts, "sound");
    const best = (label: FactOf<"sound">["label"], from: number, to: number) =>
        Math.max(
            0,
            ...sounds
                .filter((fact) => fact.label === label && fact.fromSec <= to + 0.3 && fact.toSec >= from - 0.3)
                .map((fact) => fact.score)
        );

    return voiceEvents(facts).map((event) => {
        const laugh = best("laugh", event.fromSec, event.toSec);
        const shout = best("shout", event.fromSec, event.toSec);
        const spike = spikes
            .filter((fact) => fact.fromSec >= event.atSec - 1.5 && fact.fromSec <= event.atSec + CHAT_DELAY_SEC)
            .sort((a, b) => b.people - a.people)[0];
        const why = [
            ...(shout > 0 ? ["somebody shouts"] : []),
            ...(laugh > 0 ? ["somebody laughs"] : []),
            ...(event.z >= LOUD_Z ? ["the voice gets much louder than usual"] : []),
            ...(spike ? [`${spike.people} people write in chat`] : []),
        ];
        const score =
            0.4 * Math.min(1, event.z / 5) +
            0.2 * shout +
            0.25 * laugh +
            (spike ? 0.15 * Math.min(1, spike.people / 20) + 0.1 * Math.min(1, spike.z / 6) : 0);
        return {
            atSec: event.atSec,
            toSec: Math.max(event.toSec, event.atSec),
            loudness: event.z,
            laugh,
            shout,
            people: spike?.people ?? 0,
            score: Math.min(1, score),
            why,
        };
    });
}

/** "a, b and c" */
export function listed(parts: readonly string[]): string {
    return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

export interface Pause {
    fromSec: number;
    toSec: number;
}

const PAUSE_MIN_SEC = 1.8;

/** Somebody finishes what they say and then says nothing: the look into the camera after the joke. */
export function findPauses(facts: FactsFile): Pause[] {
    const words = factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);
    return words.flatMap((word, index) => {
        const next = words[index + 1]?.fromSec ?? facts.durationSec;
        const spoken = words.filter((item) => item.toSec <= word.toSec && item.toSec > word.toSec - 5).length;
        return spoken >= 4 && next - word.toSec >= PAUSE_MIN_SEC ? [{ fromSec: word.toSec, toSec: next }] : [];
    });
}
