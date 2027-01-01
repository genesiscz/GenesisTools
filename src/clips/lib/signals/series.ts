import { median } from "@genesiscz/utils/math";
import { usualAndSpread } from "../signal";

/** A value per step; NaN where nothing was read, which is not zero. */
export type Values = ArrayLike<number>;

const known = (value: number) => !Number.isNaN(value);
export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const round = (value: number, steps = 100) => Math.round(value * steps) / steps;

/** The score of a value that stands z robust units above the usual: 3 is the first one worth a look, 5 is full. */
export const scoreOfZ = (z: number) => clamp((z - 1) / 4);

export function usualOf(values: Values): { usual: number; spread: number; count: number } {
    const read = Array.from(values).filter(known);
    return { ...usualAndSpread(read), count: read.length };
}

export interface ZOptions {
    /** The smallest spread that counts, so that a flat hour does not make a breath an event. */
    floor: number;
    /** Compare with this much around the value instead of the whole recording: a loud game for an hour is not a shout. */
    aroundSec?: number;
    stepSec: number;
    /** Fewer read values than this give no usual, and then no z. */
    least?: number;
}

/** How far each value stands above the streamer's own usual, in robust units (median and spread). */
export function zAboveUsual(values: Values, { floor, aroundSec, stepSec, least = 40 }: ZOptions): Float64Array {
    const whole = usualOf(values);
    const out = new Float64Array(values.length).fill(Number.NaN);

    if (whole.count < least) {
        return out;
    }

    const spread = Math.max(floor, whole.spread);
    const half = aroundSec ? Math.round(aroundSec / stepSec / 2) : 0;
    const block = Math.max(1, Math.round(30 / stepSec));

    for (let from = 0; from < values.length; from += block) {
        let usual = whole.usual;

        if (half > 0) {
            const near = Array.from(
                { length: Math.min(values.length, from + half) - Math.max(0, from - half) },
                (_, i) => Number(values[Math.max(0, from - half) + i])
            ).filter(known);
            // The recording's own usual keeps a part of the vote: a stretch that is all shouting stays above it.
            usual = near.length >= least ? 0.7 * (median(near) ?? whole.usual) + 0.3 * whole.usual : whole.usual;
        }

        for (let i = from; i < Math.min(values.length, from + block); i++) {
            out[i] = (values[i] - usual) / spread;
        }
    }

    return out;
}

/** The mean (or the highest) of the known values in a window of `steps` around each one. */
export function smooth(values: Values, steps: number, how: "mean" | "max" = "mean"): Float64Array {
    const out = new Float64Array(values.length).fill(Number.NaN);
    const before = Math.floor((steps - 1) / 2);

    for (let i = 0; i < values.length; i++) {
        let sum = 0;
        let count = 0;
        let top = -Infinity;

        for (let j = Math.max(0, i - before); j < Math.min(values.length, i - before + steps); j++) {
            if (known(values[j])) {
                sum += values[j];
                count++;
                top = Math.max(top, values[j]);
            }
        }

        if (count > 0) {
            out[i] = how === "mean" ? sum / count : top;
        }
    }

    return out;
}

export interface Event {
    /** Steps, the last one not included. */
    from: number;
    to: number;
    peak: number;
    /** The highest value. */
    top: number;
}

/**
 * Stretches that open at `open` and hold while the value stays above `keep`. Two of them that are closer than `gap`
 * steps are one: a laugh takes a breath.
 */
export function eventsOf(
    values: Values,
    { open, keep, gap, least = 1 }: { open: number; keep: number; gap: number; least?: number }
): Event[] {
    const events: Event[] = [];
    let current: Event | null = null;
    let opened = false;

    const close = () => {
        if (current && opened) {
            const last = events.at(-1);

            if (last && current.from - last.to <= gap) {
                last.to = current.to;

                if (current.top > last.top) {
                    last.top = current.top;
                    last.peak = current.peak;
                }
            } else {
                events.push(current);
            }
        }

        current = null;
        opened = false;
    };

    for (let i = 0; i < values.length; i++) {
        const value = values[i];

        if (!(value >= keep)) {
            close();
            continue;
        }

        current ??= { from: i, to: i + 1, peak: i, top: value };
        current.to = i + 1;
        opened ||= value >= open;

        if (value > current.top) {
            current.top = value;
            current.peak = i;
        }
    }

    close();
    return events.filter((event) => event.to - event.from >= least);
}

/** The highest known value of a range, or null. */
export function highestIn(values: Values, from: number, to: number): number | null {
    let top: number | null = null;

    for (let i = Math.max(0, from); i < Math.min(values.length, to); i++) {
        if (known(values[i]) && (top === null || values[i] > top)) {
            top = values[i];
        }
    }

    return top;
}

export function meanIn(values: Values, from: number, to: number): number | null {
    let sum = 0;
    let count = 0;

    for (let i = Math.max(0, from); i < Math.min(values.length, to); i++) {
        if (known(values[i])) {
            sum += values[i];
            count++;
        }
    }

    return count > 0 ? sum / count : null;
}
