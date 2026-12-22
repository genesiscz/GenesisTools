import { createHash } from "node:crypto";
import { mkdir, readdir, unlink, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { applyChain, peakOf } from "./devices";
import { gain, RATE, type Stereo, stereo } from "./dsp";
import { filterPass, scale } from "./effects";
import { fluidSynthArgs } from "./fluidsynth";
import { loudness } from "./loudness";
import { measureAudio, parseLoudness } from "./measure";
import { encodeMidi } from "./midi";
import { aacCodec, musicCheckpoint, publishAudio, runAudio, withMusicScratch } from "./process";
import { soundfontPaths, verifySoundfont } from "./soundfont";
import { guardLows, limit, softClip } from "./space";
import { mixScore, needsStems, readFloat, writeFloatWav } from "./stems";
import { type AudioMeasurement, MAX_LUFS, MIN_LUFS, type Score, scoreSchema } from "./types";

export { fluidSynthArgs } from "./fluidsynth";

/** Room the limiter leaves under the ceiling at first. A lossy encoder lifts the peaks of limited audio. */
const LIMITER_MARGIN_DB = 1.2;
const LIMITER_ATTEMPTS = 5;
/** How far under its level in the mix every exported stem lies. */
const STEM_HEADROOM_DB = 12;
/** Loudness the clipper and the limiter may take away. Past it the bass tears, so a guarded master ships quieter. */
export const MAX_LIMITER_LOSS_DB = 3;
/** How far the low end may stand over the rest of a guarded mix, in dB. */
const LOW_GUARD_DB = 6;
/** Rumble under this frequency moves a speaker and takes headroom, and nobody hears it. */
const RUMBLE_HZ = 25;

/** What the master did to a score with `master.limiter`. */
export interface MasterReport {
    /** Loudness the clipper and the limiter took away, in dB. */
    limiterLossDb: number;
    /**
     * How far under the loudness target the file ships: because of the loss cap, and because of the peak backoff
     * after a lossy encode. 0 when it reached the target.
     */
    shortOfTargetDb: number;
    /** The deepest cut of the low end by the guard, in dB. */
    lowCutDb: number;
}

class MasterMiss extends Error {
    constructor(
        message: string,
        readonly peakOverDb: number
    ) {
        super(message);
    }
}

export async function audioCodec(output: string): Promise<string[]> {
    const extension = extname(output).toLowerCase();

    if (extension === ".wav") {
        return ["-f", "wav", "-c:a", "pcm_s16le"];
    }

    if (extension === ".m4a") {
        return ["-f", "ipod", ...(await aacCodec()), "-movflags", "+faststart"];
    }

    throw new Error("Music output must end in .wav or .m4a");
}

async function analyze(file: string, trim: string): Promise<{ lufs: number; truePeakDb: number }> {
    const analysis = await runAudio([
        "ffmpeg",
        "-hide_banner",
        "-nostdin",
        "-i",
        file,
        "-vn",
        "-af",
        `${trim},loudnorm=I=-20:TP=-3:LRA=11:print_format=json`,
        "-f",
        "null",
        "-",
    ]);
    return parseLoudness(analysis.stderr);
}

/**
 * Find the input gain that brings a limited mix to the loudness target. Loudness after limiting is not linear in
 * the gain, so the gain is searched. `limited` applies a gain and answers the loudness that came out. When the
 * limiter would take away more than `maxLossDb`, the search stops at the loudest gain under that loss.
 */
export async function searchBoost(options: {
    beforeLufs: number;
    targetLufs: number;
    maxLossDb: number;
    limited: (boostDb: number) => Promise<number>;
}): Promise<{ boostDb: number; lufs: number; lossDb: number }> {
    const { beforeLufs, targetLufs, maxLossDb } = options;
    let boost = targetLufs - beforeLufs;
    let tooMuch = Number.POSITIVE_INFINITY;
    let best: { boostDb: number; lufs: number; lossDb: number } | undefined;
    let miss = 0;

    for (let pass = 0; pass < 16; pass++) {
        const lufs = await options.limited(boost);
        const lossDb = beforeLufs + boost - lufs;
        miss = targetLufs - lufs;

        if (lossDb > maxLossDb + 0.1) {
            tooMuch = boost;
            boost = best ? (best.boostDb + boost) / 2 : boost - (lossDb - maxLossDb) * 1.3;
            continue;
        }

        if (miss < -0.15) {
            boost += miss;
            continue;
        }

        best = { boostDb: boost, lufs, lossDb };

        if (miss < 0.15 || tooMuch - boost < 0.3) {
            break;
        }

        // Under heavy limiting a dB of input gain adds less than a dB of loudness.
        boost = Number.isFinite(tooMuch) ? (boost + tooMuch) / 2 : boost + miss * 1.5;
    }

    if (!best || (!Number.isFinite(tooMuch) && miss >= 0.3)) {
        throw new Error(`The limiter stays ${miss.toFixed(1)} LU under ${targetLufs} LUFS; lower the loudness target`);
    }

    return best;
}

/**
 * Bring the mix to the loudness target under a sample ceiling: a soft clipper takes the short peaks, a look-ahead
 * limiter the rest. The file holds the limited mix at the gain the search chose. The search itself stays in memory.
 */
async function limitToTarget(options: {
    mix: Stereo;
    file: string;
    targetLufs: number;
    ceilingDb: number;
    clipDb: number;
    maxLossDb: number;
}): Promise<{ lufs: number; lossDb: number }> {
    const { mix } = options;
    const ceiling = gain(options.ceilingDb);
    const clipAt = ceiling * gain(options.clipDb);
    // One buffer for every try: a copy of an hour of sound holds 1.4 GB.
    const work = stereo(mix.left.length);
    let held: number | undefined;
    const measure = (buffer: Stereo) => {
        const { lufs } = loudness(buffer);

        if (lufs === null) {
            throw new Error("The mix is silent or too short to measure its loudness");
        }

        return lufs;
    };
    const limited = async (boostDb: number) => {
        await musicCheckpoint();
        work.left.set(mix.left);
        work.right.set(mix.right);
        scale(work, gain(boostDb) / clipAt);
        softClip(work, 0.6);
        scale(work, clipAt);
        limit(work, ceiling);
        held = boostDb;
        return measure(work);
    };
    const found = await searchBoost({
        beforeLufs: measure(mix),
        targetLufs: options.targetLufs,
        maxLossDb: options.maxLossDb,
        limited,
    });

    if (held !== found.boostDb) {
        await limited(found.boostDb);
    }

    await writeFloatWav(options.file, work);
    return found;
}

/**
 * Saves each stem that goes by. A DAW lines the files up by itself, because they all start at zero. FLAC holds no peak
 * over full scale and a stem before the master can have one, so all stems ship lower by the same amount.
 */
async function stemWriter(
    folder: string,
    scratch: string
): Promise<NonNullable<Parameters<typeof mixScore>[0]["onStem"]>> {
    await mkdir(folder, { recursive: true });

    if ((await readdir(folder)).length > 0) {
        throw new Error(`The stem folder ${folder} is not empty; name a new one`);
    }

    let count = 0;
    return async ({ name, kind, bus, buffer }) => {
        const peak = peakOf(buffer);

        if (peak === 0) {
            return;
        }

        if (peak > gain(STEM_HEADROOM_DB)) {
            throw new Error(`The stem of ${name} peaks over +${STEM_HEADROOM_DB} dB; lower its gain or give it a trim`);
        }

        const raw = join(scratch, "stem.wav");
        const plain = (text: string) => text.replace(/[^\w.-]+/g, "-");
        const place = kind === "bus" ? `bus-${plain(name)}` : `${plain(name)}${bus ? `-to-${plain(bus)}` : ""}`;
        const label = `${String(++count).padStart(2, "0")}-${place}`;
        await writeFloatWav(raw, buffer);
        await runAudio([
            "ffmpeg",
            "-v",
            "error",
            "-nostdin",
            "-i",
            raw,
            "-af",
            `volume=-${STEM_HEADROOM_DB}dB`,
            "-sample_fmt",
            "s32",
            join(folder, `${label}.flac`),
        ]);
        await unlink(raw);
    };
}

export async function renderScore(options: {
    score: Score;
    output: string;
    soundfont?: string;
    targetLufs?: number;
    peakDb?: number;
    overwrite?: boolean;
    /** Threads that render stems. The sound does not depend on it. */
    threads?: number;
    /** A new or empty folder for each part and bus as a FLAC file, before the room and the master. */
    stems?: string;
}): Promise<{
    measurement: AudioMeasurement;
    scoreSha256: string;
    /** Only for a score that plays a SoundFont part. */
    soundfontSha256?: string;
    renderer: string;
    encoder: string;
    targetLufs: number;
    master?: MasterReport;
}> {
    const score = scoreSchema.parse(options.score);
    const targetLufs = options.targetLufs ?? score.master?.lufs ?? -20;
    const peakDb = options.peakDb ?? score.master?.peak ?? -3;
    const limiter = score.master?.limiter ?? false;
    const guard = limiter && (score.master?.guard ?? true);
    let report: MasterReport | undefined;

    if (
        !Number.isFinite(targetLufs) ||
        targetLufs < MIN_LUFS ||
        targetLufs > MAX_LUFS ||
        !Number.isFinite(peakDb) ||
        peakDb < -12 ||
        peakDb > -0.5
    ) {
        throw new Error(`Target must be ${MIN_LUFS} to ${MAX_LUFS} LUFS and true-peak cap -12 to -0.5 dBTP`);
    }

    const codec = await audioCodec(options.output);
    const soundfont = resolve(options.soundfont ?? soundfontPaths().file);
    // A score that plays no SoundFont part needs neither the sample bank nor FluidSynth on this machine.
    const sampled = score.parts.some((part) => part.source.kind === "soundfont");
    const [soundfontSha256, fluidVersion, ffmpegVersion] = await Promise.all([
        sampled ? verifySoundfont(soundfont) : undefined,
        sampled ? runAudio(["fluidsynth", "--version"]) : undefined,
        runAudio(["ffmpeg", "-version"]),
    ]);
    let result: AudioMeasurement | undefined;

    await withMusicScratch(async (folder) => {
        const raw = join(folder, "raw.wav");
        const samples = Math.round(score.seconds * RATE);
        let mix: Stereo | undefined;

        if (needsStems(score) || options.stems) {
            mix = await mixScore({
                score,
                folder,
                soundfont,
                threads: options.threads,
                onStem: options.stems ? await stemWriter(resolve(options.stems), folder) : undefined,
            });

            if (!limiter) {
                await applyChain(mix, score.master?.chain ?? []);
                await writeFloatWav(raw, mix);
            }
        } else {
            const midi = join(folder, "score.mid");
            await writeFile(midi, encodeMidi(score));
            await runAudio(["fluidsynth", ...fluidSynthArgs({ soundfont, midi, raw })]);
        }

        // FluidSynth renders the release tail past the score's end. The gain is measured on what ships, the trimmed
        // audio: measured on the whole render, the trim then moves the integrated loudness off the target. The same
        // atrim runs in the analysis pass and in the mastering pass, so no trimmed copy is written to disk.
        const trim = `atrim=duration=${score.seconds}`;
        const attempts = limiter ? LIMITER_ATTEMPTS : 1;
        let margin = LIMITER_MARGIN_DB;
        let trimDb = 0;

        let lowCutDb = 0;
        // The limited file and its loudness depend on the margin alone: an encoder retry (trimDb) keeps them.
        let limited:
            | {
                  margin: number;
                  reached: Awaited<ReturnType<typeof limitToTarget>>;
                  measured?: Awaited<ReturnType<typeof analyze>>;
              }
            | undefined;

        if (limiter) {
            mix ??= await readFloat(raw, samples);
            await applyChain(mix, score.master?.chain ?? []);

            if (guard) {
                filterPass(mix, "highpass", RUMBLE_HZ);
                lowCutDb = guardLows(mix, LOW_GUARD_DB);
            }
        }

        for (let attempt = 0; attempt < attempts; attempt++) {
            const last = attempt === attempts - 1;
            let source = raw;
            // The loudness the file is brought to: the target, or less when the loss cap stopped the limiter.
            let goal = targetLufs;

            if (limiter && mix) {
                source = join(folder, "limited.wav");
                if (limited?.margin !== margin) {
                    limited = {
                        margin,
                        reached: await limitToTarget({
                            mix,
                            file: source,
                            targetLufs,
                            ceilingDb: peakDb - margin,
                            clipDb: score.master?.clip ?? 3,
                            maxLossDb: guard ? MAX_LIMITER_LOSS_DB : Number.POSITIVE_INFINITY,
                        }),
                    };
                }

                const { reached } = limited;
                goal = Math.min(targetLufs, reached.lufs + 0.15);
                report = {
                    limiterLossDb: Number(reached.lossDb.toFixed(2)),
                    // The file ships at the goal minus the peak backoff of the earlier encodes.
                    shortOfTargetDb: Number((targetLufs - goal + trimDb).toFixed(2)),
                    lowCutDb: Number(lowCutDb.toFixed(2)),
                };
            }

            if (limited && !limited.measured) {
                limited.measured = await analyze(source, trim);
            }

            const measured = limited?.measured ?? (await analyze(source, trim));
            const gainDb = goal - measured.lufs - trimDb;
            const over = measured.truePeakDb + gainDb - peakDb;

            if (over > 0) {
                if (limiter && !last) {
                    margin += over + 0.3;
                    continue;
                }

                throw new Error(
                    `Score crest factor exceeds the peak cap at target LUFS by ${over.toFixed(1)} dB; reduce the loudest instrument, lower the loudness target, or set master.limiter in the score`
                );
            }

            try {
                await publishAudio({
                    output: options.output,
                    overwrite: options.overwrite,
                    prepare: async (temporary) => {
                        await runAudio([
                            "ffmpeg",
                            "-hide_banner",
                            "-nostdin",
                            "-v",
                            "error",
                            "-y",
                            "-i",
                            source,
                            "-af",
                            `${trim},volume=${gainDb.toFixed(6)}dB`,
                            "-ar",
                            "48000",
                            "-ac",
                            "2",
                            "-map_metadata",
                            "-1",
                            "-fflags",
                            "+bitexact",
                            "-flags:a",
                            "+bitexact",
                            "-threads",
                            "1",
                            ...codec,
                            temporary,
                        ]);
                        result = await measureAudio(temporary);

                        const miss = result.lufs - goal;

                        if (miss > 0.35 || miss < -0.35 - trimDb || result.truePeakDb > peakDb + 0.1) {
                            throw new MasterMiss(
                                `Mastered output misses LUFS target or true-peak cap: ${result.lufs} LUFS for ${goal.toFixed(2)}, ${result.truePeakDb} dBTP for ${peakDb}`,
                                result.truePeakDb - peakDb
                            );
                        }
                    },
                });
                return;
            } catch (error) {
                if (!(error instanceof MasterMiss) || !limiter || last || error.peakOverDb <= 0) {
                    throw error;
                }

                // A lossy encoder lifts the peaks of limited audio, and a lower limiter ceiling only makes it lift
                // more. So the cap wins: the track ships that much quieter than the target.
                trimDb += error.peakOverDb + 0.1;
            }
        }
    });

    if (!result) {
        throw new Error("Renderer produced no measurement");
    }

    return {
        measurement: { ...result, file: resolve(options.output) },
        scoreSha256: createHash("sha256").update(SafeJSON.stringify(score)).digest("hex"),
        soundfontSha256,
        renderer: fluidVersion?.stdout.split("\n")[0] ?? "built-in synthesizer",
        encoder: ffmpegVersion.stdout.split("\n")[0],
        targetLufs,
        master: report,
    };
}
