import { gain, hash, RATE, random, type Stereo, Svf, stereo } from "./dsp";
import { each, scale } from "./effects";
import { shapeOversampled } from "./oversample";
import type { DrumSource, Note } from "./types";

const TAU = Math.PI * 2;
/** Loudness steps that sound different, and takes per step, so a fast hat never repeats the same recording. */
const ZONES = 4;
const TAKES = 5;

/** What one hit is asked for. A voice reads these and answers a sound of any level; the caller evens the level. */
export interface Hit {
    /** 0 to 1. */
    velocity: number;
    /** Frequency factor. */
    tune: number;
    /** Length factor. */
    decay: number;
    /** -1 to 1. */
    bright: number;
    snap: number;
    rand: () => number;
}

const between = (hit: Hit, low: number, high: number) => low + (high - low) * hit.rand();
/** A soft hit has far less of what a stick adds. */
const force = (hit: Hit, power = 1) => hit.velocity ** power;
const lift = (hit: Hit, octaves = 1) => 2 ** ((hit.bright + (hit.velocity - 1) * 0.55) * octaves);

/** Seconds of sound a hit gets, so a tail always has room to die. */
function canvas(seconds: number): Stereo {
    return stereo(Math.ceil(seconds * RATE));
}

/**
 * A skin that is hit: a sine whose pitch falls in two steps. The fast one is the knock of the beater, the slow one is
 * the skin that comes to rest.
 */
function thump(
    out: Stereo,
    options: {
        rest: number;
        knock: number;
        knockTime: number;
        tick?: number;
        hold: number;
        decay: number;
        level: number;
    }
): void {
    let phase = 0;

    for (let n = 0; n < out.left.length; n++) {
        const t = n / RATE;
        const f =
            options.rest +
            (options.knock - options.rest) * Math.exp(-t / options.knockTime) +
            (options.tick ?? 0) * Math.exp(-t / 0.0028);
        phase += f / RATE;
        const level = options.level * (t < options.hold ? 1 : Math.exp((-4.6 * (t - options.hold)) / options.decay));

        if (t > options.hold && level < 1e-5) {
            break;
        }

        const sample = Math.sin(TAU * phase) * level * Math.min(1, n / 12);
        out.left[n] += sample;
        out.right[n] += sample;
    }
}

/** Damped tones: a shell, a rim, a skin with its overtones. `bend` is the pitch it starts above, in octaves. */
function modes(
    out: Stereo,
    options: {
        base: number;
        ratios: number[];
        levels: number[];
        /** Seconds of the first mode. Higher ones die sooner. */
        decay: number;
        loss?: number;
        bend?: number;
        bendTime?: number;
        level: number;
        rand: () => number;
        spread?: number;
    }
): void {
    options.ratios.forEach((ratio, i) => {
        const decay = options.decay / ratio ** (options.loss ?? 0.7);
        const pan = (options.rand() - 0.5) * (options.spread ?? 0.2);
        const level = options.level * options.levels[i % options.levels.length] * (0.85 + 0.3 * options.rand());
        const base = options.base * ratio * (1 + (options.rand() - 0.5) * 0.012);
        let phase = options.rand() * 0.1;
        const total = Math.min(out.left.length, Math.ceil(decay * 1.6 * RATE));

        for (let n = 0; n < total; n++) {
            const t = n / RATE;
            phase += (base * 2 ** ((options.bend ?? 0) * Math.exp(-t / (options.bendTime ?? 0.02)))) / RATE;
            const sample = Math.sin(TAU * phase) * level * Math.exp((-4.6 * t) / decay) * Math.min(1, n / 10);
            out.left[n] += sample * (1 - pan);
            out.right[n] += sample * (1 + pan);
        }
    });
}

/** Filtered noise with a curve: snare wires, breath of a cymbal, the slap of a clap. */
function rush(
    out: Stereo,
    options: {
        low: number;
        high: number;
        attack?: number;
        decay: number;
        level: number;
        width?: number;
        at?: number;
        /** Share of the level that dies ten times faster. */
        burst?: number;
        rand: () => number;
    }
): void {
    const filters = [0, 1].map(() => {
        const pair = { high: new Svf(), low: new Svf() };
        pair.high.set(options.low, Math.SQRT1_2);
        pair.low.set(Math.min(20000, options.high), Math.SQRT1_2);
        return pair;
    });
    const start = Math.round((options.at ?? 0) * RATE);
    const attack = Math.max(1, (options.attack ?? 0.0004) * RATE);
    const width = options.width ?? 0.35;
    const burst = options.burst ?? 0;
    const total = Math.min(out.left.length - start, Math.ceil((options.decay * 1.7 + (options.attack ?? 0)) * RATE));
    // A filter keeps only a slice of the noise. This brings the slice to about the level of a tone.
    const makeup = 2.8;

    for (let n = 0; n < total; n++) {
        const t = Math.max(0, n - attack) / RATE;
        const body = Math.exp((-4.6 * t) / options.decay);
        const level =
            makeup *
            options.level *
            Math.min(1, n / attack) *
            (body * (1 - burst) + burst * Math.exp((-46 * t) / options.decay));
        const shared = options.rand() * 2 - 1;
        const sides = [
            shared * (1 - width) + (options.rand() * 2 - 1) * width,
            shared * (1 - width) + (options.rand() * 2 - 1) * width,
        ];
        filters.forEach((pair, side) => {
            pair.high.tick(sides[side]);
            pair.low.tick(pair.high.high);
            out[side === 0 ? "left" : "right"][start + n] += pair.low.low * level;
        });
    }
}

/**
 * A sheet of metal: many tones at ratios with no pattern, each with its own length. The high ones bloom a moment
 * after the stick and die first, which is what makes noise sound like a cymbal.
 */
function metal(
    out: Stereo,
    options: {
        count: number;
        low: number;
        high: number;
        decay: number;
        level: number;
        /** Seconds until the high tones are at their loudest. */
        bloom?: number;
        /** dB per octave over the lowest tone. */
        tilt?: number;
        width?: number;
        /** Fixes the ratios: the same cymbal, hit again. */
        cymbal: number;
        rand: () => number;
    }
): void {
    const shape = random(options.cymbal);
    const octaves = Math.log2(options.high / options.low);

    for (let i = 0; i < options.count; i++) {
        const place = shape() ** 0.8;
        const f = options.low * 2 ** (place * octaves);
        const decay = options.decay * (0.35 + 1.1 * shape()) * (1.25 - 0.75 * place);
        const level =
            ((options.level * gain((options.tilt ?? 0) * place * octaves) * (0.4 + shape())) /
                Math.sqrt(options.count)) *
            (0.7 + 0.6 * options.rand());
        const pan = (shape() - 0.5) * (options.width ?? 0.8);
        const w = (TAU * Math.min(f, 20500)) / RATE;
        const r = Math.exp(-4.6 / (decay * RATE));
        const rise = options.bloom ? Math.exp(-1 / (options.bloom * place * RATE + 1)) : 0;
        const turn = options.rand() * TAU;
        const a = 2 * r * Math.cos(w);
        const b = -r * r;
        let y1 = Math.sin(turn - w) / r;
        let y2 = Math.sin(turn - 2 * w) / (r * r);
        let late = 1;
        const total = Math.min(out.left.length, Math.ceil(decay * 1.6 * RATE));

        for (let n = 0; n < total; n++) {
            const y = a * y1 + b * y2;
            y2 = y1;
            y1 = y;
            late *= rise;
            const sample = y * level * (1 - late);
            out.left[n] += sample * (1 - pan);
            out.right[n] += sample * (1 + pan);
        }
    }
}

function press(out: Stereo, drive: number): Stereo {
    const amount = gain(drive);
    let peak = 0;
    each(out, (channel) => {
        for (let n = 0; n < channel.length; n++) {
            peak = Math.max(peak, Math.abs(channel[n]));
        }
    });

    if (peak > 0) {
        scale(out, amount / peak);
        each(out, (channel) => shapeOversampled(channel, Math.tanh));
    }

    return out;
}

const SKIN = [1, 1.593, 2.135, 2.295, 2.653, 2.917, 3.155, 3.5];

type Voice = (hit: Hit) => Stereo;

function kick(options: {
    rest: number;
    knock: number;
    body: number;
    click: number;
    drive: number;
    tail: number;
}): Voice {
    return (hit) => {
        const out = canvas(options.body * hit.decay * 2.2 + 0.15);
        const { tune } = hit;
        thump(out, {
            rest: options.rest * tune,
            knock: options.knock * tune * (0.8 + 0.25 * force(hit)),
            knockTime: 0.024 * between(hit, 0.94, 1.06),
            tick: 2600 * hit.snap * force(hit, 1.5) * lift(hit, 0.4),
            hold: options.tail * hit.decay,
            decay: options.body * hit.decay,
            level: 1,
        });
        thump(out, {
            rest: options.rest * 2.02 * tune,
            knock: options.knock * 1.7 * tune,
            knockTime: 0.012,
            hold: 0.01,
            decay: 0.085 * hit.decay,
            level: 0.34,
        });
        rush(out, {
            low: 2200 * lift(hit, 0.5),
            high: 12000 * lift(hit),
            decay: 0.02,
            level: options.click * 1.1 * hit.snap * force(hit, 1.6),
            width: 0.15,
            rand: hit.rand,
        });
        modes(out, {
            base: 1650 * lift(hit, 0.3),
            ratios: [1, 1.71, 2.6],
            levels: [1, 0.7, 0.4],
            decay: 0.014,
            level: options.click * 1.3 * hit.snap * force(hit),
            rand: hit.rand,
        });
        return press(out, options.drive);
    };
}

function snare(options: {
    pitch: number;
    body: number;
    crack: number;
    wires: number;
    wireDecay: number;
    low: number;
    high: number;
    ring: number;
    drive: number;
}): Voice {
    return (hit) => {
        const { tune, rand } = hit;
        const out = canvas(Math.max(options.body, options.wireDecay) * hit.decay * 2.2 + 0.1);
        thump(out, {
            rest: options.pitch * tune,
            knock: options.pitch * 1.9 * tune,
            knockTime: 0.011,
            tick: 1800 * hit.snap * force(hit, 1.5),
            hold: 0.012,
            decay: options.body * hit.decay,
            level: 0.95,
        });
        modes(out, {
            base: options.pitch * 1.62 * tune,
            ratios: SKIN,
            levels: [0.8, 0.5, 0.6, 0.35, 0.3, 0.2, 0.22, 0.15],
            decay: options.body * 0.75 * hit.decay,
            bend: 0.22,
            level: 0.34 * (0.5 + 0.5 * force(hit)),
            rand,
        });
        // The stick on the rim: a short knock between 800 Hz and 3 kHz. It is what a small speaker plays.
        modes(out, {
            base: 870 * lift(hit, 0.35) * tune ** 0.4,
            ratios: [1, 1.47, 2.09, 2.76, 3.61],
            levels: [1, 0.85, 0.7, 0.45, 0.3],
            decay: 0.03 + 0.05 * options.ring,
            loss: 0.5,
            level: options.crack * 0.42 * hit.snap * force(hit, 1.3),
            rand,
        });

        if (options.ring > 0) {
            modes(out, {
                base: options.pitch * 2.31 * tune,
                ratios: [1, 1.38, 1.91],
                levels: [1, 0.6, 0.4],
                decay: 0.42 * options.ring * hit.decay,
                level: 0.22 * options.ring,
                rand,
            });
        }

        rush(out, {
            low: options.low * lift(hit, 0.5),
            high: options.high * lift(hit),
            attack: 0.0012,
            decay: options.wireDecay * hit.decay * (0.7 + 0.3 * force(hit)),
            level: options.wires * force(hit, 0.6),
            burst: 0.45,
            width: 0.4,
            rand,
        });
        rush(out, {
            low: 6800,
            high: 19000,
            decay: options.wireDecay * 0.6 * hit.decay,
            level: options.wires * 0.75 * force(hit, 1.6) * 2 ** hit.bright,
            burst: 0.6,
            width: 0.6,
            rand,
        });
        return press(out, options.drive);
    };
}

function hat(options: { decay: number; low: number; stick: number; cymbal: number; bloom?: number }): Voice {
    return (hit) => {
        const decay = options.decay * hit.decay * (0.75 + 0.35 * force(hit)) * between(hit, 0.9, 1.12);
        const out = canvas(decay * 2 + 0.03);
        metal(out, {
            count: 90,
            low: options.low * hit.tune * lift(hit, 0.35),
            high: 19000,
            decay,
            level: 1,
            tilt: -0.6,
            bloom: options.bloom,
            width: 0.5,
            cymbal: options.cymbal,
            rand: hit.rand,
        });
        rush(out, {
            low: 6200 * lift(hit, 0.4),
            high: 19500,
            decay: decay * 0.8,
            level: 0.42,
            burst: 0.5,
            width: 0.5,
            rand: hit.rand,
        });
        // The edges of the two cymbals: a trace of body under the shimmer.
        metal(out, {
            count: 24,
            low: options.low * 0.45,
            high: options.low,
            decay: decay * 0.7,
            level: 0.3,
            width: 0.3,
            cymbal: options.cymbal + 1,
            rand: hit.rand,
        });
        modes(out, {
            base: 3300 * between(hit, 0.95, 1.05),
            ratios: [1, 1.57, 2.23],
            levels: [1, 0.8, 0.6],
            decay: 0.012,
            level: options.stick * hit.snap * force(hit, 1.4),
            rand: hit.rand,
        });
        return out;
    };
}

function cymbal(options: {
    decay: number;
    low: number;
    bloom: number;
    count: number;
    ping: number;
    cymbal: number;
}): Voice {
    return (hit) => {
        const decay = options.decay * hit.decay;
        const out = canvas(decay * 1.9);
        metal(out, {
            count: options.count,
            low: options.low * hit.tune,
            high: 17500 * lift(hit, 0.3),
            decay,
            level: 1,
            tilt: -1.4 + hit.bright * 1.5,
            bloom: options.bloom,
            width: 1,
            cymbal: options.cymbal,
            rand: hit.rand,
        });
        rush(out, {
            low: 4200,
            high: 18000,
            attack: options.bloom * 0.6,
            decay: decay * 0.5,
            level: 0.09,
            width: 0.9,
            rand: hit.rand,
        });

        if (options.ping > 0) {
            modes(out, {
                base: 2850 * hit.tune * between(hit, 0.99, 1.01),
                ratios: [1, 1.342, 1.83, 2.41, 3.17],
                levels: [1, 0.8, 0.65, 0.5, 0.35],
                decay: 0.26,
                loss: 0.6,
                level: options.ping * hit.snap * force(hit),
                rand: hit.rand,
                spread: 0.5,
            });
        }

        return out;
    };
}

const clap: Voice = (hit) => {
    const out = canvas(0.42 * hit.decay + 0.1);
    let at = 0;

    // Several hands, never quite together.
    for (let i = 0; i < 4; i++) {
        rush(out, {
            low: 750 * lift(hit, 0.4),
            high: 6500 * lift(hit, 0.6),
            decay: i === 3 ? 0.19 * hit.decay : 0.02,
            level: 0.75 + 0.1 * i,
            width: 0.85,
            burst: i === 3 ? 0.4 : 0,
            at,
            rand: hit.rand,
        });
        modes(out, {
            base: 1080 * hit.tune * between(hit, 0.93, 1.07),
            ratios: [1, 1.37],
            levels: [1, 0.6],
            decay: 0.012,
            level: 0.18,
            rand: hit.rand,
            spread: 1,
        });
        at += between(hit, 0.008, 0.013);
    }

    return press(out, 3);
};

function skin(options: { pitch: number; decay: number; slap: number; bend: number }): Voice {
    return (hit) => {
        const out = canvas(options.decay * hit.decay * 1.8 + 0.05);
        modes(out, {
            base: options.pitch * hit.tune,
            ratios: SKIN.slice(0, 6),
            levels: [1, 0.42, 0.26, 0.2, 0.12, 0.08],
            decay: options.decay * hit.decay,
            loss: 1.1,
            bend: options.bend * (0.5 + 0.5 * force(hit)),
            bendTime: 0.045,
            level: 1,
            rand: hit.rand,
        });
        rush(out, {
            low: 900 * lift(hit, 0.6),
            high: 7000 * lift(hit),
            decay: 0.022,
            level: options.slap * hit.snap * force(hit, 1.4),
            rand: hit.rand,
        });
        return press(out, 2);
    };
}

const rim: Voice = (hit) => {
    const out = canvas(0.16);
    modes(out, {
        base: 510 * hit.tune,
        ratios: [1, 3.31, 4.12, 5.27, 7.1],
        levels: [0.8, 1, 0.7, 0.5, 0.3],
        decay: 0.055 * hit.decay,
        loss: 0.4,
        level: 1,
        rand: hit.rand,
    });
    rush(out, { low: 2500, high: 12000, decay: 0.008, level: 0.7 * hit.snap, rand: hit.rand });
    return press(out, 3);
};

const shaker: Voice = (hit) => {
    const out = canvas(0.2 * hit.decay + 0.05);
    const attack = between(hit, 0.012, 0.024);
    rush(out, { low: 5200 * lift(hit, 0.4), high: 15000, attack, decay: 0.05 * hit.decay, level: 1, rand: hit.rand });
    rush(out, { low: 8500, high: 18000, attack: 0.003, decay: 0.02, at: attack, level: 0.5, rand: hit.rand });
    return out;
};

const tambourine: Voice = (hit) => {
    const out = canvas(0.32 * hit.decay + 0.05);

    for (let i = 0; i < 5; i++) {
        const jingle = canvas(0.3 * hit.decay);
        metal(jingle, {
            count: 14,
            low: 5400 * hit.tune,
            high: 15500,
            decay: 0.13 * hit.decay,
            level: 1 - i * 0.14,
            width: 1.2,
            cymbal: 900 + i,
            rand: hit.rand,
        });
        const at = Math.round(i * between(hit, 0.004, 0.011) * RATE);

        for (let n = 0; n < jingle.left.length && at + n < out.left.length; n++) {
            out.left[at + n] += jingle.left[n];
            out.right[at + n] += jingle.right[n];
        }
    }

    return out;
};

const cowbell: Voice = (hit) => {
    const out = canvas(0.42 * hit.decay + 0.05);
    modes(out, {
        base: 562 * hit.tune,
        ratios: [1, 1.504, 3.02, 4.49, 5.1],
        levels: [1, 0.9, 0.45, 0.3, 0.2],
        decay: 0.3 * hit.decay,
        loss: 0.5,
        level: 1,
        rand: hit.rand,
    });
    return press(out, 7);
};

/** A short synthetic noise that no drum makes: a random FM blip. Every take is another one. */
const glitch: Voice = (hit) => {
    const out = canvas(0.12 * hit.decay + 0.02);
    const base = 300 * 2 ** (hit.rand() * 4) * hit.tune;
    const ratio = 0.5 + hit.rand() * 6;
    const index = 1 + hit.rand() * 9;
    const fall = hit.rand() * 5 - 1.5;
    const decay = between(hit, 0.015, 0.07) * hit.decay;
    const pan = hit.rand() * 1.4 - 0.7;
    let phase = 0;

    for (let n = 0; n < out.left.length; n++) {
        const t = n / RATE;
        phase += (base * 2 ** (fall * (t / decay))) / RATE;
        const level = Math.exp((-4.6 * t) / decay) * Math.min(1, n / 20);
        const sample = Math.sin(TAU * phase + index * level * Math.sin(TAU * phase * ratio)) * level;
        out.left[n] = sample * (1 - pan);
        out.right[n] = sample * (1 + pan);
    }

    return press(out, 4);
};

/** A falling electric chirp, the arcade sound of jump-up. */
const zap: Voice = (hit) => {
    const out = canvas(0.3 * hit.decay + 0.02);
    thump(out, {
        rest: 90 * hit.tune,
        knock: 5200 * hit.tune * lift(hit, 0.5),
        knockTime: 0.03 * hit.decay,
        hold: 0.05 * hit.decay,
        decay: 0.12 * hit.decay,
        level: 1,
    });
    return press(out, 9);
};

/** Every drum here is a formula. The name before the dot is the drum, the one after it is its character. */
export const DRUM_VOICES = {
    "kick.punch": kick({ rest: 49, knock: 205, body: 0.17, tail: 0.055, click: 0.5, drive: 6 }),
    "kick.deep": kick({ rest: 43, knock: 150, body: 0.34, tail: 0.09, click: 0.3, drive: 4 }),
    "kick.knock": kick({ rest: 58, knock: 290, body: 0.11, tail: 0.04, click: 0.8, drive: 9 }),
    "kick.dusty": kick({ rest: 66, knock: 128, body: 0.13, tail: 0.012, click: 0.34, drive: 3 }),
    "snare.crack": snare({
        pitch: 198,
        body: 0.17,
        crack: 1.5,
        wires: 0.95,
        wireDecay: 0.27,
        low: 1900,
        high: 11500,
        ring: 0,
        drive: 7,
    }),
    "snare.fat": snare({
        pitch: 176,
        body: 0.24,
        crack: 1.1,
        wires: 0.8,
        wireDecay: 0.36,
        low: 1300,
        high: 9500,
        ring: 0.12,
        drive: 8,
    }),
    "snare.dusty": snare({
        pitch: 226,
        body: 0.14,
        crack: 1.2,
        wires: 0.85,
        wireDecay: 0.23,
        low: 1500,
        high: 7600,
        ring: 0.35,
        drive: 4,
    }),
    "snare.ring": snare({
        pitch: 262,
        body: 0.15,
        crack: 1.4,
        wires: 0.6,
        wireDecay: 0.2,
        low: 2200,
        high: 10500,
        ring: 0.85,
        drive: 5,
    }),
    "snare.ghost": snare({
        pitch: 212,
        body: 0.07,
        crack: 0.5,
        wires: 0.9,
        wireDecay: 0.12,
        low: 1700,
        high: 7000,
        ring: 0.1,
        drive: 1,
    }),
    rim,
    clap,
    "hat.closed": hat({ decay: 0.055, low: 5200, stick: 0.35, cymbal: 41 }),
    "hat.tight": hat({ decay: 0.032, low: 6800, stick: 0.2, cymbal: 57 }),
    "hat.dusty": hat({ decay: 0.075, low: 3900, stick: 0.5, cymbal: 23 }),
    "hat.open": hat({ decay: 0.42, low: 4600, stick: 0.3, cymbal: 41, bloom: 0.004 }),
    ride: cymbal({ decay: 1.15, low: 2300, bloom: 0.012, count: 150, ping: 0.75, cymbal: 311 }),
    crash: cymbal({ decay: 2.5, low: 700, bloom: 0.05, count: 300, ping: 0, cymbal: 77 }),
    splash: cymbal({ decay: 0.9, low: 1500, bloom: 0.014, count: 180, ping: 0, cymbal: 131 }),
    "tom.low": skin({ pitch: 86, decay: 0.5, slap: 0.35, bend: 0.35 }),
    "tom.high": skin({ pitch: 152, decay: 0.36, slap: 0.4, bend: 0.32 }),
    conga: skin({ pitch: 208, decay: 0.26, slap: 0.7, bend: 0.1 }),
    bongo: skin({ pitch: 372, decay: 0.13, slap: 0.8, bend: 0.08 }),
    shaker,
    tambourine,
    cowbell,
    glitch,
    zap,
} satisfies Record<string, Voice>;

export type DrumVoice = keyof typeof DRUM_VOICES;
export const DRUM_NAMES = Object.keys(DRUM_VOICES) as DrumVoice[];

export function drumVoice(name: string): Voice {
    const key = DRUM_NAMES.find((voice) => voice === name);

    if (!key) {
        throw new Error(`Unknown drum ${name}; choose ${DRUM_NAMES.join(", ")}`);
    }

    return DRUM_VOICES[key];
}

/** One hit at a peak of 1. */
export function strike(name: string, hit: Partial<Hit> & { rand: () => number }): Stereo {
    const out = drumVoice(name)({ velocity: 1, tune: 1, decay: 1, bright: 0, snap: 1, ...hit });
    let peak = 0;
    each(out, (channel) => {
        for (let n = 0; n < channel.length; n++) {
            peak = Math.max(peak, Math.abs(channel[n]));
        }
    });

    if (peak > 0) {
        scale(out, 1 / peak);
    }

    return out;
}

/** Add a sound into a buffer, at a speed and a level. */
export function lay(options: {
    into: Stereo;
    sound: Stereo;
    at: number;
    level: number;
    pan?: number;
    speed?: number;
    reverse?: boolean;
}): void {
    const { into, sound } = options;
    const speed = options.speed ?? 1;
    const count = Math.floor((sound.left.length - 1) / speed);
    const start = Math.round(options.at * RATE) - (options.reverse ? count : 0);
    const left = options.level * Math.min(1, 1 - (options.pan ?? 0));
    const right = options.level * Math.min(1, 1 + (options.pan ?? 0));

    for (let n = Math.max(0, -start); n < count && start + n < into.left.length; n++) {
        const position = (options.reverse ? count - 1 - n : n) * speed;
        const index = Math.floor(position);
        const mix = position - index;
        into.left[start + n] += (sound.left[index] + (sound.left[index + 1] - sound.left[index]) * mix) * left;
        into.right[start + n] += (sound.right[index] + (sound.right[index + 1] - sound.right[index]) * mix) * right;
    }
}

/**
 * Play a drum part. A hit picks the take of its loudness zone, never the one before it, so the part sounds played and
 * a render still repeats sample for sample.
 */
export function playDrum(options: { source: DrumSource; notes: Note[]; samples: number; seed: number }): Stereo {
    const { source } = options;
    const out = stereo(options.samples);
    const takes = new Map<number, Stereo>();
    const choose = random(options.seed);
    let last = -1;

    for (const note of options.notes) {
        const zone = Math.min(ZONES - 1, Math.floor((note.velocity / 128) * ZONES));
        let take = Math.floor(choose() * TAKES);
        take = take === last ? (take + 1) % TAKES : take;
        last = take;
        const key = zone * TAKES + take;
        let sound = takes.get(key);

        if (!sound) {
            const rand = random(hash(source.voice) + options.seed + key * 7919);
            const drift = () => 1 + (rand() - 0.5) * 0.12 * source.vary;
            sound = strike(source.voice, {
                velocity: (zone + 1) / ZONES,
                tune: 2 ** (source.tune / 12) * (1 + (rand() - 0.5) * 0.03 * source.vary),
                decay: source.decay * drift(),
                bright: Math.max(-1, Math.min(1, source.bright + (rand() - 0.5) * 0.5 * source.vary)),
                snap: source.snap * drift(),
                rand,
            });
            takes.set(key, sound);
        }

        lay({
            into: out,
            sound,
            at: source.reverse ? note.at + note.duration : note.at,
            level: (note.velocity / 127) ** 1.5 * (1 + (choose() - 0.5) * 0.12 * source.vary),
            speed: source.root === undefined ? 1 : 2 ** ((note.midi - source.root) / 12),
            reverse: source.reverse,
        });
    }

    return out;
}
