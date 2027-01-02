import { readActivity } from "./activity";
import { chatBook, type KnownVod } from "./recording-words";

const at = (sorted: readonly number[], share: number) => sorted[Math.floor((sorted.length - 1) * share)] ?? 0;
const round = (value: number) => Math.round(value * 100) / 100;

/**
 * Measured values as a hill for the eye: at most so many points from the start to the end, 0..1. One wild step does not
 * flatten the rest. `fromUsual`: the floor is the quiet of these values and not zero, as for a sound in dB.
 */
export function evenHill(
    values: ReadonlyArray<number | null>,
    most: number,
    { fromUsual = false }: { fromUsual?: boolean } = {}
): number[] {
    const known = values.flatMap((value) => value ?? []).sort((a, b) => a - b);
    const floor = fromUsual ? at(known, 0.05) : 0;
    const height = at(known, 0.99) - floor;
    const points = Math.min(most, values.length);
    return Array.from({ length: points }, (_, point) => {
        const part = values
            .slice(Math.floor((point * values.length) / points), Math.ceil(((point + 1) * values.length) / points))
            .flatMap((value) => value ?? []);
        return height > 0 && part.length > 0
            ? round(Math.min(1, Math.max(0, (Math.max(...part) - floor) / height)))
            : 0;
    });
}

const STEPS = 480;

/** The chat and the sound of a whole recording. Null: nothing was loaded. */
export function hillsOf(vod: KnownVod, most: number): { chat: number[] | null; sound: number[] | null } {
    const lanes = readActivity(vod.id)?.lanes ?? [];
    const valuesOf = (id: string) => lanes.find((lane) => lane.id === id)?.values ?? null;
    // The curves can be older than the chat, which comes an hour later.
    const chat = valuesOf("chat") ?? chatBook(vod)?.book.people(vod.durationSec, STEPS) ?? null;
    const sound = valuesOf("loudness");
    return {
        chat: chat && evenHill(chat, most),
        sound: sound && evenHill(sound, most, { fromUsual: true }),
    };
}

export interface ChatPeak {
    atSec: number;
    count: number;
    emote: { name: string; picture: string | null } | null;
}

/** Two signs on a hill never stand on each other. */
const APART_SHARE = 1 / 24;
const PEAK_SEC = 30;

/** The highest places of the chat, each with what most people wrote there. */
export function chatPeaks(vod: KnownVod, most: number): ChatPeak[] {
    const chat = chatBook(vod);

    if (!chat) {
        return [];
    }

    const steps = Math.max(1, Math.floor(vod.durationSec / PEAK_SEC));
    const people = chat.book.people(vod.durationSec, steps);
    const order = people.map((count, step) => ({ count, step })).sort((a, b) => b.count - a.count);
    const peaks: ChatPeak[] = [];

    for (const { count, step } of order) {
        const atSec = Math.round((step * vod.durationSec) / steps);

        if (peaks.length === most || count === 0) {
            break;
        }

        if (peaks.some((peak) => Math.abs(peak.atSec - atSec) < vod.durationSec * APART_SHARE)) {
            continue;
        }

        const word = chat.book.loudestIn(atSec, atSec + PEAK_SEC, chat.isName);
        peaks.push({
            atSec,
            count: word?.count ?? count,
            emote: word && { name: word.word, picture: chat.pictureOf(word.word) },
        });
    }

    return peaks.sort((a, b) => a.atSec - b.atSec);
}
