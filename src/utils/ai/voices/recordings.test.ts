import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testSpeech } from "@genesiscz/utils/audio/test-speech";
import { samplesOfWav } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import { personConsent } from "./consent";
import { choosePieces, fitRecording, joinPieces, rmsOf, wavOfSamples } from "./fit";
import {
    type MeetingSample,
    meetingPeople,
    NOT_ASKED,
    ownerPieces,
    type Piece,
    pickPieces,
    recordingFromPieces,
} from "./from-meetings";
import { forgetVoice } from "./learn";
import { learnEachWay, learnOwnVoice, mayLearn } from "./own-voice";
import { RECORDING_RATE } from "./recording";
import {
    adoptRecording,
    getRecording,
    listRecordings,
    recordingDir,
    recordingSound,
    removeRecording,
    saveRecording,
} from "./recordings";
import { allowSend, recordingSend, SendNotAllowed, type SendQuestion, takeBackSend } from "./sends";
import { turnVoiceService } from "./services";
import { getLearnedVoice, voiceDir } from "./store";
import { learnInTerminal } from "./terminal";
import { fakeLearner, playedElevenLabs, recordingFile } from "./test-voice";
import type { VoiceLearner } from "./types";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";
let recording = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "gt-recordings-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    recording = recordingFile(join(folder, "alice-says-it.wav"), 12);
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const consent = () => personConsent({ kind: "own-voice", agent: null });
const learn = (learner: VoiceLearner, extra: { from?: string; recording?: string } = {}) =>
    learnOwnVoice({
        recording: extra.recording ?? recording,
        name: "Alice",
        language: "en",
        way: "fingerprint",
        consent: consent(),
        loadsBytes: Number.POSITIVE_INFINITY,
        learner,
        from: extra.from,
    });

/** A learner that fails after it got the recording. */
const failing = (): VoiceLearner => ({
    ...fakeLearner().learner,
    learn: async () => {
        throw new Error("The model fell over");
    },
});

/** A learner that says how long the recording is that it got. */
function measuring() {
    const heard: number[] = [];
    const base = fakeLearner().learner;
    const learner: VoiceLearner = {
        ...base,
        learn: async (input) => {
            heard.push((samplesOfWav(readFileSync(input.recording), RECORDING_RATE)?.length ?? 0) / RECORDING_RATE);
            return base.learn(input);
        },
    };
    return { learner, heard };
}

describe("the library of recordings", () => {
    test("a learned voice keeps the recording it was learned from, with the bytes as they were", async () => {
        const voice = await learn(fakeLearner().learner);
        const [kept] = listRecordings();

        expect(listRecordings()).toHaveLength(1);
        expect(voice.recording.id).toBe(kept.id);
        expect(kept).toMatchObject({ person: "Alice", owner: true, language: "en", source: { kind: "file" } });
        expect(readFileSync(recordingSound(kept))).toEqual(readFileSync(recording));
        expect(statSync(recordingSound(kept)).mode & 0o777).toBe(0o600);
        expect(statSync(recordingDir(kept.id)).mode & 0o777).toBe(0o700);
    });

    test("a learning that fails keeps the recording", async () => {
        await expect(learn(failing())).rejects.toThrow("The model fell over");

        expect(listRecordings()).toHaveLength(1);
    });

    test("the same bytes are never kept twice", async () => {
        const first = await learn(fakeLearner().learner);
        const second = await learn(fakeLearner().learner);

        expect(listRecordings()).toHaveLength(1);
        expect(second.recording.id).toBe(first.recording.id);
    });

    test("forgetting a voice and removing the source file leave the recording", async () => {
        const voice = await learn(fakeLearner().learner);
        await forgetVoice(voice.id, fakeLearner().learner);
        rmSync(recording);

        expect(existsSync(voiceDir(voice.id))).toBe(false);
        expect(existsSync(recordingSound(getRecording(voice.recording.id ?? "")))).toBe(true);
    });

    test("removing a recording is its own act, and the learned voice stays", async () => {
        const voice = await learn(fakeLearner().learner);
        removeRecording(voice.recording.id ?? "");

        expect(listRecordings()).toEqual([]);
        expect(getLearnedVoice(voice.id).name).toBe("Alice");
    });

    test("a voice is learned from a recording of the library by its id, with the consent asked again", async () => {
        const first = await learn(fakeLearner().learner);
        const id = first.recording.id ?? "";
        const again = await learn(fakeLearner().learner, { from: id, recording: recordingSound(getRecording(id)) });

        expect(again.recording).toEqual(first.recording);
        expect(listRecordings()).toHaveLength(1);
        await expect(
            learnEachWay({
                recording: recordingSound(getRecording(id)),
                from: id,
                name: "Alice",
                language: "en",
                consent: { by: "person", kind: "own-voice", at: "2027-01-01T00:00:00.000Z" },
                wanted: [{ way: "fingerprint", learner: fakeLearner().learner, loadsBytes: Number.POSITIVE_INFINITY }],
                among: ["fingerprint"],
            })
        ).resolves.toMatchObject({
            voices: [],
            failed: [{ why: "A voice is learned only with the consent of a person" }],
        });
    });

    test("a file is linked only to the voices that were learned from these very bytes", async () => {
        const voice = await learn(fakeLearner().learner);
        removeRecording(voice.recording.id ?? "");
        const other = recordingFile(join(folder, "other.wav"), 9);
        const add = (file: string) =>
            adoptRecording({ file, person: "Alice", language: "en", voiceIds: [voice.id], agent: "claude" });

        await expect(add(other)).rejects.toThrow("learned from another file");
        const { recording: kept } = await add(recording);

        expect(getLearnedVoice(voice.id).recording.id).toBe(kept.id);
        expect(kept.owner).toBe(true);
    });

    test("without a voice to vouch for it, an agent cannot add a recording", async () => {
        const add = adoptRecording({ file: recording, person: "Alice", language: "en", agent: "claude" });

        await expect(add).rejects.toThrow("Only a person");
        expect(listRecordings()).toEqual([]);
    });
});

const tone = (seconds: number, loud = 0.3, seed = 1): Float32Array =>
    testSpeech(seed, seconds, RECORDING_RATE).map((value) => value * loud);

const piece = (meeting: string, fromSec: number, seconds: number, extra: Partial<Piece> = {}): Piece => ({
    meeting,
    line: `line-${fromSec}`,
    fromSec,
    toSec: fromSec + seconds,
    seat: "mic",
    words: "kites fly ".repeat(seconds).trim(),
    spokenAt: "2026-05-02T10:00:00.000Z",
    samples: tone(seconds, 0.6, fromSec + 1),
    ...extra,
});

const view = (people: Record<string, number>) => ({
    library: {
        version: 2 as const,
        revision: 1,
        model: "test",
        samples: Object.entries(people).flatMap(([name, count]) =>
            Array.from({ length: count }, (_, at) => ({
                id: `vs_${name}-${at}` as const,
                owner: { name },
                project: "demo",
                meeting: `m${at}`,
                sourceSha: "a",
                seat: "mic" as const,
                track: "source-mic" as const,
                fromSec: at * 10,
                toSec: at * 10 + 4,
                embedding: [1],
                confirmedAt: "2026-05-02T10:00:00.000Z",
                origin: "confirm" as const,
                acquiredBy: "manual" as const,
                source: { rootMeeting: `m${at}`, recordingKey: "r", lineKey: `l${name}${at}` },
            }))
        ),
        rejected: [],
        imports: [],
        receipts: [],
    },
    conflicts: [],
    merges: [],
    knownOwners: [],
});

describe("the voice samples of meetings", () => {
    test("only the owner is open, and every other person is closed with why", () => {
        const people = meetingPeople({
            view: view({ "Bob Stone": 3, "Alice Reed": 2 }),
            selves: [{ name: "Alice Reed" }],
        });

        expect(people).toEqual([
            { name: "Alice Reed", samples: 2, seconds: 8, owner: true, closed: null },
            { name: "Bob Stone", samples: 3, seconds: 12, owner: false, closed: NOT_ASKED },
        ]);
    });

    test("it takes clean pieces, the own microphone first, spread over the meetings", () => {
        const picked = pickPieces([
            piece("a", 0, 4),
            piece("a", 10, 4),
            piece("a", 20, 4, { seat: "call" }),
            piece("b", 0, 4, { seat: "call" }),
            piece("c", 0, 1),
            piece("c", 10, 13),
            piece("c", 20, 4, { samples: new Float32Array(4 * RECORDING_RATE).fill(1) }),
            piece("c", 30, 4, { samples: tone(4, 0.001) }),
            piece("c", 40, 4, { words: " " }),
            piece("c", 50, 7, { words: "Yes." }),
        ]);

        expect(picked.map(({ meeting, fromSec }) => `${meeting}${fromSec}`).sort()).toEqual(["a0", "a10", "b0"]);
        expect(
            picked
                .slice(0, 2)
                .map(({ meeting }) => meeting)
                .sort()
        ).toEqual(["a", "b"]);
    });

    test("it stops at three minutes together", () => {
        const many = Array.from({ length: 40 }, (_, at) => piece(`m${at}`, 0, 8));

        expect(pickPieces(many).length).toBe(21);
    });

    test("a learner that takes 30 s gets whole pieces with silence between them", () => {
        expect(choosePieces([12, 12, 12, 4], 30)).toEqual([0, 1, 3]);

        const { samples, spans } = joinPieces([tone(8), tone(8), tone(8), tone(8)]);
        const cut = samplesOfWav(fitRecording(wavOfSamples(samples), spans, 30), RECORDING_RATE);

        expect((cut?.length ?? 0) / RECORDING_RATE).toBeCloseTo(3 * 8 + 2 * 0.35, 2);
    });

    const reader = (pieces: Piece[]) => ({
        samples: async (): Promise<MeetingSample[]> =>
            pieces.map(({ samples, ...rest }) => ({ ...rest, doubtful: false, audio: async () => samples })),
    });

    async function fromMeetings() {
        const pieces = await ownerPieces({
            reader: reader(Array.from({ length: 6 }, (_, at) => piece(`m${at}`, 0, 8, { samples: tone(8, 0.5, at) }))),
            selves: [{ name: "Alice Reed" }],
        });
        return recordingFromPieces({ pieces, person: "Alice", language: "en", consent: consent() });
    }

    test("the recording has one loudness, its words and where they came from", async () => {
        const { recording: kept } = await fromMeetings();
        const samples = samplesOfWav(readFileSync(recordingSound(kept)), RECORDING_RATE) ?? new Float32Array();
        const loudness = (kept.text.pieces ?? []).map(({ fromSec, toSec }) =>
            rmsOf(samples.subarray(Math.round(fromSec * RECORDING_RATE), Math.round(toSec * RECORDING_RATE)))
        );

        expect(kept.text.from).toBe("transcript");
        expect(kept.source).toMatchObject({ kind: "meetings" });
        expect(loudness).toHaveLength(6);
        expect(Math.max(...loudness) - Math.min(...loudness)).toBeLessThan(0.01);
    });

    test("a model of this Mac learns from it, with no more than 30 s", async () => {
        const { recording: kept } = await fromMeetings();
        const { learner, heard } = measuring();
        const voice = await learn(learner, { from: kept.id, recording: recordingSound(kept) });

        expect(heard[0]).toBeLessThanOrEqual(30);
        expect(voice.recording).toMatchObject({ id: kept.id, sha256: kept.sha256 });
    });

    test("a service gets it only after the yes for that site and account, which can be taken back", async () => {
        const { recording: kept } = await fromMeetings();
        const { learner, asked } = playedElevenLabs();
        turnVoiceService("elevenlabs", true);
        const copy = join(folder, "copy.wav");
        writeFileSync(copy, readFileSync(recordingSound(kept)));
        const send = (file: string, to: VoiceLearner = learner) =>
            learnOwnVoice({
                recording: file,
                name: "Alice",
                language: "en",
                way: "elevenlabs",
                consent: personConsent({ kind: "own-voice", sendsTo: to.sendsTo, agent: null }),
                loadsBytes: Number.POSITIVE_INFINITY,
                learner: to,
            });

        await expect(send(recordingSound(kept))).rejects.toThrow(SendNotAllowed);
        await expect(send(copy)).rejects.toThrow('from 6 meetings. To: elevenlabs.io, with your account "voice".');
        expect(asked).toEqual([]);

        const { question } = await recordingSend(getRecording(kept.id), learner);
        expect(() => allowSend(question as SendQuestion, { ...consent(), sendsTo: "elevenlabs.io" })).toThrow(
            "consent of a person"
        );
        allowSend(
            question as SendQuestion,
            personConsent({ kind: "own-voice", sendsTo: "elevenlabs.io", agent: null })
        );
        await send(copy);
        expect(asked).toContain("POST /v1/voices/add");

        const elsewhere = { ...learner, sendsTo: "other.example" };
        const otherAccount = { ...learner, account: async () => ({ id: "acc_other", name: "other" }) };
        await expect(send(copy, elsewhere)).rejects.toThrow(SendNotAllowed);
        await expect(send(copy, otherAccount)).rejects.toThrow(SendNotAllowed);

        asked.length = 0;
        expect(takeBackSend({ kind: "recording", id: kept.id }, { site: "elevenlabs.io" })).toBe(1);
        await expect(send(copy)).rejects.toThrow(SendNotAllowed);
        expect(asked).toEqual([]);
    });

    test("the terminal asks for it after the consent, and only a yes to both sends it", async () => {
        const { recording: kept } = await fromMeetings();
        const { learner, asked } = playedElevenLabs();
        turnVoiceService("elevenlabs", true);
        const at = (...yes: boolean[]) => {
            const questions: string[] = [];
            const learned = learnInTerminal({
                recording: recordingSound(kept),
                from: kept.id,
                name: "Alice",
                language: "en",
                ways: ["elevenlabs"],
                agent: null,
                learnerOf: () => learner,
                say: () => {},
                ask: async (question) => yes[questions.push(question) - 1] ?? false,
            });
            return learned.then(({ voices }) => ({ voices: voices.length, questions }));
        };

        const refused = await at(true, false);
        expect(refused.voices).toBe(0);
        expect(refused.questions[1]).toContain('from 6 meetings. To: elevenlabs.io, with your account "voice".');
        expect([asked, getRecording(kept.id).sends ?? []]).toEqual([[], []]);

        expect(await at(true, true)).toMatchObject({ voices: 1 });
        expect(asked).toContain("POST /v1/voices/add");
        expect(getRecording(kept.id).sends).toMatchObject([{ site: "elevenlabs.io", accountId: "acc_voice" }]);
        // The yes is kept, so the next voice from it asks only for the consent.
        expect((await at(true)).questions).toHaveLength(1);
    });

    test("a file of a person can still go to a service", async () => {
        await saveRecording({
            file: recording,
            person: "Alice",
            owner: true,
            language: "en",
            consent: consent(),
            source: { kind: "microphone" },
        });
        turnVoiceService("elevenlabs", true);
        const { learner } = playedElevenLabs();

        await expect(
            mayLearn({ recording, way: "elevenlabs", loadsBytes: Number.POSITIVE_INFINITY, learner })
        ).resolves.toBe(0);
    });
});
