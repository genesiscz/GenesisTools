/**
 * The silences of speech: where they are, how to make them shorter, and how to put takes together with silences of a
 * given length. Everything works on samples of one channel between -1 and 1.
 */

const FRAME_SEC = 0.01;
/** A frame is silent when it lies this far under the loud part of the speech. A soft last sound is about 25 dB under it. */
const SILENT_DB = 32;
/** The loud part is what a tenth of the frames reach. */
const LOUD_SHARE = 0.1;
/** A cut keeps this much on each side, so that no first or last sound is touched. */
const KEEP_SEC = 0.03;
/** Each end fades over this time, so that no click is heard. */
const BLEND_SEC = 0.008;

export interface Silence {
    fromSec: number;
    toSec: number;
}

/** The silences in their order, with the ones at the start and at the end. Empty for a sound that is silent as a whole. */
export function silencesOf(samples: Float32Array, rate: number): Silence[] {
    const size = Math.max(1, Math.round(rate * FRAME_SEC));
    const levels = Array.from({ length: Math.ceil(samples.length / size) }, (_, index) => {
        const frame = samples.subarray(index * size, (index + 1) * size);
        return 10 * Math.log10(frame.reduce((sum, value) => sum + value * value, 0) / frame.length + 1e-12);
    });
    const sorted = levels.toSorted((a, b) => b - a);
    const loudOf = (frames: readonly number[]) => frames[Math.floor(frames.length * LOUD_SHARE)] ?? -120;
    const heard = sorted.filter((level) => level >= (sorted[0] ?? -120) - SILENT_DB);
    // One short word in a long silence does not fill a tenth of the frames. Then only the frames with a sound count.
    const loud = loudOf(heard.length > levels.length * LOUD_SHARE ? sorted : heard);

    if (loud < -90) {
        return [];
    }

    const silences: Silence[] = [];
    const timeOf = (frame: number) => Math.min(samples.length, frame * size) / rate;
    let from: number | null = null;

    for (const [frame, level] of [...levels, Number.POSITIVE_INFINITY].entries()) {
        if (level < loud - SILENT_DB) {
            from ??= frame;
        } else if (from !== null) {
            silences.push({ fromSec: timeOf(from), toSec: timeOf(frame) });
            from = null;
        }
    }

    return silences;
}

/** From the first sound to the last one, with a breath on both sides. */
export function withoutEdges(samples: Float32Array, rate: number): Float32Array {
    const silences = silencesOf(samples, rate);
    const length = samples.length / rate;
    const [first, last] = [silences[0], silences.at(-1)];
    const from = first && first.fromSec === 0 ? Math.max(0, first.toSec - KEEP_SEC) : 0;
    const to = last && last.toSec >= length ? Math.min(length, last.fromSec + KEEP_SEC) : length;
    return to > from ? samples.slice(Math.round(from * rate), Math.round(to * rate)) : samples;
}

/** The same speech, with no silence between two sounds longer than `mostSec`. */
export function shortenPauses(samples: Float32Array, rate: number, mostSec: number): Float32Array {
    const length = samples.length / rate;
    const long = silencesOf(samples, rate).filter(
        ({ fromSec, toSec }) => fromSec > 0 && toSec < length && toSec - fromSec > mostSec
    );

    if (long.length === 0) {
        return samples;
    }

    const cuts = long.flatMap(({ fromSec, toSec }) => [fromSec + mostSec / 2, toSec - mostSec / 2]);
    const places = [0, ...cuts.map((at) => Math.round(at * rate)), samples.length];
    const kept = Array.from({ length: places.length / 2 }, (_, index) => ({
        samples: samples.subarray(places[index * 2], places[index * 2 + 1]),
        beforeSec: 0,
    }));
    return joinSpeech(kept, rate);
}

/** A shorter silence has the end of one sound and the start of the next in it. */
const ROOM_SEC = 0.12;

/** The sound of the room where nobody speaks, from the longest silence between two sounds. Null: there is none. */
export function roomOf(samples: Float32Array, rate: number): Float32Array | null {
    const length = samples.length / rate;
    const [longest] = silencesOf(samples, rate)
        .filter(({ fromSec, toSec }) => fromSec > 0 && toSec < length)
        .map(({ fromSec, toSec }) => ({ fromSec: fromSec + KEEP_SEC, toSec: toSec - KEEP_SEC }))
        .toSorted((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec));

    return longest && longest.toSec - longest.fromSec >= ROOM_SEC
        ? samples.slice(Math.round(longest.fromSec * rate), Math.round(longest.toSec * rate))
        : null;
}

/**
 * Takes one after the other, with a silence of its own length before each one. A voice that was learned in a room has the
 * sound of that room in each take, and a silence without it is heard as a hole, so `room` goes under the silences.
 */
export function joinSpeech(
    takes: ReadonlyArray<{ samples: Float32Array; beforeSec: number }>,
    rate: number,
    { afterSec = 0, room = null }: { afterSec?: number; room?: Float32Array | null } = {}
): Float32Array {
    const blend = Math.max(1, Math.round(rate * BLEND_SEC));
    const gaps = [...takes.map(({ beforeSec }) => beforeSec), afterSec].map((seconds) => Math.round(seconds * rate));
    const pieces = gaps.flatMap((size, index) => {
        const take = takes[index];
        // Forward and then backward, so that the end of the room meets itself and nothing jumps.
        const silence = new Float32Array(size + (size > 0 ? 2 * blend : 0)).map((_, at) => {
            const place = room ? at % (2 * room.length) : 0;
            return room ? (room[place < room.length ? place : 2 * room.length - 1 - place] ?? 0) : 0;
        });
        return [
            { samples: silence, startsEarly: size > 0 ? blend : 0 },
            ...(take ? [{ samples: take.samples, startsEarly: 0 }] : []),
        ];
    });
    const joined = new Float32Array(
        takes.reduce((sum, { samples }) => sum + samples.length, 0) + gaps.reduce((sum, size) => sum + size, 0)
    );
    let at = 0;

    for (const { samples, startsEarly } of pieces) {
        for (let step = 0; step < samples.length; step++) {
            const place = at - startsEarly + step;

            if (place >= 0 && place < joined.length) {
                const share = Math.min(1, (step + 1) / blend, (samples.length - step) / blend);
                joined[place]! += (samples[step] ?? 0) * share;
            }
        }

        // A silence reaches under both of its neighbours, so what is fading out there meets what is fading in.
        at += samples.length - 2 * startsEarly;
    }

    return joined;
}
