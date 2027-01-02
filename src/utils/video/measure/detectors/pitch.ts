import { median } from "@genesiscz/utils/math";
import { type Channel, indexAt, timeAt } from "../channel";
import { detector } from "../detector";
import { sayVoiced, VOICED } from "../voiced";
import { curveOf, unusualOf } from "./curves";
import type { Compared } from "./shared";

const CLEAN = { floorShare: 0.75, ceilingShare: 2.5, aroundSec: 0.5, octaveWithin: 0.1, octavesPerSec: 12 } as const;
/** Values this near to each other are one movement of a voice; a longer hole can hide any change. */
const NEXT_SEC = 0.06;
/** Two values beside each other differ by so many octaves without any movement. */
const UNEVEN_OCTAVES = 0.1;
const sayClean = (own: typeof CLEAN): string =>
    `${sayVoiced(VOICED)}; a value under ${own.floorShare} times the lower quartile of this speaker or over ${own.ceilingShare} times the upper one is no pitch of this voice (De Looze and Hirst 2008), and one at twice or half of what is around it (${own.aroundSec} s, within ${own.octaveWithin} octaves) is a mistake that pitch finders make; so is a part that leaves the longer part beside it faster than ${own.octavesPerSec} octaves a second, which is the top speed of people over an octave (Xu and Sun 2002)`;

/** Without the values that are far outside the range of this voice: a hiss or a click also gets a pitch. */
function inOwnRange(pitch: Channel, { floorShare, ceilingShare }: typeof CLEAN): Channel {
    const sorted = pitch.values.filter((value) => !Number.isNaN(value)).sort();
    const floor = floorShare * sorted[Math.floor(sorted.length / 4)];
    const ceiling = ceilingShare * sorted[Math.floor((3 * sorted.length) / 4)];
    return { ...pitch, values: pitch.values.map((value) => (value >= floor && value <= ceiling ? value : Number.NaN)) };
}

/** Without the jumps of the pitch finder to twice or half the pitch. */
function withoutOctaves(pitch: Channel, { aroundSec, octaveWithin }: typeof CLEAN): Channel {
    const values = pitch.values.map((value, i) => {
        if (Number.isNaN(value)) {
            return value;
        }

        const at = timeAt(pitch.clock, i);
        const near = pitch.values.subarray(indexAt(pitch.clock, at - aroundSec), indexAt(pitch.clock, at + aroundSec));
        const around = median(Array.from(near).filter((one) => !Number.isNaN(one))) ?? value;
        return Math.abs(Math.abs(Math.log2(value / around)) - 1) <= octaveWithin ? Number.NaN : value;
    });
    return { ...pitch, values };
}

/** Without the parts that jump off from a longer part beside them: a voice glides. */
function withoutJumps(pitch: Channel, { octavesPerSec }: typeof CLEAN): Channel {
    const values = pitch.values.slice();
    const isJump = (i: number, before: number, sec: number): boolean =>
        Math.abs(Math.log2(pitch.values[i] / pitch.values[before])) > UNEVEN_OCTAVES + octavesPerSec * sec;
    /** Parts without a jump; each knows whether it touches the one before it. */
    const parts: { indexes: number[]; touches: boolean }[] = [];
    let last = -1;

    for (const [i, value] of pitch.values.entries()) {
        if (Number.isNaN(value)) {
            continue;
        }

        const sec = last < 0 ? Number.POSITIVE_INFINITY : timeAt(pitch.clock, i) - timeAt(pitch.clock, last);
        const touches = sec <= NEXT_SEC + 1e-6;

        if (touches && !isJump(i, last, sec)) {
            parts[parts.length - 1].indexes.push(i);
        } else {
            parts.push({ indexes: [i], touches });
        }

        last = i;
    }

    for (const [p, { indexes, touches }] of parts.entries()) {
        const before = touches ? parts[p - 1].indexes : [];
        const after = parts[p + 1]?.touches ? parts[p + 1].indexes : [];
        const [first, last] = [indexes[0], indexes[indexes.length - 1]];
        // A voice that goes on after the part as it was before it was one voice all the time.
        const isOne =
            before.length > 0 &&
            after.length > 0 &&
            Math.abs(Math.log2(pitch.values[after[0]] / pitch.values[before[before.length - 1]])) <= UNEVEN_OCTAVES;
        const beside = isOne ? before.length + after.length : Math.max(before.length, after.length);

        if (beside > indexes.length) {
            values.fill(Number.NaN, first, last + 1);
        }
    }

    return { ...pitch, values };
}

const cleaned = (pitch: Channel, own: typeof CLEAN): Channel =>
    withoutJumps(withoutOctaves(inOwnRange(pitch, own), own), own);

const own = new WeakMap<Channel, Channel>();

/**
 * The pitch of one voice without the mistakes of a pitch finder, by the same rule that the detectors use. The rule walks over
 * the whole curve and the meter asks for it in every moment, so a curve is cleaned once.
 */
export function ownPitch(pitch: Channel): Channel {
    const known = own.get(pitch) ?? cleaned(pitch, CLEAN);
    own.set(pitch, known);
    return known;
}

/**
 * The soft and low end of a sentence gives no clear pitch, so the middle of what was read is too high: by 1.8% on average
 * against electrodes at the larynx, for each of 10 people (the tune half of the set "larynx", version 2).
 */
const SOFT_ENDS_SHARE = 0.05;

export const pitch = detector({
    id: "pitch",
    title: "Pitch",
    version: 3,
    group: "voice",
    about: "speaker",
    science: "pitch",
    needs: { pitch: { read: "channel", name: "voice.pitch" } },
    params: { ...CLEAN },
    say: (own) => `the middle of the pitch of this speaker where nobody else speaks; ${sayClean(own)}`,
    read: ({ pitch: heard }, own, { of, usual }) => {
        const channel = cleaned(heard, own);
        return curveOf(channel, {
            of,
            quantity: "pitch",
            usual: usual(channel),
            say: "the pitch over all of it",
            also: (hz) => [{ from: "soft ends of sentences", size: SOFT_ENDS_SHARE * hz, only: "minus" }],
        });
    },
});

/** A pitch is held when so much of the time was read. */
const HELD_SHARE = 0.8;
/**
 * The highest tone is short. A window or a hole takes its tip away (up to 3% with made voices), and where a tone begins and
 * ends is not sharp: 90 of 100 tops missed the larynx by -3.5% to 1.8% (the tune half of the set "larynx", version 4).
 */
const TIP_SHARE = 0.04;

/**
 * Without the short tones an octave or more over the middle of this voice. A pitch finder that hears half a period makes
 * them from the end of a tone in a room or from another voice; a person who shouts holds the tone for longer.
 */
function withoutDoubled(pitch: Channel, { aloneSec }: { aloneSec: number }): Channel {
    const middle = median(Array.from(pitch.values).filter((value) => !Number.isNaN(value))) ?? 0;
    const values = pitch.values.slice();
    const isHigh = (i: number): boolean => values[i] >= 2 * middle;

    for (let first = 0; first < values.length; first++) {
        if (!isHigh(first)) {
            continue;
        }

        let last = first;

        while (isHigh(last + 1)) {
            last++;
        }

        if (timeAt(pitch.clock, last) - timeAt(pitch.clock, first) < aloneSec) {
            values.fill(Number.NaN, first, last + 1);
        }

        first = last;
    }

    return { ...pitch, values };
}

/** The stretches without a hole, each with the highest pitch that it holds and not only touches. */
function topsOf({ clock, values }: Channel, { holeSec, holdSec }: { holeSec: number; holdSec: number }): Compared[] {
    const tops: Compared[] = [];
    const leastCount = Math.ceil((HELD_SHARE * holdSec) / (timeAt(clock, 1) - timeAt(clock, 0)) - 1e-6);
    let stretch: { at: number; value: number }[] = [];
    const close = () => {
        const held = stretch.flatMap(({ at }, i) => {
            const inside = stretch.slice(i).filter((one) => one.at - at < holdSec - 1e-6);
            // Beside a hole one value stands alone, and nothing holds it.
            const isHeld = inside.length >= leastCount;
            return isHeld ? [{ at: at + holdSec / 2, value: median(inside.map(({ value }) => value)) ?? 0 }] : [];
        });

        if (held.length > 0) {
            const top = held.reduce((best, one) => (one.value > best.value ? one : best));
            const last = stretch[stretch.length - 1];
            tops.push({ value: top.value, when: { fromSec: stretch[0].at, toSec: last.at, peakSec: top.at } });
        }

        stretch = [];
    };

    for (let i = 0; i < values.length; i++) {
        const at = timeAt(clock, i);

        if (stretch.length > 0 && at - stretch[stretch.length - 1].at > holeSec) {
            close();
        }

        if (!Number.isNaN(values[i])) {
            stretch.push({ at, value: values[i] });
        }
    }

    if (stretch.length > 0) {
        close();
    }

    return tops;
}

export const pitchPeak = detector({
    id: "pitch-peak",
    title: "Pitch peaks",
    version: 4,
    group: "voice",
    about: "speaker",
    science: "pitch-peak",
    needs: { pitch: { read: "channel", name: "voice.pitch" } },
    params: { ...CLEAN, holeSec: 0.15, holdSec: 0.1, aloneSec: 0.2 },
    say: (own) =>
        `the highest pitch that a stretch of speech (without a hole of ${own.holeSec} s) holds for ${own.holdSec} s, when it stands further from the tops of the speaker's other stretches than chance explains, and else the farthest one; a tone under ${own.aloneSec} s that is an octave or more over the middle of this voice is a mistake of the finder; ${sayClean(own)}`,
    read({ pitch: heard }, own, { of, usual }) {
        const channel = withoutDoubled(cleaned(heard, own), own);
        return unusualOf(topsOf(channel, own), {
            name: "pitch-peak",
            channel,
            of,
            quantity: "pitch",
            error: channel.noise,
            also: (hz) => [{ from: "the tip of the tone", size: TIP_SHARE * hz }],
            say(event) {
                const all = usual(channel, event.when);

                if ("tooLittle" in all) {
                    return "the top of this stretch of speech";
                }

                const percent = 100 * (event.value / all.middle - 1);
                const semitones = 12 * Math.log2(event.value / all.middle);
                const side = percent < 0 ? "under" : "over";
                return `${Math.abs(percent).toFixed(0)}% (${Math.abs(semitones).toFixed(1)} semitones) ${side} the middle of all speech of this speaker, ${all.middle.toFixed(0)} Hz`;
            },
        });
    },
});
