import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { clipsDir } from "./paths";

/**
 * The sound effects, made by code and never taken from a file: nobody else has a right to them. A proposal names the
 * file, and the file is written when a person accepts it. A changed sound gets a new folder, so an old edit keeps its own.
 */
const FOLDER = "v1";
const RATE = 48_000;
const TAU = 2 * Math.PI;

export const SOUND_NAMES = ["bleep", "duck", "horn", "scratch", "thud", "pop", "whoosh", "burst"] as const;
export type SoundName = (typeof SOUND_NAMES)[number];

/** Whole steps of 20 ms, so that a clip with ten bleeps does not leave ten files that differ by a hair. */
export function soundPath(name: SoundName, seconds: number): string {
    const ms = Math.max(100, Math.round((seconds * 1000) / 20) * 20);
    return join(clipsDir("sounds"), FOLDER, `${name}-${ms}.wav`);
}

/** A drum loop: a kick on every beat and a hat between two of them. */
export function drumsPath(bpm: number, beats: number): string {
    return join(clipsDir("sounds"), FOLDER, `drums-${bpm.toFixed(2)}x${beats}.wav`);
}

const wavOf = (file: string) => wavOfPcm16(pcm16([soundNamed(basename(file, ".wav"))]), RATE);

/** Whether this file is one of ours, with exactly our sound in it. Another sound can lie under the same name. */
export function isMadeSound(file: string): boolean {
    if (dirname(file) !== join(clipsDir("sounds"), FOLDER) || !existsSync(file)) {
        return false;
    }

    return Buffer.from(wavOf(file)).equals(readFileSync(file));
}

/** Writes the sounds that these operations play and that are not there yet, or not as we made them. */
export function ensureSounds(ops: readonly EditOp[]): void {
    const folder = join(clipsDir("sounds"), FOLDER);

    for (const op of ops) {
        if (op.op !== "voiceover" || !op.file || dirname(op.file) !== folder || isMadeSound(op.file)) {
            continue;
        }

        mkdirSync(folder, { recursive: true });
        const part = `${op.file}.${process.pid}.part`;
        writeFileSync(part, wavOf(op.file));
        renameSync(part, op.file);
    }
}

/** How long a sound of this file plays, from its name; a file that is none of ours counts as one second. */
export function soundSeconds(file: string | undefined): number {
    const name = basename(file ?? "", ".wav");
    const drums = /^drums-([\d.]+)x(\d+)$/.exec(name);
    const ms = Number(name.split("-")[1]);
    return drums ? (60 / Number(drums[1])) * Number(drums[2]) : ms > 0 ? ms / 1000 : 1;
}

export function soundNamed(name: string): Float32Array {
    const drums = /^drums-([\d.]+)x(\d+)$/.exec(name);

    if (drums) {
        return drumLoop(Number(drums[1]), Number(drums[2]));
    }

    const [kind, ms] = name.split("-");
    const found = SOUND_NAMES.find((item) => item === kind);

    if (!found || !(Number(ms) > 0)) {
        throw new Error(`No sound effect ${name}; there are ${SOUND_NAMES.join(", ")} and drums`);
    }

    return MAKERS[found](Number(ms) / 1000);
}

const MAKERS: Record<SoundName, (seconds: number) => Float32Array> = {
    bleep,
    duck,
    horn,
    scratch,
    thud,
    pop,
    whoosh,
    burst,
};

/** `sound` gets the time in seconds. Both ends are faded, because a wave that starts in its middle clicks. */
function render(seconds: number, sound: (at: number) => number, edgeSec = 0.006): Float32Array {
    const samples = new Float32Array(Math.round(seconds * RATE));

    for (let index = 0; index < samples.length; index++) {
        const at = index / RATE;
        samples[index] = sound(at) * Math.min(1, at / edgeSec, (seconds - at) / edgeSec);
    }

    return samples;
}

function toPeak(samples: Float32Array, peak: number): Float32Array {
    const highest = samples.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
    return samples.map((value) => (value / highest) * peak);
}

const VOICE_LEVEL = 0.2;
const LOUDEST = 0.55;

/** One loudness for every sound that covers a word: a horn and a tone with the same peak are 11 dB apart. */
function toVoiceLevel(samples: Float32Array): Float32Array {
    const level = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length) || 1;
    return samples.map((value) => LOUDEST * Math.tanh((value * VOICE_LEVEL) / level / LOUDEST));
}

/** The same noise in every run, so that one name is always one sound. */
function noise(): () => number {
    let state = 0x2f6e2b1;
    return () => {
        state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
        return state / 2 ** 31 - 1;
    };
}

/** A resonance that can move: what makes a buzz sound like a beak and noise like a needle. */
function resonance(width: number): (input: number, hz: number) => number {
    let low = 0;
    let band = 0;
    return (input, hz) => {
        const step = 2 * Math.sin(Math.PI * Math.min(0.16, hz / RATE));
        low += step * band;
        band += step * (input - low - width * band);
        return band;
    };
}

const saw = (phase: number) => 2 * (phase - Math.floor(phase)) - 1;

function bleep(seconds: number): Float32Array {
    return toVoiceLevel(render(seconds, (at) => Math.sin(TAU * 1000 * at)));
}

/** One quack takes about 0.22 s; a longer word gets several. */
function duck(seconds: number): Float32Array {
    const count = Math.max(1, Math.round(seconds / 0.22));
    const length = seconds / count;
    const nose = resonance(0.18);
    const beak = resonance(0.22);
    let phase = 0;
    return toVoiceLevel(
        render(seconds, (at) => {
            const part = (at % length) / length;
            phase += (430 - 150 * part + 40 * Math.sin(TAU * 38 * at)) / RATE;
            const loud =
                Math.min(1, part / 0.08) * (part < 0.75 ? 1 - 0.45 * part : Math.max(0, (1 - part) / 0.25) * 0.66);
            const buzz = saw(phase) * loud;
            return nose(buzz, 1150 - 250 * part) + 0.7 * beak(buzz, 2500 - 500 * part);
        })
    );
}

function horn(seconds: number): Float32Array {
    const body = resonance(0.9);
    const tones = [349.2, 440, 523.3].flatMap((hz) => [hz, hz * 1.006]);
    return toVoiceLevel(
        render(
            seconds,
            (at) => {
                const sag = 1 - 0.04 * Math.exp(-at * 30);
                return body(
                    tones.reduce((sum, hz) => sum + saw(hz * sag * at), 0),
                    1500
                );
            },
            0.012
        )
    );
}

/** The needle goes back and forth: noise and a groove tone whose pitch follows the speed of the hand. */
function scratch(seconds: number): Float32Array {
    const rough = noise();
    const needle = resonance(0.35);
    let phase = 0;
    return toVoiceLevel(
        render(seconds, (at) => {
            const part = at / seconds;
            const speed = Math.abs(Math.sin(Math.PI * (1 + 5 * part) * (1 + part))) * (1 - 0.35 * part);
            phase += (120 + 900 * speed) / RATE;
            return needle(rough() * 0.9 + 0.5 * saw(phase), 500 + 3200 * speed) * (0.1 + speed);
        })
    );
}

const HIT_PEAK = 0.55;

/** Something heavy lands. The knock above the deep tone is what a phone can play of it. */
function thud(seconds: number): Float32Array {
    const rough = noise();
    const body = resonance(0.8);
    return toPeak(
        render(
            seconds,
            (at) => {
                const deep = Math.sin(TAU * (46 * at + 2.6 * (1 - Math.exp(-at * 26)))) * Math.exp(-at * 11);
                const knock = Math.sin(TAU * (190 * at + 1.4 * (1 - Math.exp(-at * 60)))) * Math.exp(-at * 30);
                return deep + 0.7 * knock + 0.5 * body(rough(), 700) * Math.exp(-at * 45);
            },
            0.002
        ),
        HIT_PEAK
    );
}

/** A small round thing appears: a tone that jumps up and is gone. */
function pop(seconds: number): Float32Array {
    return toPeak(
        render(seconds, (at) => Math.sin(TAU * (380 * at + 1500 * at * at)) * Math.exp((-at * 5) / seconds), 0.002),
        HIT_PEAK * 0.8
    );
}

/** Air that passes by: noise that comes nearer, gets brighter and goes. */
function whoosh(seconds: number): Float32Array {
    const rough = noise();
    const air = resonance(0.5);
    return toPeak(
        render(seconds, (at) => {
            const part = at / seconds;
            const near = Math.sin(Math.PI * part ** 0.7);
            return air(rough(), 350 + 2100 * near) * near ** 2;
        }),
        HIT_PEAK * 0.8
    );
}

/** One thing becomes many: a splash with small drops after it. */
function burst(seconds: number): Float32Array {
    const rough = noise();
    const water = resonance(0.6);
    const drops = [0.05, 0.09, 0.16, 0.21, 0.29, 0.36].map((from, index) => ({
        from: from * (seconds / 0.45),
        hz: 620 + ((index * 7) % 6) * 170,
    }));
    return toPeak(
        render(
            seconds,
            (at) => {
                const splash = water(rough(), 2600 - 1900 * (at / seconds)) * Math.exp((-at * 6) / seconds);
                const small = drops.reduce((sum, { from, hz }) => {
                    const since = at - from;
                    return since > 0
                        ? sum + Math.sin(TAU * (hz * since + 2400 * since * since)) * Math.exp(-since * 48)
                        : sum;
                }, 0);
                return splash + 0.55 * small;
            },
            0.002
        ),
        HIT_PEAK
    );
}

function drumLoop(bpm: number, beats: number): Float32Array {
    const beat = 60 / bpm;
    const rough = noise();
    let before = 0;
    return toPeak(
        render(beat * beats, (at) => {
            const since = at % beat;
            const kick = Math.sin(TAU * (48 * since + 7 * (1 - Math.exp(-since * 28)))) * Math.exp(-since * 9);
            const hiss = rough();
            const bright = hiss - before;
            before = hiss;
            const off = since - beat / 2;
            const hat = off >= 0 ? bright * 0.22 * Math.exp(-off * 60) : 0;
            return kick + hat;
        }),
        0.55
    );
}
