import { applyChain } from "./devices";
import { lay, strike } from "./drums";
import { gain, hash, RATE, random, type Stereo, stereo } from "./dsp";
import { each, scale } from "./effects";
import { hall } from "./hall";
import type { BreakSource, GrooveBar } from "./types";

type Piece = keyof GrooveBar;

/**
 * Four bars each, written for this tool in the manner of the funk drummers that jungle grew out of. X is loud, x
 * normal, o a ghost. The last bar turns the loop around, so a cut from it is a ready fill.
 */
const GROOVES = {
    /** Dry and pushed: the kick answers the snare. */
    rush: [
        { kick: "X.x.......x.....", snare: "....X..o.o..X..o", ride: "x.x.x.x.x.x.x.x." },
        { kick: "X.x...x...x.....", snare: "....X..oo...X.o.", ride: "x.x.x.x.x.x.x.x." },
        { kick: "X.x.......xx....", snare: "....X..o.o....X.", ride: "x.x.x.x.x.x.x.x." },
        { kick: "..x.......x..x..", snare: ".oX....o.oX...Xo", ride: "x.x.x.x.x.X.....", crash: "...........X...." },
    ],
    /** Lazy and warm: open hats, few kicks. */
    dust: [
        { kick: "X.....x...X.....", snare: "....X..o....X...", hat: "x.xox.x.x.xox...", openHat: "..............x." },
        { kick: "X..x......X.....", snare: "....X..o.o..X..o", hat: "x.xox.x.x.xox.x." },
        { kick: "X.....x..x......", snare: "....X..o....X.o.", hat: "x.xox.x.x.xox...", openHat: "..............x." },
        { kick: "X..x..x.........", snare: "....X..o..X..XoX", hat: "x.xox.x.x.x....." },
    ],
    /** Sixteenths that never stop, with a tambourine. */
    shuffle: [
        {
            kick: "X......x..X.....",
            snare: "...oX.o..o..X..o",
            hat: "xoxoxoxoxoxoxoxo",
            tambourine: "....x.......x...",
        },
        {
            kick: "X.x....x..X.....",
            snare: "...oX.o..o..X.oo",
            hat: "xoxoxoxoxoxoxoxo",
            tambourine: "....x.......x...",
        },
        {
            kick: "X......x..x..x..",
            snare: "...oX.o..o..X..o",
            hat: "xoxoxoxoxoxoxoxo",
            tambourine: "....x.......x...",
        },
        { kick: "X.x...x.........", snare: "...oX.oxX.oxXoXX", hat: "xoxoxo..........", tom: "..............xx" },
    ],
    /** A soldier who drinks: rolls on the snare, a heavy one. */
    march: [
        { kick: "X.......x.x.....", snare: "ooxoXooxooxoXoxo", hat: "x...x...x...x..." },
        { kick: "X.......x.x..x..", snare: "ooxoXooxooxoXoxo", hat: "x...x...x...x..." },
        { kick: "X..x....x.x.....", snare: "ooxoXooxooxoXoxo", hat: "x...x...x...x..." },
        { kick: "X.....x.........", snare: "ooxoXoxxXoxxXxXX", crash: "X..............." },
    ],
} satisfies Record<string, GrooveBar[]>;

export const GROOVE_NAMES = Object.keys(GROOVES) as (keyof typeof GROOVES)[];

interface Mic {
    voice: string;
    ghost?: string;
    tune?: number;
    decay?: number;
    bright?: number;
    level: number;
    pan: number;
}

const dusty: Record<Piece, Mic> = {
    kick: { voice: "kick.dusty", level: 0.95, pan: 0 },
    snare: { voice: "snare.dusty", ghost: "snare.ghost", level: 0.9, pan: 0.05 },
    hat: { voice: "hat.dusty", level: 0.3, pan: -0.28 },
    openHat: { voice: "hat.open", bright: -0.3, level: 0.32, pan: -0.28 },
    ride: { voice: "ride", decay: 0.32, bright: -0.1, level: 0.25, pan: 0.3 },
    crash: { voice: "crash", decay: 0.8, bright: -0.2, level: 0.5, pan: 0.2 },
    tom: { voice: "tom.low", level: 0.7, pan: 0.35 },
    tambourine: { voice: "tambourine", level: 0.26, pan: 0.45 },
    rim: { voice: "rim", level: 0.5, pan: 0.05 },
};

const KITS = {
    dusty,
    /** Smaller drums, tuned up, with a ringing snare. */
    bright: {
        ...dusty,
        kick: { ...dusty.kick, tune: 4 },
        snare: { voice: "snare.ring", ghost: "snare.ghost", tune: 1, level: 0.85, pan: 0.05 },
        hat: { ...dusty.hat, voice: "hat.closed", level: 0.34 },
    },
    /** A big kit in a big room. */
    heavy: {
        ...dusty,
        kick: { voice: "kick.deep", tune: 4, decay: 0.55, level: 1, pan: 0 },
        snare: { voice: "snare.fat", ghost: "snare.ghost", level: 0.95, pan: 0.04 },
    },
} satisfies Record<string, Record<Piece, Mic>>;

export const KIT_NAMES = Object.keys(KITS) as (keyof typeof KITS)[];

const FORCE: Record<string, number> = { X: 1, x: 0.76, o: 0.34 };

function named<T>(table: Record<string, T>, name: string, what: string): T {
    const found = Object.hasOwn(table, name) ? table[name] : undefined;

    if (!found) {
        throw new Error(`Unknown ${what} ${name}; choose ${Object.keys(table).join(", ")}`);
    }

    return found;
}

export function grooveBars(groove: BreakSource["groove"]): GrooveBar[] {
    return typeof groove === "string" ? named<GrooveBar[]>(GROOVES, groove, "groove") : groove;
}

/** Fold what rings past the end back onto the start, so the loop has no hole at its seam. */
function loop(buffer: Stereo, length: number): Stereo {
    const out = { left: buffer.left.slice(0, length), right: buffer.right.slice(0, length) };

    for (let n = length; n < buffer.left.length; n++) {
        out.left[n % length] += buffer.left[n];
        out.right[n % length] += buffer.right[n];
    }

    return out;
}

/**
 * Record a drummer who does not exist. Every hit is struck anew, a little late and never equally hard; the kit stands
 * in one room; and the sum goes through a hard compressor and a tape, as the records did that jungle was cut from.
 */
export async function recordBreak(source: BreakSource): Promise<Stereo> {
    const bars = grooveBars(source.groove);
    const kit = named<Record<Piece, Mic>>(KITS, source.kit, "kit");
    const step = 60 / source.bpm / 4;
    const length = Math.round(bars.length * 16 * step * RATE);
    const dry = stereo(length + 3 * RATE);
    const rand = random(hash(`${source.kit}/${source.bpm}/${source.take}`));

    for (const [bar, lines] of bars.entries()) {
        for (const [piece, line] of Object.entries(lines) as [Piece, string][]) {
            const mic = kit[piece];

            for (let i = 0; i < 16; i++) {
                const strength = FORCE[line[i]];

                if (strength === undefined) {
                    continue;
                }

                const velocity = Math.min(1, strength * (0.92 + rand() * 0.14));
                const soft = strength < 0.5;
                const sound = strike(soft && mic.ghost ? mic.ghost : mic.voice, {
                    velocity,
                    tune: 2 ** ((mic.tune ?? 0) / 12) * (1 + (rand() - 0.5) * 0.012),
                    decay: mic.decay ?? 1,
                    bright: (mic.bright ?? 0) + (rand() - 0.5) * 0.2,
                    rand,
                });
                // Never early: a slice starts on its sixteenth, and an early hit would lose its front.
                const late = (piece === "kick" ? 0.002 : i % 4 === 0 ? 0.004 : 0.011) * rand();
                lay({
                    into: dry,
                    sound,
                    at: (bar * 16 + i) * step + late,
                    level: mic.level * velocity ** 1.35,
                    pan: mic.pan,
                });
            }
        }
    }

    const wet = await hall(dry, { decay: 0.42, size: 0.12, damp: 0.45, predelay: 4, highpass: 140 });

    for (let n = 0; n < dry.left.length; n++) {
        dry.left[n] += wet.left[n] * source.room * 1.6;
        dry.right[n] += wet.right[n] * source.room * 1.6;
    }

    const tape = loop(dry, length);
    const { grit } = source;
    await applyChain(tape, [
        { kind: "filter", type: "highpass", cutoff: 42 },
        { kind: "compressor", threshold: -16, ratio: 5, attack: 7, release: 75, makeup: 5, mix: 0.7 },
        { kind: "drive", amount: 3 + 11 * grit, shape: "tube" },
        {
            kind: "eq",
            bands: [
                { type: "peak", frequency: 118, gain: 4, q: 1 },
                { type: "peak", frequency: 3400, gain: 2.5, q: 0.8 },
            ],
        },
        { kind: "filter", type: "lowpass", cutoff: 19000 - 9500 * grit },
        { kind: "clip", over: 2 + 2 * grit },
    ]);

    // Dust in the groove of the record: a hiss, and a crackle a few times a second.
    const hiss = gain(-62 + 16 * grit);
    let click = 0;

    for (let n = 0; n < length; n++) {
        click = rand() < 9 / RATE ? (rand() - 0.5) * 24 : click * 0.72;
        tape.left[n] += (rand() - 0.5 + click) * hiss;
        tape.right[n] += (rand() - 0.5 + click * 0.8) * hiss;
    }

    let peak = 0;
    each(tape, (channel) => {
        for (const sample of channel) {
            peak = Math.max(peak, Math.abs(sample));
        }
    });
    scale(tape, 0.95 / (peak || 1));
    return tape;
}
