import { resolve } from "node:path";
import { peakOf } from "./devices";
import { RATE, type Stereo } from "./dsp";
import { loudness } from "./loudness";
import { runAudio } from "./process";
import { BANDS, bandLevels } from "./spectrum";
import { readFloat } from "./stem";

/** The loudest passage that is judged: sixteen bars at 174 BPM. */
const PASSAGE_SECONDS = 22;

/**
 * The balance of released drum and bass: third octaves from 25 Hz to 16 kHz, in dB against the whole signal. It is the
 * mean of the loudest 22 s of five commercial tracks (jump-up, neurofunk, dancefloor, two others), measured with this
 * module on 2026-12-21. A track strays from the mean by about 3 dB under 2 kHz and by 1 to 2 dB from there to 10 kHz.
 */
const DRUM_AND_BASS = [
    -29.9, -25.8, -11, -7.8, -12, -11.1, -14.3, -14.5, -16.4, -15.7, -15.6, -18, -15, -18, -17.6, -16.2, -16.4, -16.2,
    -17.2, -18.3, -18.9, -19.5, -19.6, -18.9, -18.2, -18.1, -18.7, -20.4, -27.6,
];

export interface BandReport {
    hz: number;
    /** Share of the whole signal, in dB. */
    db: number;
    /** dB over (+) or under (-) the reference. */
    against: number;
    /** Side against mid, in dB. */
    side: number;
}

export interface TrackReport {
    file: string;
    seconds: number;
    lufs: number | null;
    loudnessRange: number;
    /** The loudest passage of the track, which is the one that is judged. */
    passage: { from: number; seconds: number; lufs: number | null; crestDb: number };
    reference: string;
    bands: BandReport[];
    /** What stands out, in words, the largest first. */
    notes: string[];
}

function loudestStart(shortTerm: Float32Array, length: number): number {
    let sum = 0;
    let best = Number.NEGATIVE_INFINITY;
    let start = 0;

    for (let i = 0; i < shortTerm.length; i++) {
        sum += 10 ** (shortTerm[i] / 10);

        if (i >= length) {
            sum -= 10 ** (shortTerm[i - length] / 10);
        }

        if (i >= length - 1 && sum > best) {
            best = sum;
            start = i - length + 1;
        }
    }

    return start;
}

const hertzText = (hz: number) => (hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`);

function judge(bands: BandReport[], crestDb: number): string[] {
    const notes = bands
        .filter((band) => band.hz >= 35 && band.hz <= 13000 && Math.abs(band.against) >= 5)
        .sort((a, b) => Math.abs(b.against) - Math.abs(a.against))
        .slice(0, 5)
        .map((band) => {
            const side = band.against > 0 ? "over" : "under";
            return `${hertzText(band.hz)} stands ${Math.abs(band.against).toFixed(0)} dB ${side} the reference`;
        });

    if (crestDb < 7) {
        notes.push(
            `the crest factor is ${crestDb.toFixed(1)} dB: the limiter flattens the drums (released tracks: 8 to 12)`
        );
    }

    for (const band of bands) {
        if (band.hz < 90 && band.hz > 35 && band.side > -12) {
            notes.push(
                `${hertzText(band.hz)} is wide (side ${band.side.toFixed(0)} dB): a club plays its bass in mono`
            );
        }
    }

    return notes;
}

function report(options: { file: string; buffer: Stereo; target: number[]; reference: string }): TrackReport {
    const { buffer, target } = options;
    const whole = loudness(buffer);
    const seconds = buffer.left.length / RATE;
    const hops = Math.min(whole.shortTerm.length, PASSAGE_SECONDS * 10);
    // Each short-term value belongs to the three seconds that end there, so its audio starts 29 hops earlier.
    const from = Math.max(0, loudestStart(whole.shortTerm, hops) - 29) / 10;
    const cut = (channel: Float32Array) => channel.slice(from * RATE, (from + hops / 10) * RATE);
    const passage = { left: cut(buffer.left), right: cut(buffer.right) };
    let power = 0;

    for (let n = 0; n < passage.left.length; n++) {
        power += (passage.left[n] ** 2 + passage.right[n] ** 2) / 2;
    }

    const crestDb = 20 * Math.log10((peakOf(passage) || 1e-9) / Math.sqrt(power / passage.left.length || 1e-18));
    const { level, side } = bandLevels(passage);
    const bands = BANDS.map((hz, i) => ({
        hz: Math.round(hz),
        db: Number(level[i].toFixed(1)),
        against: Number((level[i] - target[i]).toFixed(1)),
        side: Number(side[i].toFixed(1)),
    }));
    const { lufs } = loudness(passage);
    return {
        file: resolve(options.file),
        seconds: Number(seconds.toFixed(2)),
        lufs: whole.lufs === null ? null : Number(whole.lufs.toFixed(1)),
        loudnessRange: Number(whole.range.toFixed(1)),
        passage: {
            from,
            seconds: hops / 10,
            lufs: lufs === null ? null : Number(lufs.toFixed(1)),
            crestDb: Number(crestDb.toFixed(1)),
        },
        reference: options.reference,
        bands,
        notes: judge(bands, crestDb),
    };
}

/**
 * What an ear would say about a track, in numbers: the balance of its loudest passage against released drum and bass,
 * or against a track of your own. An agent that cannot hear mixes with this.
 */
export async function analyzeTrack(options: { file: string; against?: string }): Promise<TrackReport> {
    const buffer = await readFloat(options.file);
    const plain = { file: options.file, buffer, target: DRUM_AND_BASS, reference: "released drum and bass" };

    if (!options.against) {
        return report(plain);
    }

    const other = report({ ...plain, file: options.against, buffer: await readFloat(options.against) });
    return report({ ...plain, target: other.bands.map((band) => band.db), reference: other.file });
}

/** A picture of a passage: time to the right, pitch upward, brightness for level. */
export async function drawSpectrogram(options: {
    file: string;
    output: string;
    from?: number;
    seconds?: number;
}): Promise<void> {
    const passage = options.seconds === undefined ? [] : ["-t", `${options.seconds}`];
    await runAudio([
        "ffmpeg",
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-ss",
        `${options.from ?? 0}`,
        ...passage,
        "-i",
        resolve(options.file),
        "-lavfi",
        "showspectrumpic=s=1600x520:legend=1:scale=log:fscale=log:start=30:stop=18000:drange=80",
        resolve(options.output),
    ]);
}
