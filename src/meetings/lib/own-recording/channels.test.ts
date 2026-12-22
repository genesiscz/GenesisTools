import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SoundPiece, SoundTrack } from "../sound";
import { DECODE_RATE, noise, writePcm16 } from "../testing/signals";
import { measureOwnChannels, readOwnChannels } from "./channels";
import { ECHO_CELL_SEC, ECHO_RATE, echoShares } from "./echo-path";
import { OWN_CHANNELS_FILE } from "./files";
import { FrameModelListener, type Listener, SPEECH_RATE, type Stretch } from "./listen";

const ROOM_HZ = 330;
const CALL_HZ = 520;

type Part = readonly [fromSec: number, toSec: number, hz: number, gain: number, delaySec?: number];

/** Tones at the given times. Two people are two tones, and an echo is the other one's tone, later and weaker. */
function tones(seconds: number, parts: readonly Part[]): Float32Array {
    const samples = new Float32Array(seconds * DECODE_RATE);
    for (const [fromSec, toSec, hz, gain, delaySec = 0] of parts) {
        for (let i = Math.round((fromSec + delaySec) * DECODE_RATE); i < (toSec + delaySec) * DECODE_RATE; i++) {
            samples[i] = (samples[i] ?? 0) + gain * Math.sin(2 * Math.PI * hz * (i / DECODE_RATE - delaySec));
        }
    }

    return samples;
}

/** Hears every tone as speech. The echo is the real measurement, in its child process. */
class ToneListener implements Listener {
    readonly id = new FrameModelListener().id;
    readonly heard: number[] = [];

    available() {
        return true;
    }

    async speech(clips: readonly Float32Array[]): Promise<Stretch[][]> {
        this.heard.push(clips.length);
        const cell = SPEECH_RATE / 10;
        return clips.map((clip) =>
            Array.from({ length: Math.floor(clip.length / cell) }, (_, index) => index).flatMap((index): Stretch[] =>
                clip.subarray(index * cell, (index + 1) * cell).some((value) => Math.abs(value) > 0.01)
                    ? [[index / 10, (index + 1) / 10]]
                    : []
            )
        );
    }

    echo(...args: Parameters<Listener["echo"]>) {
        return new FrameModelListener().echo(...args);
    }
}

describe("the echo of the call in the room", () => {
    const seconds = 12;
    const call = noise(seconds * ECHO_RATE, 7);
    const voice = noise(seconds * ECHO_RATE, 11);
    /** The loudspeakers after 80 ms, and two walls after that. */
    const room = call.map(
        (_, i) => 0.3 * (call[i - 160] ?? 0) - 0.2 * (call[i - 290] ?? 0) + 0.1 * (call[i - 410] ?? 0)
    );
    const cell = (sec: number) => sec / ECHO_CELL_SEC;

    test("a room response explains the echo, and not a voice over it", () => {
        const from = 8 * ECHO_RATE;
        const shares = echoShares(
            room.map((value, i) => value + (i >= from ? 0.5 * voice[i]! : 0)),
            call
        );
        expect(shares).toHaveLength(cell(seconds));
        expect(Math.min(...shares.slice(cell(1), cell(7)))).toBeGreaterThan(0.8);
        expect(Math.max(...shares.slice(cell(9)))).toBeLessThan(0.5);
    });

    test("a silent call explains nothing", () => {
        expect(new Set(echoShares(voice, new Float32Array(voice.length)))).toEqual(new Set([0]));
    });
});

describe.skipIf(!Bun.which("ffmpeg"))("speech on our own tracks", () => {
    let folder: string;

    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), "own-channels-"));
        mkdirSync(join(folder, "audio"));
    });

    afterEach(() => {
        rmSync(folder, { recursive: true, force: true });
    });

    async function piece(name: string, zeroSec: number, samples: Float32Array, unheard?: SoundPiece["unheard"]) {
        const path = join(folder, "audio", `${name}.wav`);
        await writePcm16(path, [samples]);
        return { path, zeroSec, durationSec: samples.length / DECODE_RATE, ...(unheard ? { unheard } : {}) };
    }

    function track(kind: "mic-raw" | "system", pieces: SoundPiece[]): SoundTrack {
        return {
            kind,
            seat: kind === "system" ? "call" : "mic",
            processing: "raw",
            from: { kind: "recorder" },
            pieces,
            clock: "stamp",
        };
    }

    const rounded = (sec: number) => Math.round(sec * 2) / 2;
    const spoken = (found: ReturnType<typeof readOwnChannels>, channel: "mic" | "system") =>
        found?.segments
            .filter((segment) => segment.channel === channel)
            .map(({ startSec, endSec }) => [rounded(startSec), rounded(endSec)]);

    test("echo is the call's, two voices stay on both tracks, and a muted span is not silence", async () => {
        const mic = await piece(
            "mic-1",
            100,
            tones(30, [
                [1, 5, ROOM_HZ, 0.3],
                [8, 13, CALL_HZ, 0.08, 0.1],
                [16, 20, CALL_HZ, 0.08, 0.1],
                [16, 20, ROOM_HZ, 0.3],
            ]),
            [[24, 28]]
        );
        const call = await piece(
            "call-1",
            100,
            tones(30, [
                [8, 13, CALL_HZ, 0.3],
                [16, 20, CALL_HZ, 0.3],
                [25, 27, CALL_HZ, 0.3],
            ])
        );
        const tracks = [track("mic-raw", [mic]), track("system", [call])];
        expect(readOwnChannels(folder, tracks)).toBeUndefined();

        const found = await measureOwnChannels({ folder, tracks, listener: new ToneListener() });
        expect(spoken(found, "mic")).toEqual([
            [101, 105],
            [116, 120],
        ]);
        expect(spoken(found, "system")).toEqual([
            [108, 113],
            [116, 120],
            [125, 127],
        ]);
        expect(found?.coverage).toEqual([
            { fromSec: 100, toSec: 124 },
            { fromSec: 128, toSec: 130 },
        ]);
        expect(readOwnChannels(folder, tracks)).toEqual(found);
    });

    test("a new piece measures only itself, a changed file is measured again, and a corrected clock measures nothing", async () => {
        const listener = new ToneListener();
        const minute = (at: number) => tones(6, [[at, at + 2, ROOM_HZ, 0.3]]);
        const quiet = new Float32Array(6 * DECODE_RATE);
        const mics = [await piece("mic-1", 0, minute(1))];
        const calls = [await piece("call-1", 0, quiet)];
        const tracks = () => [track("mic-raw", mics), track("system", calls)];
        await measureOwnChannels({ folder, tracks: tracks(), listener });
        expect(listener.heard).toEqual([2]);

        mics.push(await piece("mic-2", 6, minute(3)));
        calls.push(await piece("call-2", 6, quiet));
        const grown = await measureOwnChannels({ folder, tracks: tracks(), listener });
        expect(listener.heard).toEqual([2, 2]);
        expect(spoken(grown, "mic")).toEqual([
            [1, 3],
            [9, 11],
        ]);

        const later = [mics, calls].map((pieces) => pieces.map((one) => ({ ...one, zeroSec: one.zeroSec + 2 })));
        const shifted = [track("mic-raw", later[0]!), track("system", later[1]!)];
        const moved = await measureOwnChannels({ folder, tracks: shifted, listener });
        expect(listener.heard).toEqual([2, 2]);
        expect(spoken(moved, "mic")).toEqual([
            [3, 5],
            [11, 13],
        ]);

        await piece("mic-1", 0, tones(7, [[4, 5, ROOM_HZ, 0.3]]));
        expect(spoken(readOwnChannels(folder, tracks()), "mic")).toEqual([[9, 11]]);
        const again = await measureOwnChannels({ folder, tracks: tracks(), listener });
        expect(listener.heard).toEqual([2, 2, 1]);
        expect(spoken(again, "mic")).toEqual([
            [4, 5],
            [9, 11],
        ]);
    });

    test("a step of the clock moves the speech after it, drops what has no place, and measures nothing again", async () => {
        const listener = new ToneListener();
        const quiet = new Float32Array(6 * DECODE_RATE);
        const firstMic = await piece("mic-1", 0, tones(6, [[1, 3, ROOM_HZ, 0.3]]));
        const firstCall = await piece("call-1", 0, quiet);
        const mic = await piece(
            "mic-2",
            6,
            tones(30, [
                [2, 4, ROOM_HZ, 0.3],
                [12, 14, ROOM_HZ, 0.3],
                [22, 24, CALL_HZ, 0.08, 0.1],
            ])
        );
        const call = await piece("call-2", 6, tones(30, [[22, 24, CALL_HZ, 0.3]]));
        const whole = [track("mic-raw", [firstMic, mic]), track("system", [firstCall, call])];
        await measureOwnChannels({ folder, tracks: whole, listener });
        expect(listener.heard).toEqual([4]);
        const echo = spyOn(listener, "echo");

        // The source did not record from second 16 to second 26.
        const uncut = (one: SoundPiece): SoundPiece => ({
            ...one,
            stretch: { fromSec: 0, toSec: 6, recordedZeroSec: 0 },
        });
        const cut = (one: SoundPiece): SoundPiece[] => [
            { ...one, stretch: { fromSec: 0, toSec: 10, recordedZeroSec: 6 } },
            { ...one, zeroSec: -4, stretch: { fromSec: 20, toSec: 30, recordedZeroSec: 6 } },
        ];
        const tracks = [
            track("mic-raw", [uncut(firstMic), ...cut(mic)]),
            track("system", [uncut(firstCall), ...cut(call)]),
        ];
        const found = await measureOwnChannels({ folder, tracks, listener });
        expect(listener.heard).toEqual([4]);
        expect(echo).not.toHaveBeenCalled();
        expect(spoken(found, "mic")).toEqual([
            [1, 3],
            [8, 10],
        ]);
        expect(spoken(found, "system")).toEqual([[18, 20]]);
        expect(found?.coverage).toEqual([{ fromSec: 0, toSec: 26 }]);
    });

    test("a damaged file counts as not measured, and a track that does not decode is not covered", async () => {
        const listener = new ToneListener();
        const mic = await piece("mic-1", 0, tones(6, [[1, 3, ROOM_HZ, 0.3]]));
        const broken = { ...mic, path: join(folder, "audio", "call-1.m4a") };
        await Bun.write(broken.path, "not a sound");
        const tracks = [track("mic-raw", [mic]), track("system", [broken])];
        const found = await measureOwnChannels({ folder, tracks, listener });
        expect(spoken(found, "mic")).toEqual([[1, 3]]);
        expect(found?.coverage).toEqual([]);

        await Bun.write(join(folder, OWN_CHANNELS_FILE), '{"version":1,');
        expect(readOwnChannels(folder, tracks)).toBeUndefined();
    });
});
