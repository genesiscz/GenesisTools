import { Crossover, type Curve, gain, RATE, type Stereo, Svf, stereo } from "./dsp";
import { compress, crush, delay, each, equalize, filterPass, saturate, scale, widen } from "./effects";
import { hall } from "./hall";
import { loudness } from "./loudness";
import { musicCheckpoint } from "./process";
import { softClip } from "./space";
import type { Device, Trim } from "./types";

const TAU = Math.PI * 2;
/** Samples between two reads of a moving parameter. */
const CONTROL = 16;

type Kind = Device["kind"];
type DeviceOf<K extends Kind> = Extract<Device, { kind: K }>;
type Movement = NonNullable<DeviceOf<"filter">["lfo"]>;

function movement(options: Movement, seconds: number): number {
    const phase = (seconds * options.rate) % 1;

    switch (options.shape) {
        case "triangle":
            return options.depth * (1 - 4 * Math.abs(phase - 0.5));
        case "saw":
            return options.depth * (1 - 2 * phase);
        case "square":
            return options.depth * (phase < 0.5 ? 1 : -1);
        default:
            return options.depth * Math.sin(TAU * phase);
    }
}

/** The mean level of the parts that sound: silence between notes does not count. */
function activeLevel(buffer: Stereo): number {
    const block = 2400;
    const powers: number[] = [];

    for (let start = 0; start < buffer.left.length; start += block) {
        const end = Math.min(buffer.left.length, start + block);
        let sum = 0;

        for (let n = start; n < end; n++) {
            sum += buffer.left[n] ** 2 + buffer.right[n] ** 2;
        }

        powers.push(sum / 2 / (end - start));
    }

    const floor = Math.max(...powers) * 1e-3;
    const loud = powers.filter((power) => power > floor);
    return Math.sqrt(loud.reduce((sum, power) => sum + power, 0) / Math.max(1, loud.length));
}

export function peakOf(buffer: Stereo): number {
    let peak = 0;
    each(buffer, (channel) => {
        for (let n = 0; n < channel.length; n++) {
            peak = Math.max(peak, Math.abs(channel[n]));
        }
    });
    return peak;
}

function sweepFilter(buffer: Stereo, device: DeviceOf<"filter">): void {
    const attack = 1 - Math.exp(-1 / (0.004 * RATE));
    const release = 1 - Math.exp(-1 / (0.09 * RATE));
    const reference = device.follow ? peakOf(buffer) || 1 : 1;
    const filters = [new Svf(), new Svf()];
    let level = 0;

    for (let n = 0; n < buffer.left.length; n++) {
        if (device.follow) {
            const now = Math.max(Math.abs(buffer.left[n]), Math.abs(buffer.right[n])) / reference;
            level += (now - level) * (now > level ? attack : release);
        }

        if (n % CONTROL === 0) {
            const octaves = (device.lfo ? movement(device.lfo, n / RATE) : 0) + level * (device.follow ?? 0);
            filters[0].set(device.cutoff * 2 ** octaves, device.q ?? Math.SQRT1_2);
            filters[1].set(device.cutoff * 2 ** octaves, device.q ?? Math.SQRT1_2);
        }

        filters[0].tick(buffer.left[n]);
        filters[1].tick(buffer.right[n]);
        buffer.left[n] = pick(filters[0], device.type);
        buffer.right[n] = pick(filters[1], device.type);
    }
}

function pick(filter: Svf, type: DeviceOf<"filter">["type"]): number {
    switch (type) {
        case "lowpass":
            return filter.low;
        case "highpass":
            return filter.high;
        case "bandpass":
            return filter.band;
        case "notch":
            return filter.low + filter.high;
    }
}

/** One band of the multiband device: a level follower and a gain that pulls the band to its own mean level. */
class Leveller {
    private power = 0;
    private readonly attack: number;
    private readonly release: number;

    constructor(attackMs: number, releaseMs: number) {
        this.attack = 1 - Math.exp(-1 / ((attackMs / 1000) * RATE));
        this.release = 1 - Math.exp(-1 / ((releaseMs / 1000) * RATE));
    }

    /** Gain in dB for a frame of this power, against a reference level in dB. */
    tick(power: number, reference: number): number {
        this.power += (power - this.power) * (power > this.power ? this.attack : this.release);
        const over = 10 * Math.log10(this.power + 1e-12) - reference;

        if (over > 0) {
            return -over * 0.75;
        }

        // Quiet detail comes up by at most 15 dB, and what lies 45 dB down is noise or silence and stays there.
        return over < -45 ? 0 : Math.min(15, -over * 0.6) * Math.min(1, (over + 45) / 12);
    }
}

function multiband(buffer: Stereo, device: DeviceOf<"ott">): void {
    const total = buffer.left.length;
    // The buffer itself holds the high band. The loop reads each sample before it writes there.
    const bands = [stereo(total), stereo(total), buffer];

    for (const side of ["left", "right"] as const) {
        const split = new Crossover(120);
        const upper = new Crossover(2500);
        // The low band passes the upper split too, so the three bands stay in phase and sum to flat.
        const align = new Crossover(2500);

        for (let n = 0; n < total; n++) {
            split.tick(buffer[side][n]);
            upper.tick(split.high);
            align.tick(split.low);
            bands[0][side][n] = align.low + align.high;
            bands[1][side][n] = upper.low;
            bands[2][side][n] = upper.high;
        }
    }

    const tilt = [device.low ?? 0, device.mid ?? 0, device.high ?? 0];
    const times: [number, number][] = [
        [12, 160],
        [6, 90],
        [3, 60],
    ];

    for (const index of [2, 1, 0]) {
        const band = bands[index];
        const reference = 20 * Math.log10(activeLevel(band) + 1e-9);
        const leveller = new Leveller(...times[index]);
        let factor = 1;

        for (let n = 0; n < total; n++) {
            const move = leveller.tick((band.left[n] ** 2 + band.right[n] ** 2) / 2, reference);

            if (n % CONTROL === 0) {
                factor = gain(move * device.depth + tilt[index]);
            }

            if (band === buffer) {
                buffer.left[n] *= factor;
                buffer.right[n] *= factor;
            } else {
                buffer.left[n] += band.left[n] * factor;
                buffer.right[n] += band.right[n] * factor;
            }
        }
    }
}

function shapeTransients(buffer: Stereo, device: DeviceOf<"transient">): void {
    const coef = (ms: number) => 1 - Math.exp(-1 / ((ms / 1000) * RATE));
    const [fastUp, slowUp, down, longDown] = [coef(0.6), coef(22), coef(45), coef(260)];
    const floor = (peakOf(buffer) || 1) * 1e-3;
    let fast = 0;
    let slow = 0;
    let long = 0;
    let factor = 1;

    for (let n = 0; n < buffer.left.length; n++) {
        const now = Math.max(Math.abs(buffer.left[n]), Math.abs(buffer.right[n]));
        fast += (now - fast) * (now > fast ? fastUp : down);
        slow += (now - slow) * (now > slow ? slowUp : down);
        long += (now - long) * (now > long ? fastUp : longDown);
        const hit = Math.min(1, Math.max(0, (20 * Math.log10((fast + floor) / (slow + floor))) / 12));
        const tail = Math.min(1, Math.max(0, (20 * Math.log10((long + floor) / (fast + floor))) / 12));
        const wanted = gain(device.attack * hit + (device.sustain ?? 0) * tail);
        factor += (wanted - factor) * 0.08;
        buffer.left[n] *= factor;
        buffer.right[n] *= factor;
    }
}

function phase(buffer: Stereo, device: DeviceOf<"phaser">): void {
    const stages = device.stages ?? 6;
    const mix = device.mix ?? 0.5;
    [buffer.left, buffer.right].forEach((channel, side) => {
        const states = new Float64Array(stages);
        let last = 0;
        let coefficient = 0;

        for (let n = 0; n < channel.length; n++) {
            if (n % CONTROL === 0) {
                const swing = Math.sin(TAU * ((n / RATE) * device.rate + side * 0.22));
                const f = Math.min(18000, (device.centre ?? 900) * 2 ** (swing * device.depth));
                const tan = Math.tan((Math.PI * f) / RATE);
                coefficient = (tan - 1) / (tan + 1);
            }

            let sample = channel[n] + last * (device.feedback ?? 0);

            for (let i = 0; i < stages; i++) {
                const out = coefficient * sample + states[i];
                states[i] = sample - coefficient * out;
                sample = out;
            }

            last = sample;
            channel[n] = channel[n] * (1 - mix) + sample * mix;
        }
    });
}

/** A line of past samples that can be read between two of them. */
class Tape {
    private readonly line: Float32Array;
    private at = 0;

    constructor(samples: number) {
        this.line = new Float32Array(Math.ceil(samples) + 4);
    }

    write(sample: number): void {
        this.at = this.at === this.line.length - 1 ? 0 : this.at + 1;
        this.line[this.at] = sample;
    }

    read(samplesAgo: number): number {
        const position = this.at - samplesAgo + this.line.length;
        const whole = Math.floor(position);
        const mix = position - whole;
        const a = this.line[whole % this.line.length];
        return a + (this.line[(whole + 1) % this.line.length] - a) * mix;
    }
}

function thicken(buffer: Stereo, device: DeviceOf<"chorus">): void {
    const heads = [
        { base: 11, rate: 1, turn: 0 },
        { base: 16, rate: 0.77, turn: 0.33 },
        { base: 21, rate: 1.31, turn: 0.66 },
    ];
    const depth = (device.depth / 1000) * RATE;
    [buffer.left, buffer.right].forEach((channel, side) => {
        const tape = new Tape((40 / 1000) * RATE + depth * 2);

        for (let n = 0; n < channel.length; n++) {
            tape.write(channel[n]);
            let wet = 0;

            for (const head of heads) {
                const swing = 1 + Math.sin(TAU * ((n / RATE) * device.rate * head.rate + head.turn + side * 0.25));
                wet += tape.read((head.base / 1000) * RATE + depth * swing);
            }

            channel[n] = channel[n] * (1 - device.mix * 0.4) + wet * 0.5 * device.mix;
        }
    });
}

function resonate(buffer: Stereo, device: DeviceOf<"comb">): void {
    const damp = 1 - 0.85 * (device.damp ?? 0.2);
    [buffer.left, buffer.right].forEach((channel, side) => {
        const deepest = Math.abs(device.lfo?.depth ?? 0);
        const tape = new Tape((RATE / device.frequency) * 2 ** deepest + 4);
        let held = 0;
        let length = RATE / device.frequency;

        for (let n = 0; n < channel.length; n++) {
            if (device.lfo && n % CONTROL === 0) {
                length = RATE / device.frequency / 2 ** movement(device.lfo, n / RATE + side * 0.02);
            }

            // One sample passes in the loop itself.
            held += (tape.read(Math.max(1, length - 1)) - held) * damp;
            tape.write(channel[n] + held * device.feedback);
            channel[n] = channel[n] * (1 - device.mix) + held * device.mix;
        }
    });
}

function ring(buffer: Stereo, device: DeviceOf<"ring">): void {
    each(buffer, (channel) => {
        for (let n = 0; n < channel.length; n++) {
            channel[n] *= 1 - device.mix + device.mix * Math.sin((TAU * ((n * device.frequency) % RATE)) / RATE);
        }
    });
}

async function insertHall(buffer: Stereo, device: DeviceOf<"hall">): Promise<void> {
    const wet = await hall(buffer, device);
    const open = device.gate ? (device.gate / 1000) * RATE : 0;
    // A hit stands out from what came just before it, so a soft hit after a rest has its tail too.
    const forget = Math.exp(-1 / RATE);
    let recent = 1e-4;
    const fade = 1 / (0.018 * RATE);
    let left = 0;
    let level = open ? 0 : 1;

    for (let n = 0; n < wet.left.length; n++) {
        if (open) {
            const now = Math.max(Math.abs(buffer.left[n]), Math.abs(buffer.right[n]));
            recent = Math.max(now, 1e-4, recent * forget);
            left = now > recent * 0.25 ? open : left - 1;
            level = left > 0 ? Math.min(1, level + fade * 8) : Math.max(0, level - fade);
        }

        buffer.left[n] += wet.left[n] * device.mix * level;
        buffer.right[n] += wet.right[n] * device.mix * level;
    }
}

function chop(buffer: Stereo, device: DeviceOf<"gate">): void {
    const glide = 1 - Math.exp(-1 / (((device.smooth ?? 3) / 1000) * RATE));
    const closed = 1 - (device.depth ?? 1);
    const step = device.step * RATE;
    let level = device.pattern[0] === "x" ? 1 : closed;

    for (let n = 0; n < buffer.left.length; n++) {
        const open = device.pattern[Math.floor(n / step) % device.pattern.length] === "x";
        level += ((open ? 1 : closed) - level) * glide;
        buffer.left[n] *= level;
        buffer.right[n] *= level;
    }
}

function wear(buffer: Stereo, device: DeviceOf<"tape">): void {
    if (device.wow > 0) {
        const depth = 0.0022 * RATE * device.wow;
        each(buffer, (channel) => {
            const tape = new Tape(depth * 3);

            for (let n = 0; n < channel.length; n++) {
                const seconds = n / RATE;
                const drift = 0.8 * Math.sin(TAU * 0.55 * seconds) + 0.15 * Math.sin(TAU * 6.3 * seconds + 1);
                tape.write(channel[n]);
                channel[n] = tape.read(depth * (1 + drift));
            }
        });
    }

    if (device.drive) {
        saturate(buffer, { amount: device.drive, shape: "tube" });
    }

    if (device.lowpass) {
        filterPass(buffer, "lowpass", device.lowpass);
    }
}

function clip(buffer: Stereo, over: number): void {
    const peak = peakOf(buffer);

    if (peak === 0) {
        return;
    }

    const ceiling = peak * gain(-over);
    scale(buffer, 1 / ceiling);
    softClip(buffer, 0.8);
    scale(buffer, peak);
}

/** What each device does to a buffer, in place. A new device is one schema member and one entry here. */
const DEVICES: { [K in Kind]: (buffer: Stereo, device: DeviceOf<K>) => void | Promise<void> } = {
    filter: sweepFilter,
    eq: (buffer, device) => {
        for (const band of device.bands) {
            equalize(buffer, band);
        }
    },
    drive: saturate,
    crush,
    compressor: compress,
    ott: multiband,
    transient: shapeTransients,
    phaser: phase,
    chorus: thicken,
    comb: resonate,
    ring,
    delay,
    hall: insertHall,
    gate: chop,
    tape: wear,
    clip: (buffer, device) => clip(buffer, device.over),
    width: (buffer, device) => widen(buffer, device.amount, device.monoBelow),
    gain: (buffer, device) => scale(buffer, gain(device.db)),
};

function runDevice<K extends Kind>(buffer: Stereo, kind: K, device: DeviceOf<K>): void | Promise<void> {
    return DEVICES[kind](buffer, device);
}

export async function applyChain(buffer: Stereo, chain: Device[]): Promise<void> {
    for (const device of chain) {
        await musicCheckpoint();
        await runDevice(buffer, device.kind, device);
    }
}

/** Bring a stem to its stated level. A silent stem stays silent. */
export function applyTrim(buffer: Stereo, trim: Trim): void {
    const now = "peak" in trim ? 20 * Math.log10(peakOf(buffer) || 1e-9) : loudness(buffer).reach;
    const wanted = "peak" in trim ? trim.peak : trim.lufs;

    if (now !== null && now > -90) {
        scale(buffer, gain(wanted - now));
    }
}

/** The level lane of a part or a bus: a fader that moves over score time. */
export function applyLevel(buffer: Stereo, level: Curve): void {
    let factor = 1;

    for (let n = 0; n < buffer.left.length; n++) {
        if (n % 32 === 0) {
            factor = gain(level.at(n / RATE));
        }

        buffer.left[n] *= factor;
        buffer.right[n] *= factor;
    }
}
