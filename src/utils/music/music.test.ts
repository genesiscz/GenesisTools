import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Executor } from "@genesiscz/utils/cli/executor";
import { env } from "@genesiscz/utils/env";
import { waitForPath } from "@genesiscz/utils/fs/watcher";
import { optIn } from "@genesiscz/utils/test/skip";
import { analyzeTrack } from "./analyze";
import { recordBreak } from "./breakbeat";
import { grid } from "./compose";
import { applyChain, applyTrim, peakOf } from "./devices";
import { DRUM_NAMES, playDrum } from "./drums";
import { Curve, RATE, type Stereo, stereo } from "./dsp";
import { applyEffects, duck } from "./effects";
import { excerpt } from "./excerpt";
import { loudness } from "./loudness";
import { parseLoudness, probeMedia } from "./measure";
import { encodeMidi } from "./midi";
import { mixMusic, musicFilterGraph, placeMusic } from "./mix";
import { exportSamplePack } from "./pack";
import { StemPool } from "./pool";
import { publishAudio, runAudio, withMusicSignal } from "./process";
import { audioCodec, fluidSynthArgs, renderScore, searchBoost } from "./render";
import { setsToInstall } from "./samples";
import { builtinScore, TRACK_KEYS } from "./scores";
import { sing } from "./singer";
import { composeSong, STYLE_NAMES } from "./song";
import { PINNED_SOUNDFONT } from "./soundfont";
import { guardLows, limit, room } from "./space";
import { bandLevels } from "./spectrum";
import { mixScore, needsStems, playSample, resolvePatch, writeFloatWav } from "./stems";
import { renderSynth } from "./synth";
import { TAPS, tapAudio, tapAudition } from "./taps";
import { Key, leadVoices } from "./theory";
import { type Device, type DrumSource, migratePart, type Score, scoreSchema, sourceSchema } from "./types";
import { TABLE_NAMES, Wavetable, wavetable } from "./wavetable";

const minimal: Score = {
    key: "fixture",
    title: "Fixture",
    bpm: 120,
    seconds: 4,
    end: 3,
    parts: [
        {
            name: "piano",
            source: { kind: "soundfont", program: 0, percussion: false },
            volume: 100,
            pan: 64,
            notes: [{ at: 0, duration: 1, midi: 60, velocity: 90 }],
        },
    ],
};
const mix = {
    video: "video.mp4",
    music: "music.wav",
    output: "out.mp4",
    end: 91.5,
    videoSeconds: 93,
    musicSeconds: 95,
    sourceHasAudio: true,
};

describe("music score and MIDI", () => {
    test("keeps all four source compositions as independently built, deterministic data", () => {
        expect(TRACK_KEYS).toEqual(["Pulse", "PulseLight", "Calm", "Piano", "Orbit", "Tremor", "Halo"]);

        for (const key of TRACK_KEYS) {
            const first = builtinScore(key);
            const second = builtinScore(key);
            expect(scoreSchema.safeParse(first).success).toBe(true);
            expect(first.parts.flatMap((part) => part.notes).length).toBeGreaterThan(100);
            expect(first).toEqual(second);

            if (!needsStems(first)) {
                expect(encodeMidi(first)).toEqual(encodeMidi(second));
            }

            expect(first).not.toBe(second);
        }

        expect(builtinScore("pulselight").key).toBe("PulseLight");
        expect(() => builtinScore("unknown")).toThrow("Unknown track");
    });

    test("writes a type-1 MIDI header, tempo and note-on/off evidence", () => {
        const midi = encodeMidi(minimal);
        expect(midi.subarray(0, 4).toString()).toBe("MThd");
        expect(midi.readUInt16BE(8)).toBe(1);
        expect(midi.readUInt16BE(10)).toBe(2);
        expect(midi.readUInt16BE(12)).toBe(480);
        expect(midi.includes(Buffer.from([0xff, 0x51, 3, 0x07, 0xa1, 0x20]))).toBe(true);
        expect(midi.includes(Buffer.from([0x90, 60, 90]))).toBe(true);
        expect(midi.includes(Buffer.from([0x80, 60, 0]))).toBe(true);
    });

    test("ends a held pitch before retriggering it on the same channel", () => {
        const midi = encodeMidi({
            ...minimal,
            parts: [
                {
                    ...minimal.parts[0],
                    notes: [
                        { at: 0, duration: 1.5, midi: 60, velocity: 90 },
                        { at: 1, duration: 1.5, midi: 60, velocity: 90 },
                    ],
                },
            ],
        });
        expect(midi.includes(Buffer.from([0x87, 0x40, 0x80, 60, 0, 0, 0x90, 60, 90]))).toBe(true);
    });

    /** The note events of every track, in order: [tick, "on" | "off", pitch]. The encoder writes no running status. */
    function noteEvents(midi: Buffer): Array<[number, "on" | "off", number]> {
        const events: Array<[number, "on" | "off", number]> = [];
        let at = 14;

        const varlen = (): number => {
            let value = 0;
            for (;;) {
                const byte = midi[at++] ?? 0;
                value = (value << 7) | (byte & 0x7f);
                if ((byte & 0x80) === 0) {
                    return value;
                }
            }
        };

        while (at < midi.length) {
            const end = at + 8 + midi.readUInt32BE(at + 4);
            at += 8;
            let tick = 0;
            while (at < end) {
                tick += varlen();
                const status = midi[at++] ?? 0;
                if (status === 0xff) {
                    at++;
                    const length = varlen();
                    at += length;
                } else if ((status & 0xf0) === 0xc0) {
                    at += 1;
                } else {
                    const pitch = midi[at] ?? 0;
                    if ((status & 0xf0) === 0x90 || (status & 0xf0) === 0x80) {
                        events.push([tick, (status & 0xf0) === 0x90 ? "on" : "off", pitch]);
                    }
                    at += 2;
                }
            }
        }

        return events;
    }

    test("same-pitch notes on one tick each get a Note Off after their Note On, never on its tick before it", () => {
        for (const starts of [
            [0.5, 0.5],
            [0.5, 0.5001],
        ]) {
            const events = noteEvents(
                encodeMidi({
                    ...minimal,
                    parts: [
                        {
                            ...minimal.parts[0],
                            notes: starts.map((at) => ({ at, duration: 1, midi: 60, velocity: 90 })),
                        },
                    ],
                })
            );
            let held = 0;

            for (const [, kind] of events) {
                held += kind === "on" ? 1 : -1;
                expect(held).toBeGreaterThanOrEqual(0);
            }

            expect(held).toBe(0);
            expect(events.map(([, kind]) => kind)).toEqual(["on", "on", "off", "off"]);
            expect(events.filter(([, kind]) => kind === "off").every(([tick]) => tick > events[0]![0])).toBe(true);
        }
    });

    test("keeps drums on channel 10 and skips it for pitched voices", () => {
        const part = minimal.parts[0];
        const score = {
            ...minimal,
            parts: Array.from({ length: 12 }, (_, i) => ({
                ...part,
                name: `part-${i}`,
                source: { kind: "soundfont" as const, program: 0, percussion: i === 2 },
            })),
        };
        const midi = encodeMidi(score);
        expect(midi.includes(Buffer.from([0x99, 60, 90]))).toBe(true);
        expect(midi.includes(Buffer.from([0x9a, 60, 90]))).toBe(true);
        expect(midi.includes(Buffer.from([0x9b, 60, 90]))).toBe(true);
    });

    test("percussion parts retain independent volume and pan controllers", () => {
        const part = minimal.parts[0];
        const drums = { kind: "soundfont" as const, program: 0, percussion: true };
        const midi = encodeMidi({
            ...minimal,
            parts: [
                { ...part, name: "kick", source: drums, volume: 1, pan: 0 },
                { ...part, name: "snare", source: drums, volume: 127, pan: 127 },
            ],
        });
        expect(midi.includes(Buffer.from([0xb9, 7, 1]))).toBe(true);
        expect(midi.includes(Buffer.from([0xb0, 7, 127]))).toBe(true);
        expect(midi.includes(Buffer.from([0xb9, 10, 0]))).toBe(true);
        expect(midi.includes(Buffer.from([0xb0, 10, 127]))).toBe(true);
    });

    test("refuses invalid notes and written ends before rendering", () => {
        expect(() => encodeMidi({ ...minimal, end: 5 })).toThrow();
        expect(() =>
            encodeMidi({
                ...minimal,
                parts: [{ ...minimal.parts[0], notes: [{ at: 3.5, duration: 1, midi: 128, velocity: 0 }] }],
            })
        ).toThrow();
    });

    test("pins sample timing, one core and inactive chorus/reverb", () => {
        const args = fluidSynthArgs({ soundfont: "bank.sf2", midi: "score.mid", raw: "raw.wav" });
        expect(args).toContain("synth.cpu-cores=1");
        expect(args).toContain("player.timing-source=sample");
        expect(args.slice(args.indexOf("-R"), args.indexOf("-R") + 4)).toEqual(["-R", "0", "-C", "0"]);
    });
});

describe("sources, synth and stems", () => {
    const legacy = { name: "piano", program: 5, percussion: true, volume: 90, pan: 10, notes: [] };

    test("a part with flat program and percussion loads as a SoundFont source, once", () => {
        const moved = migratePart(legacy);
        expect(moved).toEqual({
            name: "piano",
            volume: 90,
            pan: 10,
            notes: [],
            source: { kind: "soundfont", program: 5, percussion: true },
        });
        expect(migratePart(moved)).toBe(moved);
        const loaded = scoreSchema.parse({ ...minimal, parts: [legacy] });
        expect(loaded.parts[0].source).toEqual({ kind: "soundfont", program: 5, percussion: true });
        expect(scoreSchema.parse(loaded)).toEqual(loaded);
    });

    test("only a plain SoundFont score keeps the one-pass render, and MIDI refuses a synth part", () => {
        const synth = { ...minimal.parts[0], source: { kind: "synth" as const, patch: "sub" } };
        expect(needsStems(minimal)).toBe(false);
        expect(needsStems({ ...minimal, parts: [{ ...minimal.parts[0], effects: { highpass: 100 } }] })).toBe(true);
        expect(needsStems({ ...minimal, parts: [synth] })).toBe(true);
        expect(() => encodeMidi({ ...minimal, parts: [synth] })).toThrow("only SoundFont parts go into MIDI");
        expect(() => resolvePatch("no-such-preset")).toThrow("Unknown synth preset");
    });

    test("the break set installs only by name, and the built-in tracks chop it and wobble at a rate per note", () => {
        expect(setsToInstall()).toEqual(["sonic-pi", "tr808"]);
        expect(setsToInstall("amen")).toEqual(["amen"]);
        expect(() => setsToInstall("no-such-set")).toThrow("Unknown sample set");

        const chopped = builtinScore("Orbit").parts.find((part) => part.name === "break");
        expect(chopped?.source).toMatchObject({ kind: "break", groove: "rush" });
        const slices = new Set(chopped?.notes.map((note) => note.midi - 36));
        expect(Math.min(...slices)).toBe(0);
        expect(Math.max(...slices)).toBe(63);

        const wobble = builtinScore("Tremor").parts.find((part) => part.name === "wobble");
        const rate = wobble?.lanes?.find((lane) => lane.target === "lfoRate");
        expect(rate?.hold).toBe(true);
        expect(rate?.points).toHaveLength(wobble?.notes.length ?? 0);
        expect(new Set(rate?.points.map(([, hertz]) => hertz)).size).toBeGreaterThan(4);
    });

    test("refuses a duck on an unknown part, a reverb send with no room and a synth lane on a SoundFont part", () => {
        const part = minimal.parts[0];
        const refused = (extra: object) =>
            scoreSchema.safeParse({ ...minimal, parts: [{ ...part, ...extra }] }).success;
        expect(refused({ effects: { duck: { by: ["kick"], depth: 0.5, release: 100 } } })).toBe(false);
        expect(refused({ effects: { reverb: 0.3 } })).toBe(false);
        expect(refused({ lanes: [{ target: "cutoff", points: [[0, 1]] }] })).toBe(false);
        expect(refused({ lanes: [{ target: "level", points: [[0, -6]] }] })).toBe(true);
        expect(
            refused({
                lanes: [
                    {
                        target: "level",
                        points: [
                            [1, -6],
                            [0, 0],
                        ],
                    },
                ],
            })
        ).toBe(false);
    });

    test("a lane's area runs on score time, so a free LFO knows its phase at any onset", () => {
        expect(new Curve([[0, 2]]).integral(0.25)).toBeCloseTo(0.5, 9);
        expect(
            new Curve([
                [1, 0],
                [3, 4],
            ]).integral(5)
        ).toBeCloseTo(12, 9);
        expect(
            new Curve(
                [
                    [1, 0],
                    [3, 4],
                ],
                true
            ).integral(5)
        ).toBeCloseTo(8, 9);
    });

    test("a synth render repeats sample for sample and is silent before its first note", async () => {
        const options = {
            patch: resolvePatch("reese"),
            notes: [{ at: 0.1, duration: 0.2, midi: 41, velocity: 100 }],
            samples: RATE / 2,
            seed: 7,
        };
        const first = await renderSynth(options);
        const second = await renderSynth(options);
        expect(first.left).toEqual(second.left);
        expect(first.left.subarray(0, RATE / 10 - 1).every((sample) => sample === 0)).toBe(true);
        expect(first.left.some((sample) => Math.abs(sample) > 0.05)).toBe(true);
        expect(first.left.some((sample, n) => sample !== first.right[n])).toBe(true);
    });

    test("a sample plays whole as a hit, faster an octave up, and one slice at a time", () => {
        const data = stereo(8);
        data.left.set([1, 2, 3, 4, 5, 6, 7, 8]);
        const base = { kind: "sample" as const, file: "x.wav", root: 60, slices: 4, speed: 1 };
        const play = (mode: "hit" | "pitched" | "slices", midi: number) =>
            Array.from(
                playSample({
                    data,
                    source: { ...base, mode },
                    notes: [{ at: 0, duration: 1, midi, velocity: 127 }],
                    samples: 8,
                }).left
            );
        // The last 4 ms of a sound fade out, which at this length is every sample; the order is the proof.
        expect(play("hit", 60).filter((sample) => sample > 0)).toHaveLength(8);
        expect(play("pitched", 72).filter((sample) => sample > 0)).toHaveLength(4);
        expect(play("slices", 37).filter((sample) => sample > 0)).toHaveLength(2);
        expect(play("slices", 37)[0]).toBeGreaterThan(play("slices", 36)[0]);
    });

    test("a duck is fully down at the trigger and back up after its release", () => {
        const buffer = stereo(RATE);
        buffer.left.fill(1);
        buffer.right.fill(1);
        duck(buffer, { by: ["kick"], depth: 0.8, attack: 5, hold: 20, release: 100 }, [0.5]);
        expect(buffer.left[RATE * 0.4]).toBe(1);
        expect(buffer.left[RATE * 0.5]).toBeCloseTo(0.2, 5);
        expect(buffer.left[RATE * 0.51]).toBeCloseTo(0.2, 5);
        expect(buffer.left[RATE * 0.7]).toBe(1);
    });

    test("the limiter lets no sample over the ceiling and leaves quiet audio alone", () => {
        const buffer = stereo(RATE / 10);

        for (let n = 0; n < buffer.left.length; n++) {
            buffer.left[n] = Math.sin(n / 9) * (n > 2000 && n < 2400 ? 3 : 0.2);
            buffer.right[n] = buffer.left[n];
        }

        limit(buffer, 0.5);
        expect(Math.max(...buffer.left.map(Math.abs))).toBeLessThanOrEqual(0.5 + 1e-6);
        expect(buffer.left[100]).toBeCloseTo(Math.sin(100 / 9) * 0.2, 5);
    });

    test("the guard cuts a sub that stands far over the rest and leaves a balanced mix alone", () => {
        const tones = (low: number, high: number) => {
            const buffer = stereo(RATE * 2);

            for (let n = 0; n < buffer.left.length; n++) {
                const phase = (2 * Math.PI * n) / RATE;
                buffer.left[n] = low * Math.sin(50 * phase) + high * Math.sin(1000 * phase);
                buffer.right[n] = buffer.left[n];
            }

            return buffer;
        };
        const power = (buffer: { left: Float32Array }) =>
            buffer.left.subarray(RATE).reduce((sum, sample) => sum + sample * sample, 0);
        const heavy = tones(0.5, 0.02);
        const before = power(heavy);
        const cut = guardLows(heavy, 6);
        expect(cut).toBeGreaterThan(6);
        expect(cut).toBeLessThanOrEqual(9.01);
        expect(10 * Math.log10(power(heavy) / before)).toBeLessThan(-5);

        const balanced = tones(0.2, 0.2);
        const untouched = power(balanced);
        expect(guardLows(balanced, 6)).toBeCloseTo(0, 3);
        expect(power(balanced)).toBeCloseTo(untouched, 3);

        // The same sub in opposite phase on the two sides cancels in a mono sum, and the guard still hears it.
        const opposite = tones(0.5, 0.02);

        for (let n = 0; n < opposite.right.length; n++) {
            opposite.right[n] = opposite.right[n] - 2 * 0.5 * Math.sin((2 * Math.PI * 50 * n) / RATE);
        }

        expect(guardLows(opposite, 6)).toBeGreaterThan(6);
    });

    test("the master stops at the loss cap and ships quieter, and without the cap it refuses", async () => {
        // A limiter that gives a dB of loudness for each dB of gain up to 10 dB, and nothing after that.
        const limited = async (boostDb: number) => -30 + Math.min(boostDb, 10);
        const capped = await searchBoost({ beforeLufs: -30, targetLufs: -8, maxLossDb: 3, limited });
        expect(capped.lufs).toBe(-20);
        expect(capped.lossDb).toBeLessThanOrEqual(3.1);
        expect(capped.lossDb).toBeGreaterThan(2.7);

        const free = { beforeLufs: -30, targetLufs: -8, maxLossDb: Number.POSITIVE_INFINITY };
        await expect(searchBoost({ ...free, limited })).rejects.toThrow("The limiter stays");
        const reached = await searchBoost({ ...free, limited: async (boostDb) => -30 + boostDb * 0.9 });
        expect(Math.abs(reached.lufs + 8)).toBeLessThan(0.15);
    });
});

describe("placement and effects ducking", () => {
    test("aligns the written end for equal, shorter and longer movies", () => {
        expect(placeMusic({ videoSeconds: 91.5, musicSeconds: 95, end: 91.5 })).toEqual({
            trim: 0,
            delay: 0,
            fadeOutAt: 88.5,
        });
        expect(placeMusic({ videoSeconds: 89.5, musicSeconds: 95, end: 91.5 })).toEqual({
            trim: 2,
            delay: 0,
            fadeOutAt: 86.5,
        });
        expect(placeMusic({ videoSeconds: 93, musicSeconds: 95, end: 91.5 })).toEqual({
            trim: 0,
            delay: 1.5,
            fadeOutAt: 90,
        });
        expect(() => placeMusic({ videoSeconds: Number.NaN, musicSeconds: 95, end: 91.5 })).toThrow();
        expect(() => placeMusic({ videoSeconds: 2, musicSeconds: 1, end: 2 })).toThrow();
    });

    test("fades placed music, keys ducking on effects, and leaves source level unnormalized", () => {
        const graph = musicFilterGraph(mix);
        expect(graph).toContain("adelay=1500:all=1");
        expect(graph).toContain("afade=t=in:st=1.5:d=1.5");
        expect(graph).toContain("afade=t=out:st=90:d=3");
        expect(graph).toContain("[music][key]sidechaincompress=threshold=0.03:ratio=4:attack=8:release=350");
        expect(graph).toContain("normalize=0");
        expect(graph).toContain("alimiter=limit=0.79:level=false:latency=true");
    });

    test("uses a finite silent source for silent video and drains unused key with duck disabled", () => {
        const graph = musicFilterGraph({ ...mix, sourceHasAudio: false, duck: false });
        expect(graph).toContain("anullsrc=r=48000:cl=stereo,atrim=duration=93");
        expect(graph).not.toContain("[0:a");
        expect(graph).toContain("[key]anullsink");
        expect(graph).not.toContain("sidechaincompress");
    });

    test("supports no fades and clamps fade duration for a short video", () => {
        expect(musicFilterGraph({ ...mix, fadeIn: 0, fadeOut: 0 })).not.toContain("afade");
        const short = musicFilterGraph({ ...mix, videoSeconds: 1 });
        expect(short).toContain("atrim=start=90.5");
        expect(short).toContain("afade=t=in:st=0:d=1");
        expect(short).toContain("afade=t=out:st=0:d=1");
        expect(() => musicFilterGraph({ ...mix, ratio: 0 })).toThrow();
    });

    test("refuses input overwrite before probing or starting a process", async () => {
        await expect(mixMusic({ video: "same.mp4", music: "music.wav", output: "same.mp4", end: 1 })).rejects.toThrow(
            "differ"
        );
        await expect(renderScore({ score: minimal, output: "out.wav", targetLufs: 0 })).rejects.toThrow("Target");
    });
});

describe("measurement, effects and publishing", () => {
    test("media duration follows the selected picture rather than a longer audio tail", async () => {
        const exec = spyOn(Executor.prototype, "exec").mockResolvedValue({
            success: true,
            exitCode: 0,
            stderr: "",
            stdout: '{"streams":[{"codec_type":"video","duration":"1"},{"codec_type":"audio","duration":"2"}],"format":{"duration":"2"}}',
        });
        try {
            expect(await probeMedia("fixture.mp4")).toEqual({ seconds: 1, video: true, audio: true });
        } finally {
            exec.mockRestore();
        }
    });

    test("an AAC file uses Apple's encoder where FFmpeg has it, and never the noise that lifts the peaks", async () => {
        const listed = {
            success: true,
            exitCode: 0,
            stderr: "",
            stdout: " A..... aac_at               aac (AudioToolbox)",
        };
        const exec = spyOn(Executor.prototype, "exec").mockResolvedValue(listed);
        try {
            expect((await audioCodec("song.m4a")).join(" ")).toContain("-c:a aac_at");
            exec.mockResolvedValue({ ...listed, stdout: " A....D aac                  AAC (Advanced Audio Coding)" });
            expect((await audioCodec("song.m4a")).join(" ")).toContain("-c:a aac -aac_pns 0");
        } finally {
            exec.mockRestore();
        }
    });

    test("refuses an unknown picture duration instead of using an audio tail", async () => {
        const exec = spyOn(Executor.prototype, "exec").mockResolvedValue({
            success: true,
            exitCode: 0,
            stderr: "",
            stdout: '{"streams":[{"codec_type":"video","duration":"N/A"},{"codec_type":"audio","duration":"2"}],"format":{"duration":"2"}}',
        });
        try {
            await expect(probeMedia("fixture.mkv")).rejects.toThrow("video stream duration");
            exec.mockResolvedValue({
                success: true,
                exitCode: 0,
                stderr: "",
                stdout: '{"streams":[{"codec_type":"audio"}],"format":{"duration":"2"}}',
            });
            expect(await probeMedia("fixture.wav")).toEqual({ seconds: 2, video: false, audio: true });
        } finally {
            exec.mockRestore();
        }
    });

    test("cancellation stops an active child before it is released normally", async () => {
        const folder = await mkdtemp(join(tmpdir(), "music-cancel-child-"));
        const ready = join(folder, "ready");
        const release = join(folder, "release");
        const controller = new AbortController();
        const reason = new Error("stop music");
        const script = `import { watch, writeFileSync, existsSync } from "node:fs";
            import { join } from "node:path";
            const folder = process.argv[1];
            const watcher = watch(folder, () => {
                if (existsSync(join(folder, "release"))) { watcher.close(); process.exit(0); }
            });
            setTimeout(() => process.exit(0), 10000);
            writeFileSync(join(folder, "ready"), "ready");`;
        const outcome = withMusicSignal({
            signal: controller.signal,
            run: () => runAudio([process.execPath, "-e", script, folder]),
        }).then(
            () => undefined,
            (error: unknown) => error
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            expect(await waitForPath(ready, { timeoutMs: 5000 })).toBe(true);
            controller.abort(reason);
            const completed = await Promise.race([
                outcome,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error("audio child ignored cancellation")), 3000);
                }),
            ]);
            expect(completed).toBe(reason);
        } finally {
            clearTimeout(timer);
            await writeFile(release, "release");
            await outcome;
            await rm(folder, { recursive: true, force: true });
        }
    });

    test("cancellation between preparation and publication preserves an existing output", async () => {
        const folder = await mkdtemp(join(tmpdir(), "music-cancel-publish-"));
        const output = join(folder, "out.wav");
        const controller = new AbortController();
        try {
            await writeFile(output, "old");
            await expect(
                withMusicSignal({
                    signal: controller.signal,
                    run: () =>
                        publishAudio({
                            output,
                            overwrite: true,
                            prepare: async (temporary) => {
                                await writeFile(temporary, "new");
                                controller.abort(new Error("stop before publication"));
                            },
                        }),
                })
            ).rejects.toThrow("stop before publication");
            expect(await readFile(output, "utf8")).toBe("old");
            expect(await readdir(folder)).toEqual(["out.wav"]);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    });

    test("parses ffmpeg loudness and rejects silence or missing measurement evidence", () => {
        expect(parseLoudness('log\n{"input_i":"-20.04","input_tp":"-6.63"}')).toEqual({
            lufs: -20.04,
            truePeakDb: -6.63,
        });
        expect(() => parseLoudness('{"input_i":"-inf","input_tp":"-inf"}')).toThrow();
        expect(() => parseLoudness("")).toThrow("did not report");
    });

    test("all ten taps are deterministic WAVs with different sample data", () => {
        const hashes = new Set<string>();

        for (const [key] of TAPS) {
            const first = tapAudio(key);
            expect(first).toEqual(tapAudio(key));
            expect(first.subarray(0, 4).toString()).toBe("RIFF");
            expect(first.readUInt32LE(24)).toBe(48000);
            hashes.add(createHash("sha256").update(first).digest("hex"));
        }

        expect(hashes.size).toBe(10);
        expect(tapAudition()).toEqual(tapAudition());
        expect(() => tapAudio("missing")).toThrow("Unknown tap");
    });

    test("never changes an old output after failure and requires explicit replacement", async () => {
        const folder = await mkdtemp(join(tmpdir(), "music-publish-test-"));
        const output = join(folder, "out.wav");

        try {
            await writeFile(output, "old");
            await expect(
                publishAudio({
                    output,
                    overwrite: true,
                    prepare: async (temporary) => {
                        await writeFile(temporary, "partial");
                        throw new Error("encoder failed");
                    },
                })
            ).rejects.toThrow("encoder failed");
            expect(await readFile(output, "utf8")).toBe("old");
            await expect(
                publishAudio({
                    output,
                    prepare: async (temporary) => {
                        await writeFile(temporary, "new");
                    },
                })
            ).rejects.toThrow();
            expect(await readFile(output, "utf8")).toBe("old");
            await publishAudio({
                output,
                overwrite: true,
                prepare: async (temporary) => {
                    await writeFile(temporary, "new");
                },
            });
            expect(await readFile(output, "utf8")).toBe("new");
            expect(await readdir(folder)).toEqual(["out.wav"]);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    });
});

/**
 * The whole render on the real tools: FluidSynth with the pinned GeneralUser GS, then the ffmpeg mastering and the
 * measurement. It needs native tools and a 32 MB asset, so it runs only where they are: RUN_INTEGRATION=1 and
 * MUSIC_TEST_SOUNDFONT naming the pinned .sf2 (`tools music soundfont install` puts it under ~/.genesis-tools/music).
 */
const renderSoundfont = env.get("MUSIC_TEST_SOUNDFONT");
const canRender =
    optIn.integration &&
    renderSoundfont !== undefined &&
    ["fluidsynth", "ffmpeg", "ffprobe"].every((tool) => Bun.which(tool) !== null);

describe.skipIf(!canRender)("a real FluidSynth render", () => {
    test("renders the minimal score to its length and loudness, and the same bytes again", async () => {
        const dir = await mkdtemp(join(tmpdir(), "music-render-"));
        const render = (name: string) =>
            renderScore({ score: minimal, output: join(dir, name), soundfont: renderSoundfont });

        try {
            const first = await render("first.wav");
            const second = await render("second.wav");

            expect(first.soundfontSha256).toBe(PINNED_SOUNDFONT.sha256);
            expect(first.measurement.seconds).toBeCloseTo(minimal.seconds, 1);
            expect(Math.abs(first.measurement.lufs - first.targetLufs)).toBeLessThan(1.5);
            expect(first.measurement.truePeakDb).toBeLessThanOrEqual(-2);
            expect(second.measurement.sha256).toBe(first.measurement.sha256);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }, 120_000);
});

describe("cancellation inside the effect chain and the room", () => {
    test("an aborted operation stops the effect chain and the shared room before they render", async () => {
        const reason = new Error("stop render");
        const controller = new AbortController();
        controller.abort(reason);
        const buffer = stereo(RATE);
        const signal = controller.signal;
        const effects = { drive: { amount: 0.5 } };

        await expect(
            withMusicSignal({
                signal,
                run: () => applyEffects({ buffer, effects, lanes: new Map(), triggers: () => [] }),
            })
        ).rejects.toBe(reason);
        await expect(withMusicSignal({ signal, run: () => room(buffer, { size: 0.5, damp: 0.5 }) })).rejects.toBe(
            reason
        );
    });
});

function tone(hertz: number, seconds: number, level: number): Stereo {
    const buffer = stereo(Math.round(seconds * RATE));

    for (let n = 0; n < buffer.left.length; n++) {
        buffer.left[n] = level * Math.sin((2 * Math.PI * hertz * n) / RATE);
        buffer.right[n] = buffer.left[n];
    }

    return buffer;
}

const energy = (channel: Float32Array, from = 0, to = channel.length) =>
    channel.subarray(from, to).reduce((sum, value) => sum + value * value, 0);
const drumSource = (voice: string, options: Partial<DrumSource> = {}): DrumSource => {
    const source = sourceSchema.parse({ kind: "drum", voice, ...options });

    if (source.kind !== "drum") {
        throw new Error("not a drum source");
    }

    return source;
};

describe("sounds that a program makes", () => {
    test("every drum sounds, stops, and repeats for the same seed", () => {
        const families = new Map(DRUM_NAMES.map((voice) => [voice.split(".")[0], voice]));

        for (const voice of families.values()) {
            const play = () =>
                playDrum({
                    source: drumSource(voice),
                    notes: [{ at: 0, duration: 0.2, midi: 60, velocity: 110 }],
                    samples: RATE * 8,
                    seed: 3,
                });
            const hit = play();
            expect(energy(hit.left)).toBeGreaterThan(0.001);
            expect(energy(hit.left, RATE * 7)).toBeLessThan(1e-6);

            if (voice.startsWith("snare")) {
                expect(Buffer.from(play().left.buffer).equals(Buffer.from(hit.left.buffer))).toBe(true);
            }
        }

        const notes = [{ at: 0, duration: 0.2, midi: 60, velocity: 110 }];
        expect(() => playDrum({ source: drumSource("snare.nope"), notes, samples: 10, seed: 1 })).toThrow(
            "Unknown drum snare.nope; choose kick.punch"
        );
    }, 30_000);

    test("two hits are two takes, and a soft hit is darker and not only quieter", () => {
        const play = (velocities: number[]) =>
            playDrum({
                source: drumSource("snare.crack"),
                notes: velocities.map((velocity, i) => ({ at: i, duration: 0.2, midi: 60, velocity })),
                samples: RATE * velocities.length,
                seed: 5,
            });
        const pair = play([110, 110]).left;
        expect(Buffer.from(pair.slice(0, 4000).buffer).equals(Buffer.from(pair.slice(RATE, RATE + 4000).buffer))).toBe(
            false
        );
        const top = (buffer: Stereo) => {
            const { level } = bandLevels(buffer);
            return level[24] - level[9];
        };
        expect(top(play([125]))).toBeGreaterThan(top(play([25])) + 2);
    });

    test("a sample pack refuses a tempo before it writes a file", async () => {
        const folder = await mkdtemp(join(tmpdir(), "music-pack-"));

        try {
            await expect(exportSamplePack({ folder, bpm: 300 })).rejects.toThrow();
            expect(await readdir(folder)).toEqual([]);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    });

    test("a break fills its bars at its own tempo, repeats, and takes a groove of your own", async () => {
        const record = (hat: string) => {
            const groove = [{ kick: "X.........x.....", snare: "....X.......X...", hat }];
            const source = sourceSchema.parse({ kind: "break", groove, bpm: 160 });

            if (source.kind !== "break") {
                throw new Error("not a break source");
            }

            return recordBreak(source);
        };
        const [first, again, other] = await Promise.all(
            ["x...x...x...x...", "x...x...x...x...", "..x...x...x...x."].map(record)
        );
        expect(first.left.length / RATE).toBeCloseTo((60 / 160) * 4, 2);
        expect(Buffer.from(again.left.buffer).equals(Buffer.from(first.left.buffer))).toBe(true);
        expect(Buffer.from(other.left.buffer).equals(Buffer.from(first.left.buffer))).toBe(false);
        await expect(
            recordBreak({ kind: "break", groove: "nope", kit: "dusty", bpm: 160, room: 0, grit: 0, take: 1 })
        ).rejects.toThrow("Unknown groove nope; choose rush");
    }, 30_000);

    test("a syllable at the very start still has its vowel", async () => {
        const source = sourceSchema.parse({ kind: "singer", words: ["F AO"], layers: 1 });

        if (source.kind !== "singer") {
            throw new Error("not a singer source");
        }

        const at = async (seconds: number) => {
            const notes = [{ at: seconds, duration: 0.08, midi: 57, velocity: 110 }];
            const { left } = await sing({ source, notes, samples: RATE, seed: 2 });
            const from = Math.round(seconds * RATE);
            return energy(left, from, from + RATE / 5);
        };
        // The F alone holds about a tenth of the energy of the syllable.
        expect(await at(0)).toBeGreaterThan((await at(0.5)) * 0.4);
    });

    test("a word keeps its last consonant when the next one follows at once", async () => {
        const hiss = async (first: string) => {
            const source = sourceSchema.parse({ kind: "singer", words: [first, "M N AA"], layers: 1, breath: 0 });

            if (source.kind !== "singer") {
                throw new Error("not a singer source");
            }

            const notes = [0.5, 1].map((at) => ({ at, duration: 0.5, midi: 57, velocity: 110 }));
            const { left } = await sing({ source, notes, samples: RATE * 2, seed: 2 });
            // The step from sample to sample is large in an S and small in a vowel.
            const steps = left.map((sample, n) => sample - (left[n - 1] ?? 0));
            return energy(steps, RATE * 0.7, RATE * 1.1);
        };
        expect(await hiss("AA S")).toBeGreaterThan((await hiss("AA")) * 2);
    });

    test("a long rim keeps its tail, and a filter rings out after its note", async () => {
        const notes = [{ at: 0, duration: 0.2, midi: 60, velocity: 110 }];
        const rim = playDrum({ source: drumSource("rim", { decay: 8, vary: 0 }), notes, samples: RATE, seed: 1 });
        expect(energy(rim.left, RATE * 0.2, RATE * 0.4)).toBeGreaterThan(0.01);

        const patch = resolvePatch({
            oscillators: [{ wave: "saw" }],
            envelope: { attack: 0.001, decay: 0.01, sustain: 1, release: 0.002 },
            filter: { type: "lowpass", cutoff: 80, q: 8 },
        });
        const { left } = await renderSynth({ patch, notes, samples: RATE * 2, seed: 1 });
        const end = left.findLastIndex((sample) => sample !== 0);
        expect(Math.abs(left[end])).toBeLessThan(1e-4);
    });

    test("a filter envelope ends during a rest, so that the next note opens like the first", async () => {
        const patch = resolvePatch({
            mono: true,
            oscillators: [{ wave: "saw" }],
            envelope: { attack: 0.001, decay: 0.01, sustain: 1, release: 0.01 },
            filter: {
                type: "lowpass",
                cutoff: 100,
                envelope: { attack: 0.3, decay: 0.1, sustain: 1, release: 0.5 },
                envelopeOctaves: 6,
            },
        });
        const notes = [0, 3].map((at) => ({ at, duration: 0.6, midi: 45, velocity: 100 }));
        const { left } = await renderSynth({ patch, notes, samples: RATE * 4, seed: 1 });
        const steps = left.map((sample, n) => sample - (left[n - 1] ?? 0));
        const first = energy(steps, RATE * 0.02, RATE * 0.06);
        expect(energy(steps, RATE * 3.02, RATE * 3.06)).toBeLessThan(first * 3);
    });

    test("a singer needs a vowel to hold, and names the sounds they know", async () => {
        const perform = (words: string[]) => {
            const source = sourceSchema.parse({ kind: "singer", words });

            if (source.kind !== "singer") {
                throw new Error("not a singer source");
            }

            return sing({ source, notes: [{ at: 0, duration: 0.4, midi: 57, velocity: 100 }], samples: RATE, seed: 1 });
        };
        const line = await perform(["F AO L"]);
        expect(energy(line.left)).toBeGreaterThan(0.1);
        expect(line.left.every(Number.isFinite)).toBe(true);
        await expect(perform(["S T"])).rejects.toThrow("has no vowel to sing");
        await expect(perform(["QQ"])).rejects.toThrow('Unknown sound QQ in "QQ"');
    });

    test("a wavetable stays under full scale and has no octave that aliases", () => {
        for (const name of TABLE_NAMES) {
            const table = wavetable(name);

            for (const position of [0, 0.37, 1]) {
                const buffer = stereo(RATE / 2);

                for (let n = 0; n < buffer.left.length; n++) {
                    const cycles = (n * 2093) / RATE;
                    buffer.left[n] = table.read(cycles % 1, position, Wavetable.level(2093 / RATE));
                    buffer.right[n] = buffer.left[n];
                }

                expect(peakOf(buffer)).toBeLessThanOrEqual(1.6);
                // Everything a 2093 Hz tone holds under its first harmonic is an alias.
                expect(Math.max(...bandLevels(buffer).level.slice(0, 14))).toBeLessThan(-40);
            }
        }

        expect(() => wavetable("nope")).toThrow("Unknown wavetable nope");
    });
});

describe("the mixing desk", () => {
    test("reads a 1 kHz tone at -23 dBFS as -23 LUFS, and silence as nothing", () => {
        // EBU Tech 3341, case 1.
        expect(loudness(tone(997, 5, 10 ** (-23 / 20))).lufs ?? 0).toBeCloseTo(-23, 1);
        expect(loudness(stereo(RATE)).lufs).toBeNull();
    });

    test("every device keeps the sound finite, and a trim sets its level", async () => {
        const chains: Device[][] = [
            [{ kind: "ott", depth: 1 }],
            [{ kind: "clip", over: 6 }],
            [{ kind: "tape", wow: 0.5, drive: 6 }],
            [{ kind: "transient", attack: 6, sustain: -6 }],
            [{ kind: "phaser", rate: 0.5, depth: 2, feedback: 0.7 }],
            [{ kind: "comb", frequency: 220, feedback: 0.9, mix: 0.5 }],
            [{ kind: "hall", size: 0.5, damp: 0.4, decay: 1, mix: 0.5, gate: 120 }],
        ];

        for (const chain of chains) {
            const buffer = tone(220, 1, 0.4);
            await applyChain(buffer, chain);
            expect(buffer.left.every(Number.isFinite)).toBe(true);
            applyTrim(buffer, { peak: -6 });
            expect(20 * Math.log10(peakOf(buffer))).toBeCloseTo(-6, 1);
        }

        const loud = tone(500, 2, 0.05);
        applyTrim(loud, { lufs: -14 });
        expect(loudness(loud).lufs ?? 0).toBeCloseTo(-14, 1);
    });

    const drums = scoreSchema.parse({
        ...minimal,
        seconds: 2,
        end: 2,
        parts: ["kick.punch", "snare.crack", "hat.closed"].map((voice, i) => ({
            name: voice,
            source: { kind: "drum", voice },
            volume: 127,
            bus: "drums",
            notes: [{ at: i * 0.5, duration: 0.2, midi: 60, velocity: 110 }],
        })),
        buses: [{ name: "drums", chain: [{ kind: "clip", over: 3 }], trim: { peak: -3 } }],
    });

    test("ducked echoes wait for the gap: quiet under the sound, there after it", async () => {
        const play = async (duck: number) => {
            const buffer = stereo(RATE * 2);
            const note = tone(300, 1, 0.5);
            buffer.left.set(note.left);
            buffer.right.set(note.right);
            await applyChain(buffer, [{ kind: "delay", time: 0.25, feedback: 0.5, mix: 0.6, duck }]);
            // What the device added to the dry note, while it plays and after it.
            const under = buffer.left.subarray(RATE / 2, RATE).map((value, n) => value - note.left[RATE / 2 + n]);
            return { under: energy(under), after: energy(buffer.left, RATE * 1.3, RATE * 2) };
        };
        const [plain, ducked] = [await play(0), await play(0.9)];
        expect(ducked.under).toBeLessThan(plain.under * 0.05);
        expect(ducked.after).toBeGreaterThan(plain.after * 0.3);
    });

    test("a dry drive changes nothing, and the loudness range counts a quiet half", async () => {
        const buffer = tone(300, 0.2, 0.4);
        const before = buffer.left.slice();
        await applyEffects({
            buffer,
            effects: { drive: { amount: 12, mix: 0 } },
            lanes: new Map(),
            triggers: () => [],
        });
        expect(buffer.left).toEqual(before);

        const halves = tone(997, 30, 10 ** (-10 / 20));
        halves.left.fill(0, RATE * 15);
        halves.right.fill(0, RATE * 15);
        const quiet = tone(997, 15, 10 ** (-28 / 20));
        halves.left.set(quiet.left, RATE * 15);
        halves.right.set(quiet.right, RATE * 15);
        expect(loudness(halves).range).toBeCloseTo(18, 0);
    });

    test("a master chain needs the stem mixer, and a duck may name a part that never plays", () => {
        expect(needsStems(minimal)).toBe(false);
        expect(needsStems(scoreSchema.parse({ ...minimal, master: { chain: [{ kind: "clip", over: 3 }] } }))).toBe(
            true
        );

        const track = grid(120, ["kick", "sub"]);
        track.put("sub", 0, 0, 4, 36, 100);
        const source = drumSource("kick.punch");
        const parts = track.parts({
            kick: { source },
            sub: { source, effects: { duck: { by: ["kick"], depth: 1, release: 100 } } },
        });
        expect(scoreSchema.safeParse({ ...minimal, parts }).success).toBe(true);
    });

    test("a soft hit after a rest has its gated tail, and a hit at the very start is as loud as a later one", async () => {
        const hit = (buffer: Stereo, at: number, level: number) => {
            for (let n = 0; n < RATE * 0.1; n++) {
                const sample = Math.sin(n * 0.2) * level * (1 - n / (RATE * 0.1));
                buffer.left[Math.round(at * RATE) + n] = sample;
                buffer.right[Math.round(at * RATE) + n] = sample;
            }

            return buffer;
        };
        const gated = hit(hit(stereo(RATE * 6), 0, 0.8), 4, 0.08);
        await applyChain(gated, [{ kind: "hall", mix: 1, decay: 2, size: 0.8, gate: 300 }]);
        expect(energy(gated.left, RATE * 4.15, RATE * 4.25)).toBeGreaterThan(1e-9);
        expect(energy(gated.left, RATE * 5, RATE * 5.5)).toBe(0);

        const early = loudness(hit(stereo(RATE * 3), 0, 0.5)).reach ?? 0;
        const late = loudness(hit(stereo(RATE * 3), 1, 0.5)).reach ?? 0;
        expect(Math.abs(early - late)).toBeLessThan(0.2);
    });

    test("a closed pool ends the jobs that wait, so that a failed render does not hold the process", async () => {
        const pool = new StemPool(2);
        const jobs = [1, 2, 3].map(() =>
            pool.run({ kind: "bus", bus: { name: "bus" }, buffer: stereo(RATE * 60), triggers: {} })
        );
        const ends = Promise.allSettled(jobs);
        await Promise.resolve();
        pool.close();
        expect((await ends).map(({ status }) => status)).toEqual(["rejected", "rejected", "rejected"]);

        const inline = new StemPool(1);
        const job = inline.run({ kind: "bus", bus: { name: "bus" }, buffer: stereo(RATE), triggers: {} });
        inline.close();
        await expect(job).rejects.toThrow("closed");
    });

    test("a bus takes its parts, sets one level for them, and one thread or four make the same sound", async () => {
        const render = (threads: number) => mixScore({ score: drums, folder: "/", soundfont: "", threads });
        const one = await render(1);
        const four = await render(4);
        expect(20 * Math.log10(peakOf(one))).toBeCloseTo(-3, 1);
        expect(Buffer.from(four.left.buffer).equals(Buffer.from(one.left.buffer))).toBe(true);
        // Four threads start here, and on a loaded machine that alone can take more than the usual five seconds.
    }, 30_000);

    test("refuses a part on a bus that the score does not have", () => {
        expect(() => scoreSchema.parse({ ...drums, buses: [] })).toThrow("drums");
    });

    test("a passage starts at zero, keeps its lanes at the value they had, and drops the rest", () => {
        const score = scoreSchema.parse({
            ...drums,
            parts: [
                {
                    ...drums.parts[0],
                    notes: drums.parts.flatMap((part) => part.notes),
                    lanes: [
                        {
                            target: "level",
                            points: [
                                [0, 0],
                                [2, -20],
                            ],
                        },
                    ],
                },
            ],
        });
        const cut = excerpt(score, { from: 0.4, to: 1.2 });
        expect(cut.seconds).toBeCloseTo(0.8);
        expect(cut.parts[0].notes.map((note) => Number(note.at.toFixed(3)))).toEqual([0.1, 0.6]);
        expect(cut.parts[0].lanes?.[0].points[0][1]).toBeCloseTo(-4);
        expect(() => excerpt(score, { from: 3, to: 4 })).toThrow("inside the 2.0 s");
    });

    test.skipIf(!Bun.which("ffmpeg"))(
        "the analyser hears a tone in its own band and calls a missing low end by name",
        async () => {
            const dir = await mkdtemp(join(tmpdir(), "music-analyze-"));

            try {
                const wav = join(dir, "tone.wav");
                await writeFloatWav(wav, tone(1000, 2, 0.5));
                const report = await analyzeTrack({ file: wav });
                const short = bandLevels(tone(1000, 0.2, 0.5));
                expect(Math.max(...short.level)).toBeGreaterThan(-3);
                const loudest = report.bands.reduce((best, band) => (band.db > best.db ? band : best));
                expect(loudest.hz).toBeGreaterThan(890);
                expect(loudest.hz).toBeLessThan(1130);
                expect(report.notes.join("\n")).toMatch(/50 Hz stands \d+ dB under/);
                await writeFloatWav(wav, stereo(RATE));
                expect((await analyzeTrack({ file: wav })).passage.lufs).toBeNull();
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        }
    );
});

describe("theory", () => {
    test("degrees walk through octaves, and chords stack thirds", () => {
        const key = new Key(29, "minor");
        expect([0, 2, 7, -1].map((degree) => key.note(degree))).toEqual([29, 32, 41, 27]);
        expect(key.chord(0, 4, 2)).toEqual([53, 56, 60, 63]);
    });

    test("voice leading keeps every chord in the window and moves no voice more than a fourth", () => {
        const key = new Key(29, "minor");
        const led = leadVoices([0, 5, 2, 6, 3].map((degree) => key.chord(degree, 4, 2)));

        for (const [i, tones] of led.entries()) {
            expect(tones).toHaveLength(4);
            expect(Math.min(...tones)).toBeGreaterThanOrEqual(52);
            expect(Math.max(...tones)).toBeLessThanOrEqual(76);

            if (i > 0) {
                const moves = tones.map((note, voice) => Math.abs(note - led[i - 1][voice]));
                expect(Math.max(...moves)).toBeLessThanOrEqual(7);
            }
        }

        expect(leadVoices([[63], [68], [73], [73, 73]], 52, 76).at(-1)).toEqual([61, 73]);
    });
});

describe("a whole song from a style and a number", () => {
    test("every style writes a full song that is the same for the same seed and another for the next", () => {
        for (const style of STYLE_NAMES) {
            const song = composeSong({ style, seed: 4 });
            expect(song.seconds).toBeGreaterThan(280);
            expect(composeSong({ style, seed: 4 })).toEqual(song);
            expect(composeSong({ style, seed: 5 }).parts.map((part) => part.notes)).not.toEqual(
                song.parts.map((part) => part.notes)
            );
            expect(composeSong({ style, seed: 4, length: "short" }).seconds).toBeLessThan(200);
        }
    });

    test("nothing in a song or in the drum tracks comes from a file, and the sub stays where a club can play it", () => {
        const songs = STYLE_NAMES.flatMap((style) => [1, 2, 3].map((seed) => composeSong({ style, seed })));

        for (const score of [...songs, builtinScore("Orbit"), builtinScore("Tremor"), builtinScore("Halo")]) {
            expect(score.parts.filter((part) => ["sample", "soundfont"].includes(part.source.kind))).toEqual([]);
        }

        for (const song of songs) {
            const sub = song.parts.find((part) => part.name === "sub")?.notes.map((note) => note.midi) ?? [];
            expect(sub.length).toBeGreaterThan(50);
            expect(Math.min(...sub)).toBeGreaterThanOrEqual(26);
            expect(Math.max(...sub)).toBeLessThanOrEqual(43);
        }
    });

    test("a long sung or belled note belongs to the chord that plays under it", () => {
        for (const style of ["liquid", "jungle"]) {
            for (const length of ["full", "short"] as const) {
                const score = composeSong({ style, seed: 5, length });
                const step = 60 / score.bpm / 4;
                const notesOf = (name: string) => score.parts.find((part) => part.name === name)?.notes ?? [];
                const strings = notesOf("strings");
                const long = [...notesOf("voice"), ...notesOf("glass")].filter((note) => note.duration > step * 4.5);
                const wrong = long.filter((note) => {
                    const at = note.at + step / 2;
                    const chord = strings.filter((tone) => tone.at <= at && tone.at + tone.duration > at);
                    return chord.length > 0 && !chord.some((tone) => (tone.midi - note.midi) % 12 === 0);
                });
                expect(long.length).toBeGreaterThan(10);
                expect(wrong).toEqual([]);
            }
        }
    });

    test("a passage holds a lane until the step on its last moment", () => {
        const points: [number, number][] = [
            [0, 0],
            [1, 0],
            [1, -20],
            [2, -20],
        ];
        const part = { ...minimal.parts[0], lanes: [{ target: "level" as const, points }] };
        const lane = excerpt({ ...minimal, parts: [part] }, { from: 0, to: 1 }).parts[0].lanes?.[0];
        expect(new Curve(lane?.points ?? []).at(0.9)).toBe(0);
    });

    test("every pass of the tune in Orbit starts its sentence again", () => {
        const voice = builtinScore("Orbit").parts.find(({ name }) => name === "voice");

        if (voice?.source.kind !== "singer") {
            throw new Error("no singer");
        }

        const text = voice.source.words.join(" ").replaceAll("T EY K M IY", "|").split("|").slice(1);
        expect(voice.source.words).toHaveLength(voice.notes.length);
        expect(text.every((line) => line.startsWith(" D AW N T UW DH AH D IY P"))).toBe(true);
        expect(text.length).toBeGreaterThan(5);
    });

    test("a passage of a song keeps each word on its note", () => {
        const score = composeSong({ style: "liquid", seed: 5 });
        const sung = (from: number) => {
            const part = excerpt(score, { from, to: from + 30 }).parts.find(({ name }) => name === "voice");

            if (part?.source.kind !== "singer") {
                throw new Error("no singer");
            }

            const { words } = part.source;
            return part.notes.map((note, i) => `${(note.at + from).toFixed(2)} ${words[i % words.length]}`);
        };
        const whole = sung(100);
        expect(sung(112).slice(0, 5)).toEqual(whole.filter((line) => Number.parseFloat(line) >= 112).slice(0, 5));
    });

    test("a singer gets one word for each note", () => {
        for (const style of STYLE_NAMES) {
            const sung = composeSong({ style, seed: 2 }).parts.filter((part) => part.source.kind === "singer");
            expect(sung.length).toBeGreaterThan(0);

            for (const { source, notes } of sung) {
                expect(source.kind === "singer" ? source.words.length : 0).toBe(notes.length);
            }
        }
    });

    test("the key moves the root, and a wrong style or key says what to write", () => {
        const root = (key: string) =>
            Math.min(
                ...(composeSong({ style: "neuro", key }).parts.find((part) => part.name === "drone")?.notes ?? []).map(
                    (note) => note.midi % 12
                )
            );
        expect(composeSong({ style: "Jump Up", key: "g#" }).title).toContain("(jump-up, g# minor)");
        expect(root("F")).not.toBe(root("A"));
        expect(() => composeSong({ style: "polka" })).toThrow("choose liquid, neuro, jump-up, jungle");
        expect(() => composeSong({ style: "neuro", key: "H" })).toThrow("H is not a note name");
    });
});
