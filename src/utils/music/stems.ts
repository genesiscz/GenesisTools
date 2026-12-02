import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { Curve, gain, hash, RATE, type Stereo, stereo } from "./dsp";
import { applyEffects } from "./effects";
import { fluidSynthArgs } from "./fluidsynth";
import { encodeMidi, MIDI_PARTS } from "./midi";
import { SYNTH_PRESETS } from "./presets";
import { musicCheckpoint, runAudio, withMusicScratch } from "./process";
import { resolveSample } from "./samples";
import { room } from "./space";
import { renderSynth } from "./synth";
import type { Note, Patch, SampleSource, Score, ScorePart } from "./types";

interface StemContext {
    score: Score;
    folder: string;
    soundfont: string;
    samples: number;
    /** Decoded sample files, so two parts that share a file decode it once. */
    files: Map<string, Stereo>;
}

/** A score that only names SoundFont programs renders in one FluidSynth pass. Anything else is mixed from stems. */
export function needsStems(score: Score): boolean {
    return (
        score.room !== undefined ||
        score.parts.length > MIDI_PARTS ||
        score.parts.some(
            (part) => part.source.kind !== "soundfont" || part.effects !== undefined || (part.lanes?.length ?? 0) > 0
        )
    );
}

export function resolvePatch(patch: string | Patch): Patch {
    if (typeof patch !== "string") {
        return patch;
    }

    const preset = Object.hasOwn(SYNTH_PRESETS, patch) ? SYNTH_PRESETS[patch] : undefined;

    if (!preset) {
        throw new Error(`Unknown synth preset ${patch}; choose ${Object.keys(SYNTH_PRESETS).join(", ")}`);
    }

    return preset;
}

/** Float WAV, the format FluidSynth writes, so one loudness pass reads either render. */
export async function writeFloatWav(file: string, buffer: Stereo): Promise<void> {
    const samples = buffer.left.length;
    const bytes = Buffer.alloc(44 + samples * 8);
    bytes.write("RIFF", 0);
    bytes.writeUInt32LE(36 + samples * 8, 4);
    bytes.write("WAVEfmt ", 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(3, 20);
    bytes.writeUInt16LE(2, 22);
    bytes.writeUInt32LE(RATE, 24);
    bytes.writeUInt32LE(RATE * 8, 28);
    bytes.writeUInt16LE(8, 32);
    bytes.writeUInt16LE(32, 34);
    bytes.write("data", 36);
    bytes.writeUInt32LE(samples * 8, 40);
    const data = new Float32Array(bytes.buffer, bytes.byteOffset + 44, samples * 2);

    for (let n = 0; n < samples; n++) {
        data[n * 2] = buffer.left[n];
        data[n * 2 + 1] = buffer.right[n];
    }

    await writeFile(file, bytes);
}

/** The longest sample file a part decodes, about 230 MB as stereo floats. */
const MAX_SAMPLE_SECONDS = 600;

/**
 * Any audio file as 48 kHz stereo floats: its whole length, or cut or padded to `samples`. With `samples`, ffmpeg
 * stops decoding there. With `maxSamples` and no `samples`, it stops one second past that and a longer file is refused.
 * The scratch file goes away on success, on failure and on cancellation.
 */
export async function readFloat(file: string, samples?: number, maxSamples?: number): Promise<Stereo> {
    const bytes = await withMusicScratch(async (folder) => {
        const raw = join(folder, "audio.f32");
        // One sample more than asked, so rounding of the duration never comes up a sample short.
        let limit: string[] = [];

        if (samples !== undefined) {
            limit = ["-t", `${(samples + 1) / RATE}`];
        } else if (maxSamples !== undefined) {
            limit = ["-t", `${maxSamples / RATE + 1}`];
        }

        await runAudio([
            "ffmpeg",
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-i",
            file,
            ...limit,
            "-f",
            "f32le",
            "-ac",
            "2",
            "-ar",
            `${RATE}`,
            raw,
        ]);
        return readFile(raw);
    });
    // Read in place: the decoded bytes may not start on a 4-byte boundary, and a copy of them doubles the memory.
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const available = Math.floor(bytes.byteLength / 8);

    if (samples === undefined && maxSamples !== undefined && available > maxSamples) {
        throw new Error(`${file} is longer than ${maxSamples / RATE} seconds; a sample file may not be`);
    }

    const out = stereo(samples ?? available);
    const frames = Math.min(out.left.length, available);

    for (let n = 0; n < frames; n++) {
        out.left[n] = data.getFloat32(n * 8, true);
        out.right[n] = data.getFloat32(n * 8 + 4, true);
    }

    return out;
}

/** FluidSynth applies the part's volume and pan itself, from the MIDI controllers. */
async function soundfontStem(part: ScorePart, index: number, context: StemContext): Promise<Stereo> {
    const { score } = context;
    const midi = join(context.folder, `stem-${index}.mid`);
    const raw = join(context.folder, `stem-${index}.wav`);
    await writeFile(
        midi,
        encodeMidi({
            key: score.key,
            title: score.title,
            bpm: score.bpm,
            seconds: score.seconds,
            end: score.end,
            parts: [{ name: part.name, source: part.source, volume: part.volume, pan: part.pan, notes: part.notes }],
        })
    );
    await runAudio(["fluidsynth", ...fluidSynthArgs({ soundfont: context.soundfont, midi, raw })]);
    return readFloat(raw, context.samples);
}

/** Play a decoded file once for each note, by the source mode. Linear interpolation between samples. */
export function playSample(options: { data: Stereo; source: SampleSource; notes: Note[]; samples: number }): Stereo {
    const { data, source } = options;
    const out = stereo(options.samples);
    const length = data.left.length;
    const fade = Math.round(RATE * 0.004);

    for (const note of options.notes) {
        const slice = source.mode === "slices" ? Math.min(source.slices - 1, Math.max(0, note.midi - 36)) : 0;
        const size = source.mode === "slices" ? length / source.slices : length;
        const from = slice * size;
        const rate = source.speed * (source.mode === "pitched" ? 2 ** ((note.midi - source.root) / 12) : 1);
        const whole = Math.floor(size / rate);
        const count = source.mode === "hit" ? whole : Math.min(whole, Math.round(note.duration * RATE) + fade);
        const start = Math.round(note.at * RATE);
        const level = (note.velocity / 127) ** 1.5;

        for (let n = 0; n < count && start + n < options.samples; n++) {
            const position = from + n * rate;
            const index = Math.floor(position);
            const next = Math.min(length - 1, index + 1);
            const mix = position - index;
            const edge = Math.min(1, (count - n) / fade) * level;
            out.left[start + n] += (data.left[index] * (1 - mix) + data.left[next] * mix) * edge;
            out.right[start + n] += (data.right[index] * (1 - mix) + data.right[next] * mix) * edge;
        }
    }

    return out;
}

async function sampleStem(part: ScorePart, source: SampleSource, context: StemContext): Promise<Stereo> {
    const file = resolveSample(source.file);
    let data = context.files.get(file);

    if (!data) {
        data = await readFloat(file, undefined, MAX_SAMPLE_SECONDS * RATE);
        context.files.set(file, data);
    }

    return level(part, playSample({ data, source, notes: part.notes, samples: context.samples }));
}

/** MIDI volume and pan for a stem that FluidSynth did not render. */
function level(part: ScorePart, buffer: Stereo): Stereo {
    const pan = part.pan / 127;
    const volume = (part.volume / 127) ** 2;
    const left = volume * Math.min(1, 2 * (1 - pan));
    const right = volume * Math.min(1, 2 * pan);

    for (let n = 0; n < buffer.left.length; n++) {
        buffer.left[n] *= left;
        buffer.right[n] *= right;
    }

    return buffer;
}

async function synthStem(part: ScorePart, patch: string | Patch, context: StemContext): Promise<Stereo> {
    const buffer = await renderSynth({
        patch: resolvePatch(patch),
        notes: part.notes,
        lanes: part.lanes,
        samples: context.samples,
        seed: hash(part.name),
    });
    return level(part, buffer);
}

async function renderStem(part: ScorePart, index: number, context: StemContext): Promise<Stereo> {
    const source = part.source;

    switch (source.kind) {
        case "soundfont":
            return soundfontStem(part, index, context);
        case "synth":
            return synthStem(part, source.patch, context);
        case "sample":
            return sampleStem(part, source, context);
        default: {
            const unknown: never = source;
            throw new Error(`Unknown source ${String(unknown)}`);
        }
    }
}

/** Every part as its own stem through its effect chain, summed with the shared room. */
export async function mixScore(options: { score: Score; folder: string; soundfont: string }): Promise<Stereo> {
    const { score } = options;
    const samples = Math.round(score.seconds * RATE);
    const context: StemContext = { ...options, samples, files: new Map() };
    const mix = stereo(samples);
    const send = score.room ? stereo(samples) : undefined;
    // Two parts may share a name: a duck by that name hears the notes of both.
    const starts = new Map<string, number[]>();

    for (const part of score.parts) {
        const times = starts.get(part.name) ?? [];
        times.push(...part.notes.map((note) => note.at));
        starts.set(part.name, times);
    }

    for (const [index, part] of score.parts.entries()) {
        await musicCheckpoint();
        const lanes = new Map((part.lanes ?? []).map((lane) => [lane.target, new Curve(lane.points, lane.hold)]));
        const buffer = await renderStem(part, index, context);
        const level = lanes.get("level");

        if (level) {
            let factor = 1;

            for (let n = 0; n < samples; n++) {
                if (n % 32 === 0) {
                    factor = gain(level.at(n / RATE));
                }

                buffer.left[n] *= factor;
                buffer.right[n] *= factor;
            }
        }

        await applyEffects({ buffer, effects: part.effects ?? {}, lanes, triggers: (name) => starts.get(name) ?? [] });
        const reverb = part.effects?.reverb ?? 0;
        const into = reverb > 0 ? send : undefined;
        let peak = 0;

        for (let n = 0; n < samples; n++) {
            mix.left[n] += buffer.left[n];
            mix.right[n] += buffer.right[n];

            if (into) {
                into.left[n] += buffer.left[n] * reverb;
                into.right[n] += buffer.right[n] * reverb;
            }

            peak = Math.max(peak, Math.abs(buffer.left[n]), Math.abs(buffer.right[n]));
        }

        logger.debug(
            {
                part: part.name,
                source: part.source.kind,
                notes: part.notes.length,
                peakDb: 20 * Math.log10(peak || 1e-9),
            },
            "music stem rendered"
        );
    }

    if (score.room && send) {
        await musicCheckpoint();
        const wet = await room(send, score.room);

        for (let n = 0; n < samples; n++) {
            mix.left[n] += wet.left[n];
            mix.right[n] += wet.right[n];
        }
    }

    return mix;
}
