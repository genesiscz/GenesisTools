import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingEvidence } from "@genesiscz/utils/meetings/sources";
import { Storage } from "@genesiscz/utils/storage/storage";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { OpenedMeeting } from "../opened-meeting";
import { meetingsHandlers } from "../service/handlers";
import { appendAudioRow, type SoundPiece, type SoundTrack } from "../sound";
import { saveSoundClock } from "../sound-clock";
import { sourceRefOf } from "../sources";
import { DECODE_RATE, noise, writePcm16 } from "../testing/signals";
import { correctedTranscriptRead } from "../window-reads";
import { prepareOwnRecording } from "./after-recording";
import { measureOwnChannels, readOwnChannels } from "./channels";
import { ECHO_CELL_SEC, ECHO_RATE, echoShares } from "./echo-path";
import { withoutEcho } from "./echo-words";
import { OWN_CHANNELS_FILE, OWN_TRANSCRIPT_FILE } from "./files";
import { inLanguages, type LanguageShares, languageOfStretch, languagesOfSides } from "./language";
import { FrameModelListener, type Listener, SPEECH_RATE, type Stretch } from "./listen";
import { appendCallReading } from "./readings";
import { ownRecordingSource } from "./source";
import { TrackSound } from "./track-sound";
import { writeTwoChannels } from "./two-channels";
import { UnreadFiles, unreadSentence } from "./unread";
import { clipsOf, lineNotes, planOwnWords, readOwnWords, transcribeOwnRecording } from "./words";
import { type OpenSpeechWriter, openModelWriter } from "./write-down";
import { LanguageEar } from "./write-down-worker";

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
        expect(found?.callLost).toEqual([]);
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

    test("a call piece that ended just before a microphone piece is still compared with it, the echo comes late", async () => {
        const listener = new ToneListener();
        const quiet = new Float32Array(6 * DECODE_RATE);
        const mics = [await piece("mic-1", 0, quiet), await piece("mic-2", 6, quiet)];
        const calls = [await piece("call-1", 0, quiet)];
        await measureOwnChannels({ folder, tracks: [track("mic-raw", mics), track("system", calls)], listener });

        const saved = SafeJSON.parse(readFileSync(join(folder, OWN_CHANNELS_FILE), "utf8")) as {
            pieces: Array<{ file: string; echo?: { against: string[] } }>;
        };
        expect(saved.pieces.find(({ file }) => file === "audio/mic-2.wav")?.echo?.against).toEqual([
            "audio/call-1.wav",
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
        // The microphone may hold the call there, also when the file is gone. A meeting in a room has no call to lose.
        const lost = [{ fromSec: 0, toSec: 6 }];
        expect(found?.callLost).toEqual(lost);
        const gone = track("system", [{ ...broken, path: join(folder, "audio", "gone.m4a") }]);
        expect(readOwnChannels(folder, [tracks[0]!, gone])?.callLost).toEqual(lost);
        expect(readOwnChannels(folder, [tracks[0]!])?.callLost).toEqual([]);

        await Bun.write(join(folder, OWN_CHANNELS_FILE), '{"version":1,');
        expect(readOwnChannels(folder, tracks)).toBeUndefined();
    });

    test("each piece holds only the seconds of its stretch, and a file that does not decode throws", async () => {
        const made = await piece(
            "stepped",
            0,
            tones(30, [
                [0, 10, ROOM_HZ, 0.1],
                [10, 20, ROOM_HZ, 0.2],
                [20, 30, ROOM_HZ, 0.3],
            ])
        );
        const sound = new TrackSound([
            { ...made, stretch: { fromSec: 0, toSec: 10, recordedZeroSec: 0 } },
            { ...made, zeroSec: -4, stretch: { fromSec: 20, toSec: 30, recordedZeroSec: 0 } },
        ]);
        const samples = await sound.samples(0, 30);
        const loudest = (sec: number) =>
            Math.max(...samples.subarray(sec * SPEECH_RATE, (sec + 1) * SPEECH_RATE).map(Math.abs));

        expect([5, 12, 18, 28].map((sec) => Math.round(loudest(sec) * 10) / 10)).toEqual([0.1, 0, 0.3, 0]);

        const broken = join(folder, "audio", "broken.m4a");
        writeFileSync(broken, "no sound at all");
        await expect(new TrackSound([{ path: broken, zeroSec: 0, durationSec: 5 }]).samples(0, 5)).rejects.toThrow();
    });

    test.skipIf(!Bun.which("ffmpeg"))("an encoder that stalls ends at the deadline", async () => {
        const gone = { path: join(folder, "audio", "gone.m4a"), zeroSec: 0, durationSec: 120 };
        const stalled = writeTwoChannels({
            folder,
            sourceMeetingId: "stalled",
            tracks: [track("mic-raw", [gone])],
            encoder: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
            deadlineMs: 500,
        });

        await expect(stalled).rejects.toThrow("did not write the two channels");
    });

    test.skipIf(!Bun.which("ffmpeg"))(
        "an encoder that stops early says why, not only that the pipe broke",
        async () => {
            const gone = { path: join(folder, "audio", "gone.m4a"), zeroSec: 0, durationSec: 600 };
            const failed = writeTwoChannels({
                folder,
                sourceMeetingId: "failed",
                tracks: [track("mic-raw", [gone])],
                encoder: ["/bin/sh", "-c", "echo 'no space left' >&2; exit 3"],
            });

            await expect(failed).rejects.toThrow(/exit 3\): no space left/);
        }
    );
});

/** Writes each tone down as the name of who makes it, and counts the clips and the models. */
function toneWriter(options: { failsAt?: number } = {}) {
    const seen = { clips: 0, opened: 0, closed: 0 };
    const open: OpenSpeechWriter = () => {
        seen.opened += 1;
        return {
            write: async (samples) => {
                seen.clips += 1;

                if (seen.clips === options.failsAt) {
                    throw new Error("the model stopped");
                }

                const cell = SPEECH_RATE / 10;
                const loud = Array.from({ length: Math.floor(samples.length / cell) }, (_, index) =>
                    samples.subarray(index * cell, (index + 1) * cell).some((value) => Math.abs(value) > 0.02)
                );
                return loud.flatMap((now, index) => {
                    if (!now || loud[index - 1]) {
                        return [];
                    }

                    const length = loud.slice(index).findIndex((later) => !later);
                    const end = length < 0 ? loud.length : index + length;
                    const part = samples.subarray((index + 1) * cell, (end - 1) * cell);
                    const crossings = part.filter((value, at) => at > 0 && value > 0 !== part[at - 1]! > 0).length;
                    const hz = crossings / 2 / (part.length / SPEECH_RATE);
                    return [{ text: hz > 400 ? "call" : "room", fromSec: index / 10, toSec: end / 10 }];
                });
            },
            languages: async () => ({}),
            close: () => {
                seen.closed += 1;
            },
        };
    };
    return { seen, open };
}

describe("speech in clips", () => {
    const heard = (startSec: number, endSec: number, channel: "mic" | "system" = "mic") => ({
        startSec,
        endSec,
        channel,
    });

    test("a clip fills up to 28 s, a long silence in it is one second, and the other side has its own clips", () => {
        const clips = clipsOf(
            [heard(1, 3), heard(2, 9, "system"), heard(60, 70), heard(70.3, 80), heard(90, 101)],
            "mic"
        );
        expect(clips.map(({ parts }) => parts.map(({ fromSec, toSec }) => [fromSec, toSec]))).toEqual([
            [
                [0.8, 3.2],
                [59.8, 80.2],
            ],
            [[89.8, 101.2]],
        ]);
        expect(clips[0]!.parts[1]!.atSec).toBeCloseTo(3.4);
        expect(clips[0]!.seconds).toBeCloseTo(23.8);
    });
});

describe("an echo that only the words show", () => {
    const line = (side: "mic" | "system", startSec: number, endSec: number, text: string) => ({
        side,
        startSec,
        endSec,
        text,
    });
    const call = line("system", 10, 15, "Možná že bychom poslali krátkou zprávu zítra ráno.");

    test("the call's words at the call's time are taken from the microphone, also with a wrong word", () => {
        const echo = line("mic", 10.3, 14, "Mozna bychom poslali kratkou spravu zitra");
        expect(withoutEcho([call, echo])).toEqual([call]);
    });

    test("a repeat after the line, own words over it and a short answer stay", () => {
        const stay = [
            line("mic", 15.2, 18, "Možná bychom poslali krátkou zprávu, ano."),
            line("mic", 11, 14, "Poslali zprávu zítra, jenže včera všechno Danovi nikdo neodpověděl."),
            line("mic", 12, 13, "Zítra ráno."),
        ];
        expect(withoutEcho([call, ...stay])).toEqual([call, ...stay]);
    });

    test("a line that spans a silence of the call takes nothing from the microphone in that silence", () => {
        const spanning = {
            ...line("system", 0, 25, "Možná že bychom poslali krátkou zprávu zítra ráno."),
            spoken: [
                [0, 5],
                [20, 25],
            ] as const,
        };
        const own = line("mic", 10, 12, "Možná bychom poslali krátkou zprávu zítra.");
        expect(withoutEcho([spanning, own])).toEqual([spanning, own]);
    });

    test("words that the call said earlier in its line are no echo later in it", () => {
        const call = {
            ...line(
                "system",
                0,
                25,
                "Možná bychom poslali krátkou zprávu zítra. Potom otevřeme nový seznam všech rostlin."
            ),
            spoken: [
                [0, 5],
                [20, 25],
            ] as const,
        };
        const repeats = line("mic", 21, 24, "Bychom poslali krátkou zprávu zítra.");
        const echo = line("mic", 21, 24, "Otevřeme nový seznam všech rostlin.");
        expect(withoutEcho([call, repeats, echo])).toEqual([call, repeats]);
    });

    test("a microphone line that goes on with words of its own after the echo stays", () => {
        const call = line("system", 0, 4, "Projdeme rozpočet zahrady společně.");
        const mixed = line("mic", 0, 6, "Projdeme rozpočet zahrady společně. Zrušte prosím objednávku hned.");
        const twoWords = line("mic", 0, 6, "Projdeme rozpočet zahrady společně. Zrušte objednávku.");
        const misheard = line("mic", 0, 4, "Projdeme rozpočet zahradu společně.");
        expect(withoutEcho([call, mixed, twoWords, misheard])).toEqual([call, mixed, twoWords]);
    });

    test("a word beside a pause of the call may be from before it, so it proves no echo after it", () => {
        // Eleven words in the first five seconds and three in the last five.
        const call = {
            ...line(
                "system",
                0,
                25,
                "Dneska ráno jsme prošli zahradu, skleník, sklep, dílnu, kůlnu, terasu, bránu. Večer přijede technik."
            ),
            spoken: [
                [0, 5],
                [20, 25],
            ] as const,
        };
        const repeats = line("mic", 21, 24, "Kůlnu, terasu, bránu.");
        expect(withoutEcho([call, repeats])).toEqual([call, repeats]);
    });
});

test("a speech model that reads nothing is stopped, also while its first clip still waits to be written", async () => {
    const writer = openModelWriter(
        { provider: "none", model: "none" },
        { command: [process.execPath, "-e", "setInterval(() => {}, 1000)"], firstClipMs: 500 }
    );

    try {
        await expect(writer.write(new Float32Array(60 * 16_000), "auto")).rejects.toThrow("stopped");
    } finally {
        writer.close();
    }
});

test("a speech model that is not here and cannot be downloaded says so", async () => {
    const answer = SafeJSON.stringify({ error: "Unable to connect. Is it there?", offline: true }, { strict: true });
    const writer = openModelWriter(
        { provider: "local-hf", model: "some/model" },
        { command: [process.execPath, "-e", `console.log(${SafeJSON.stringify(answer, { strict: true })})`] }
    );

    try {
        await expect(writer.write(new Float32Array(16_000), "cs")).rejects.toThrow(
            "The speech model some/model is not on this Mac, and it could not be downloaded (Unable to connect. Is it there). Connect this Mac to the internet."
        );
    } finally {
        writer.close();
    }
});

describe("the language of a recording", () => {
    const clips = (side: "mic" | "system", ...shares: LanguageShares[]) => shares.map((one) => ({ side, shares: one }));
    const cs = { cs: 0.97, en: 0.02 };
    const en = { en: 0.96, cs: 0.02 };
    const sk = { sk: 0.98, cs: 0.01 };

    test("one stretch that sounds English or Slovak changes nothing in a Czech recording", () => {
        // Shares as measured on real Czech recordings.
        const mic = clips("mic", { en: 0.91, cs: 0.05 }, { en: 0.49, cs: 0.46 }, { cs: 0.65, en: 0.32 }, cs, cs, cs);
        const call = clips("system", { cs: 0.82, pl: 0.1 }, cs, cs, { sk: 0.85, cs: 0.13 }, cs, cs);
        expect(languagesOfSides([...mic, ...call], "cs")).toEqual({ mic: ["cs"], system: ["cs"] });
        expect(languagesOfSides([], "cs")).toEqual({ mic: ["cs"], system: ["cs"] });
    });

    test("each side has its own language, and one without enough speech takes that of the recording", () => {
        const sides = [...clips("mic", cs, cs, cs), ...clips("system", sk, sk, sk, sk, sk, sk)];
        expect(languagesOfSides(sides, "cs")).toEqual({ mic: ["cs"], system: ["sk"] });
        expect(languagesOfSides(clips("system", en, en), "cs")).toEqual({ mic: ["en"], system: ["en"] });
        expect(languagesOfSides(clips("system", en), "cs").system).toEqual(["en"]);
        expect(languagesOfSides(clips("system", { en: 0.6, cs: 0.4 }), "cs").system).toEqual(["cs"]);
    });

    test("a side that mixes languages gives each stretch its own, and a short one that of its neighbour", async () => {
        const { mic } = languagesOfSides(clips("mic", cs, en, cs, en, en, cs), "cs");
        expect(mic.toSorted()).toEqual(["cs", "en"]);
        expect(languageOfStretch(en, mic, "cs")).toBe("en");
        // One stretch that sounds most like the usual language is enough to look at each one.
        const shared = clips("mic", { cs: 0.71, sk: 0.27 }, sk, sk, sk, sk, sk);
        expect(languagesOfSides(shared, "cs").mic).toEqual(["sk", "cs"]);
        // Not clear enough: the usual one.
        expect(languageOfStretch({ en: 0.56, cs: 0.42 }, mic, "cs")).toBe("cs");
        expect(languageOfStretch({ en: 0.5, sk: 0.4 }, ["en", "sk"], "cs")).toBe("en");

        const channel = "mic" as const;
        const segments = [
            { startSec: 0, endSec: 8, channel },
            { startSec: 9, endSec: 10, channel },
            { startSec: 30, endSec: 31, channel },
            { startSec: 32, endSec: 40, channel },
            { startSec: 41, endSec: 48, channel },
        ];
        const heard: number[] = [];
        const runs = await inLanguages({
            segments,
            languages: mic,
            usual: "cs",
            hear: async ({ startSec }) => {
                heard.push(startSec);
                return startSec < 30 ? cs : en;
            },
        });
        expect(heard).toEqual([0, 32, 41]);
        expect(runs).toEqual([
            { language: "cs", segments: segments.slice(0, 2) },
            { language: "en", segments: segments.slice(2) },
        ]);
    });

    test("a side with only short stretches gets one of its own languages, not the usual one", async () => {
        const segments = [{ startSec: 0, endSec: 3, channel: "mic" as const }];
        const runs = await inLanguages({ segments, languages: ["sk", "en"], usual: "cs", hear: async () => sk });

        expect(runs).toEqual([{ language: "sk", segments }]);
    });

    test("a model that does not load leaves the language unknown, and the run goes on", async () => {
        const ear = new LanguageEar("local-hf", "whisper", () => ({
            languages: async () => {
                throw new Error("the cached model is broken");
            },
            dispose: () => undefined,
        }));

        expect(await ear.languages(new Float32Array(16))).toEqual({});
    });
});

let stores = 0;

test("a speech model that cannot start says why, also when it is gone before it read the clip", async () => {
    const writer = openModelWriter({ provider: "no-such-provider", model: "none" });

    try {
        await expect(writer.write(new Float32Array(60 * 16_000), "auto")).rejects.toThrow(/no-such-provider/);
    } finally {
        writer.close();
    }
});

describe.skipIf(!Bun.which("ffmpeg"))("the words of our own tracks", () => {
    const START = "2026-11-02T15:00:00.000Z";

    async function recorded(options: {
        mic: Float32Array;
        call?: Float32Array;
        sources?: Record<string, { meetingId: string }>;
    }) {
        stores += 1;
        const store = new MeetingStore(new Storage(`meetings-own-words-${process.pid}-${stores}`));
        const { id } = await store.create(
            { title: "Planning", start: START, createdBy: "new", sources: options.sources ?? {} },
            { command: "new", change: "test" }
        );
        await store.update(id, { command: "test", change: "recorded" }, (record) => {
            record.recording = { status: "stopped" };
        });
        const folder = store.folder(id);
        mkdirSync(join(folder, "audio"), { recursive: true });

        for (const [source, samples] of [
            ["mic", options.mic],
            ["system", options.call],
        ] as const) {
            if (samples) {
                const file = join("audio", `${source}.wav`);
                await writePcm16(join(folder, file), [samples]);
                const durationMs = (samples.length / DECODE_RATE) * 1000;
                appendAudioRow(folder, { file, source, at: START, durationMs, mutedSpans: [] });
            }
        }

        const load = async () => ({
            sourceMeetingId: id,
            title: "Planning",
            start: START,
            participants: [],
            speakers: [],
            transcript: [{ speaker: "Speaker 1", startSec: 1, text: "Their line." }],
            folders: [],
        });
        const other = {
            source: { ...ownRecordingSource(store), id: "wisprflow" as const, load },
            sourceMeetingId: id,
        };
        const opened = () => OpenedMeeting.of(store, store.read(id)!, options.sources ? other : undefined);
        const run = (open: OpenSpeechWriter) =>
            transcribeOwnRecording({ opened: opened(), listener: new ToneListener(), openWriter: open });
        return { store, id, folder, opened, run, other };
    }

    const said = (lines: readonly TranscriptEntry[]) =>
        lines.map(({ startSec, speaker, text }) => [Math.round(startSec! * 2) / 2, speaker, text]);

    /** A person at the desk, then somebody in the call, whom the microphone hears from the loudspeakers. */
    const mic = () =>
        tones(40, [
            [1, 5, ROOM_HZ, 0.3],
            [8, 13, CALL_HZ, 0.08, 0.1],
            [30, 34, ROOM_HZ, 0.3],
        ]);
    const call = () => tones(40, [[8, 13, CALL_HZ, 0.3]]);

    test("a recording without another source gets its lines, their side and its clock in one change, and an echo gives no words", async () => {
        const { store, id, folder, opened, run } = await recorded({ mic: mic(), call: call() });
        const history = store.read(id)!.history.length;
        expect(await planOwnWords({ opened: opened() })).toMatchObject({
            provider: "local-hf",
            remote: false,
            usd: 0,
            seconds: 80,
            speechMeasured: false,
            use: "lines",
        });

        const { open, seen } = toneWriter();
        expect(await run(open)).toMatchObject({ use: "lines" });
        const record = store.read(id)!;
        expect(said((await opened().meeting()).transcript)).toEqual([
            [1, "Speaker 1", "room"],
            [8, "Speaker 2", "call"],
            [30, "Speaker 1", "room"],
        ]);
        expect(sourceRefOf(record)).toEqual({ sourceId: "recorder", sourceMeetingId: id });
        expect(record.recording?.clock).toEqual({ source: "recorder", startedAt: START });
        expect(existsSync(record.audio!.sources!.recorder!.path)).toBe(true);
        expect(record.history).toHaveLength(history + 1);
        expect(seen).toEqual({ clips: 2, opened: 1, closed: 1 });
        expect((await planOwnWords({ opened: opened() })).seconds).toBeLessThan(20);
        expect(readOwnWords(folder)?.transcript).toHaveLength(3);
    });

    test("a second writing after the clock moved a track writes the two channels again, else keeps them", async () => {
        const { store, id, folder, run } = await recorded({ mic: mic(), call: call() });
        const audio = () => store.read(id)!.audio!.sources!.recorder!.path;
        await run(toneWriter().open);
        const first = audio();
        await run(toneWriter().open);
        expect(audio()).toBe(first);

        saveSoundClock(folder, { version: 1, sources: { mic: { correctionSec: 1, pieces: 1, clear: 1 } } });
        await run(toneWriter().open);
        expect(audio()).not.toBe(first);
    });
    test("the lines bring the owner of this Mac and the people of the call window into the meeting", async () => {
        const { store, id, folder, run } = await recorded({ mic: mic(), call: call() });
        const earlier = async (self: string, recordedBy?: { owner: false; from: string }) => {
            const made = await store.create(
                { title: "Earlier", start: START, createdBy: "new", ...(recordedBy ? { recordedBy } : {}) },
                { command: "new", change: "test" }
            );
            await store.update(made.id, { command: "test", change: "people" }, (record) => {
                record.participants = [{ name: self, self: true, from: ["wisprflow"] }];
            });
        };
        await earlier("Alice Doe");
        await earlier("Alice Doe");
        await earlier("Dana Fox", { owner: false, from: "wisprflow" });
        const base = { version: 1, platform: "teams", reader: "accessibility", muted: null } as const;
        const people = ["Doe Alice", "Bob Stone", "You"];
        appendCallReading(folder, { ...base, at: Date.parse(START) + 8000, speaking: ["Bob Stone"], people });
        appendCallReading(folder, { ...base, at: Date.parse(START) + 13_000, speaking: [], people });

        await run(toneWriter().open);
        expect(store.read(id)!.participants).toEqual([
            { name: "Alice Doe", self: true, from: ["recorder"] },
            { name: "Bob Stone", from: ["platform-roster"] },
        ]);
    });

    test("nobody is the owner of a Mac whose meetings name different people at the microphone", async () => {
        const { store, id, run } = await recorded({ mic: mic(), call: call() });
        for (const name of ["Alice Doe", "Bob Stone"]) {
            const made = await store.create(
                { title: "Earlier", start: START, createdBy: "new" },
                { command: "new", change: "test" }
            );
            await store.update(made.id, { command: "test", change: "people" }, (record) => {
                record.participants = [{ name, self: true, from: ["wisprflow"] }];
            });
        }

        await run(toneWriter().open);
        expect(store.read(id)!.participants).toEqual([]);
    });

    test("an echo that the sound did not show goes away by its words", async () => {
        const both = (hz: number) => tones(12, [[2, 7, hz, 0.3]]);
        const { opened } = await recorded({ mic: both(ROOM_HZ), call: both(CALL_HZ) });
        const write = async () => [{ text: "Pošleme krátkou zprávu zítra.", fromSec: 0, toSec: 4 }];
        const { transcript } = await transcribeOwnRecording({
            opened: opened(),
            listener: new ToneListener(),
            openWriter: () => ({ write, languages: async () => ({}), close: () => undefined }),
        });
        expect(transcript.map(({ speaker }) => speaker)).toEqual(["Speaker 2"]);
    });

    test("a microphone line in a silence of the call stays, although a line of the call spans that time", async () => {
        const { opened } = await recorded({
            mic: tones(40, [[10, 12, ROOM_HZ, 0.3]]),
            call: tones(40, [
                [1, 5, CALL_HZ, 0.3],
                [20, 25, CALL_HZ, 0.3],
            ]),
        });
        const text = "Pošleme krátkou zprávu zítra.";
        const { transcript } = await transcribeOwnRecording({
            opened: opened(),
            listener: new ToneListener(),
            openWriter: () => ({
                write: async (samples) => [{ text, fromSec: 0, toSec: samples.length / SPEECH_RATE }],
                languages: async () => ({}),
                close: () => undefined,
            }),
        });
        expect(transcript.map(({ speaker }) => speaker)).toEqual(["Speaker 2", "Speaker 1"]);
    });

    test("a first publication that fails leaves no transcript behind", async () => {
        const { store, folder, run } = await recorded({ mic: mic(), call: call() });
        const write = spyOn(store as unknown as { write(): void }, "write").mockImplementation(() => {
            throw new Error("the disk is full");
        });

        try {
            await expect(run(toneWriter().open)).rejects.toThrow("the disk is full");
            expect(existsSync(join(folder, OWN_TRANSCRIPT_FILE))).toBe(false);
        } finally {
            write.mockRestore();
        }
    });

    test("another source keeps its lines: our words are saved beside them and the record does not change", async () => {
        const { store, id, folder, run } = await recorded({
            mic: mic(),
            call: call(),
            sources: { wisprflow: { meetingId: "abc" } },
        });
        await store.update(id, { command: "test", change: "clock" }, (record) => {
            record.recording!.clock = { source: "wisprflow", startedAt: START };
        });
        const before = readFileSync(store.path(id), "utf8");
        expect(await run(toneWriter().open)).toMatchObject({ use: "comparison" });
        expect(readdirSync(join(folder, "audio")).toSorted()).toEqual(["mic.wav", "system.wav"]);
        expect(readFileSync(store.path(id), "utf8")).toBe(before);
        expect(readOwnWords(folder)?.transcript).toHaveLength(3);
    });

    test("the service tells that a comparison transcript changed, so a window reads its sources again", async () => {
        const { store, id, other } = await recorded({
            mic: mic(),
            call: call(),
            sources: { wisprflow: { meetingId: "abc" } },
        });
        const handlers = meetingsHandlers({
            store: () => store,
            linkedSource: () => other,
            config: async () => meetingsConfigSchema.parse({}),
            ownWords: { openWriter: toneWriter().open, listener: new ToneListener() },
        });
        const told: unknown[] = [];
        const context = { emit: (event: string, params: unknown) => told.push([event, params]) };
        const answer = await handlers["meeting.transcribe"](
            { meeting: id },
            context as unknown as Parameters<(typeof handlers)["meeting.transcribe"]>[1]
        );

        expect(answer).toMatchObject({ use: "comparison" });
        expect(told).toEqual([["meeting.changed", { meeting: id, parts: ["show"] }]]);
    });

    /** Adds a file behind the ones of `recorded`; `bytes` replaces its sound with what no decoder reads. */
    async function addPiece(options: {
        folder: string;
        source: "mic" | "system";
        atSec: number;
        samples: Float32Array;
        bytes?: string;
        /** The length the recorder noted, when the file holds less. */
        notedSec?: number;
    }) {
        const { folder, source, atSec, samples, bytes } = options;
        const file = join("audio", `${source}-${atSec}.wav`);
        await writePcm16(join(folder, file), [samples]);

        if (bytes !== undefined) {
            writeFileSync(join(folder, file), bytes);
        }

        const at = new Date(Date.parse(START) + atSec * 1000).toISOString();
        const durationMs = (options.notedSec ?? samples.length / DECODE_RATE) * 1000;
        appendAudioRow(folder, { file, source, at, durationMs, mutedSpans: [] });
    }

    test("a damaged file costs only its own words, and the transcript and the job say which", async () => {
        const all = await recorded({ mic: mic(), call: call() });
        const { store, id, folder, opened } = all;
        const later = tones(20, [[5, 9, ROOM_HZ, 0.3]]);
        await addPiece({ folder, source: "mic", atSec: 40, samples: later });
        await addPiece({ folder, source: "system", atSec: 40, samples: later, bytes: "no sound at all" });
        const done = await prepareOwnRecording({
            store,
            record: store.read(id)!,
            config: meetingsConfigSchema.parse({}),
            signal: new AbortController().signal,
            onProgress: () => undefined,
            transcribe: (options) =>
                transcribeOwnRecording({
                    ...options,
                    listener: new ToneListener(),
                    openWriter: toneWriter().open,
                }),
        });
        const sentence =
            "The sound of the call from 00:40 to 01:00 could not be read, so the words said there are missing.";
        expect(done).toMatchObject({ lines: true, notes: [expect.stringContaining("4 lines"), sentence] });
        expect(said((await opened().meeting()).transcript)).toEqual([
            [1, "Speaker 1", "room"],
            [8, "Speaker 2", "call"],
            [30, "Speaker 1", "room"],
            [45, "Speaker 1", "room"],
        ]);
        const { markdown, notes } = await correctedTranscriptRead({
            store,
            record: store.read(id)!,
            format: "md",
            flags: {},
        });
        expect(notes).toEqual([sentence]);
        expect(markdown?.markdown).toContain(sentence);

        // The file comes back: its words come too, and the sound that the engine hears is written again.
        const silent = store.read(id)!.audio!.sources!.recorder!.path;
        await writePcm16(join(folder, "audio", "system-40.wav"), [tones(20, [[12, 15, CALL_HZ, 0.3]])]);
        expect(await all.run(toneWriter().open)).toMatchObject({ unread: [] });
        expect(said((await opened().meeting()).transcript).at(-1)).toEqual([52, "Speaker 2", "call"]);
        expect(store.read(id)!.audio!.sources!.recorder!.path).not.toBe(silent);
    });

    test("one whole side that does not decode leaves the words of the other, and a cut file says where it ends", async () => {
        const { folder, run } = await recorded({ mic: mic(), call: call() });
        writeFileSync(join(folder, "audio", "system.wav"), "no sound at all");
        await addPiece({
            folder,
            source: "mic",
            atSec: 40,
            samples: tones(12, [[5, 9, ROOM_HZ, 0.3]]),
            notedSec: 60,
        });
        const { transcript, unread } = await run(toneWriter().open);
        // At 8 the microphone hears the call from the loudspeakers: without the call's own file these are its only words.
        expect(said(transcript).map(([atSec]) => atSec)).toEqual([1, 8, 30, 45]);
        expect(unreadSentence(unread)).toBe(
            "The sound of the microphone from 00:52 to 01:40 and of the call from 00:00 to 00:40 could not be read, so the words said there are missing."
        );
    });

    test("a recording that is measured already needs no model for another writing", async () => {
        const { opened, run } = await recorded({ mic: mic() });
        await run(toneWriter().open);
        const listener = Object.assign(new ToneListener(), {
            available: () => false,
            install: async () => {
                throw new Error("Unable to connect");
            },
        });

        expect(
            await transcribeOwnRecording({ opened: opened(), listener, openWriter: toneWriter().open })
        ).toMatchObject({ use: "lines" });
    });

    test("a run that hears nothing says the true cause and what to do", async () => {
        const { id, folder, opened, run } = await recorded({ mic: mic() });
        const again = `meetings transcribe ${id}`;
        const listener = Object.assign(new ToneListener(), {
            available: () => false,
            install: async () => {
                throw new Error("Unable to connect");
            },
        });
        const offline = transcribeOwnRecording({ opened: opened(), listener, openWriter: toneWriter().open });
        await expect(offline).rejects.toThrow(
            /not on this Mac, and it could not be downloaded \(Unable to connect\)\. Connect this Mac to the internet/
        );
        await expect(offline).rejects.toThrow(again);

        writeFileSync(join(folder, "audio", "mic.wav"), "no sound at all");
        const damaged = run(toneWriter().open);
        await expect(damaged).rejects.toThrow(
            "None of the 1 sound files of this recording can be read: they are damaged"
        );
        await expect(damaged).rejects.toThrow(again);
        // A decoder that was stopped says nothing about the file, so nobody may take its time for silence.
        expect(new UnreadFiles().add("mic.wav", new Error("Audio window decode stopped by SIGKILL"))).toBe(false);
    });

    test("without a saved language the sound of several stretches chooses it, and a set one always wins", async () => {
        const long = () =>
            tones(
                100,
                [0, 30, 60].map((at) => [at + 1, at + 21, ROOM_HZ, 0.3] as const)
            );
        const { store, id, folder, opened } = await recorded({ mic: long() });
        const written: string[] = [];
        const asked: number[] = [];
        const heard = (shares: LanguageShares): OpenSpeechWriter => {
            return () => ({
                write: async (_samples, language) => {
                    written.push(language);
                    return [{ text: "Some words.", fromSec: 0, toSec: 3 }];
                },
                languages: async (samples) => {
                    asked.push(samples.length);
                    return shares;
                },
                close: () => undefined,
            });
        };
        const run = (openWriter: OpenSpeechWriter, language?: string) =>
            transcribeOwnRecording({
                opened: opened(),
                listener: new ToneListener(),
                openWriter,
                ...(language ? { language } : {}),
            });
        const { notes } = await run(heard({ en: 0.98, cs: 0.01 }));
        expect(written).toEqual(["en", "en", "en"]);
        expect(asked).toHaveLength(3);
        expect(notes).toEqual([expect.stringContaining("sounds like English")]);
        expect(notes[0]).toContain(`meetings transcribe ${id} --language cs`);
        // A later read of the lines says the same.
        expect(lineNotes(store, store.read(id)!)).toEqual(notes);
        expect(SafeJSON.parse(readFileSync(join(folder, OWN_TRANSCRIPT_FILE), "utf8"))).toMatchObject({
            language: "en",
        });
        expect(await planOwnWords({ opened: opened() })).toMatchObject({ language: "cs", languageFromSound: true });

        // What was heard is saved, so a run that goes on keeps its language.
        await run(heard({ cs: 1 }));
        expect({ written: written.length, asked: asked.length }).toEqual({ written: 3, asked: 3 });

        await run(heard({ en: 1 }), "de");
        const saved = new MeetingsConfigStore();
        await saved.update((raw) => {
            raw.global = { language: "cs" };
        });

        try {
            const set = await run(heard({ en: 1 }));
            expect(set.notes).toEqual([]);
            expect(written.slice(3)).toEqual(["de", "de", "de", "cs", "cs", "cs"]);
            expect(asked).toHaveLength(3);
            expect((await planOwnWords({ opened: opened() })).languageFromSound).toBeUndefined();
        } finally {
            await saved.update((raw) => {
                delete raw.global;
            });
        }

        expect(store.read(id)?.sources.recorder).toEqual({ meetingId: id });
    });

    test("a run that stopped goes on with the clips that are left, and changes nothing before its end", async () => {
        const { store, id, folder, opened, run } = await recorded({ mic: mic(), call: call() });
        const before = readFileSync(store.path(id), "utf8");
        const stops = toneWriter({ failsAt: 2 });
        await expect(run(stops.open)).rejects.toThrow("the model stopped");
        expect(stops.seen.closed).toBe(1);
        expect(existsSync(join(folder, OWN_TRANSCRIPT_FILE))).toBe(false);
        expect(readFileSync(store.path(id), "utf8")).toBe(before);

        const rest = toneWriter();
        await run(rest.open);
        expect(rest.seen.clips).toBe(1);
        const again = toneWriter();
        expect(await run(again.open)).toMatchObject({ readSec: 0 });
        expect(again.seen.opened).toBe(0);

        // Another language is another hearing: the reader of the meeting gets the new lines, not its saved copy.
        expect(said((await opened().meeting()).transcript)[0]).toEqual([1, "Speaker 1", "room"]);
        await transcribeOwnRecording({
            opened: opened(),
            listener: new ToneListener(),
            language: "en",
            openWriter: () => ({
                write: async () => [{ text: "Other words.", fromSec: 0, toSec: 1 }],
                languages: async () => ({}),
                close: () => undefined,
            }),
        });
        expect((await opened().meeting()).transcript[0]?.text).toBe("Other words.");
    });

    test("lines with a person's answer on them are never replaced", async () => {
        const { store, id, folder, opened, run } = await recorded({ mic: mic(), call: call() });
        await run(toneWriter().open);
        await store.update(id, { command: "test", change: "a person named the call" }, (record) => {
            record.speakers.labels["Speaker 2"] = "Bob Example";
        });
        const words = readFileSync(join(folder, OWN_TRANSCRIPT_FILE), "utf8");
        expect((await planOwnWords({ opened: opened() })).refusal).toContain("already answered");
        await expect(run(toneWriter().open)).rejects.toThrow("already answered");
        expect(readFileSync(join(folder, OWN_TRANSCRIPT_FILE), "utf8")).toBe(words);
        expect(store.read(id)?.speakers.labels).toEqual({ "Speaker 2": "Bob Example" });
    });

    test("the job writes down what no source did, and else measures our channels only where the owner gives none", async () => {
        const step = async (all: Awaited<ReturnType<typeof recorded>>, segments?: MeetingEvidence["segments"]) => {
            const evidence = async () => (segments ? { segments, speaking: [], files: [] } : null);
            const asked: string[] = [];
            const done = await prepareOwnRecording({
                store: all.store,
                record: all.store.read(all.id)!,
                config: meetingsConfigSchema.parse({}),
                signal: new AbortController().signal,
                onProgress: () => undefined,
                ...(segments ? { linked: { ...all.other, source: { ...all.other.source, evidence } } } : {}),
                transcribe: async () => {
                    asked.push("words");
                    return {
                        transcript: [],
                        model: "fake",
                        madeAt: START,
                        use: "nothing",
                        readSec: 0,
                        unread: [],
                        notes: [],
                    };
                },
                measure: async ({ tracks }) => {
                    asked.push(`channels of ${tracks.length}`);
                    return undefined;
                },
            });
            return { asked, lines: done.lines };
        };
        const alone = await recorded({ mic: mic(), call: call() });
        expect(await step(alone)).toEqual({ asked: ["words"], lines: false });

        const linked = await recorded({ mic: mic(), call: call(), sources: { wisprflow: { meetingId: "abc" } } });
        expect(await step(linked, [])).toEqual({ asked: ["channels of 2"], lines: true });
        expect(await step(linked, [{ startSec: 0, endSec: 5, channel: "mic" }])).toEqual({ asked: [], lines: true });
    });

    test("only a microphone gives lines, silence gives none, and no sound is refused", async () => {
        const alone = await recorded({ mic: tones(8, [[1, 5, ROOM_HZ, 0.3]]) });
        await alone.run(toneWriter().open);
        expect(said((await alone.opened().meeting()).transcript)).toEqual([[1, "Speaker 1", "room"]]);

        const silent = await recorded({ mic: new Float32Array(8 * DECODE_RATE) });
        const { open, seen } = toneWriter();
        expect(await silent.run(open)).toMatchObject({ use: "nothing" });
        expect(seen.opened).toBe(0);
        expect(sourceRefOf(silent.store.read(silent.id)!)).toBeUndefined();

        rmSync(join(alone.folder, "audio"), { recursive: true });
        rmSync(join(silent.folder, "audio"), { recursive: true });
        await expect(silent.run(open)).rejects.toThrow("has no sound of our own recorder");
    });
});
