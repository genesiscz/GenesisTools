import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import { forgetVoice } from "@genesiscz/utils/ai/voices/learn";
import { listLearnedVoices } from "@genesiscz/utils/ai/voices/store";
import type { VoiceLearner } from "@genesiscz/utils/ai/voices/types";
import { testSpeech } from "@genesiscz/utils/audio/test-speech";
import { pcm16 } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import * as p from "@genesiscz/utils/prompts/p";
import { makeScriptedBackend, type ScriptedStep, step } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { getBackend } from "@genesiscz/utils/prompts/p/backend";
import {
    type LearnWays,
    learnInTerminal,
    learnWithQuestions,
    type VoiceTerminal,
} from "../../commands/own-voice-terminal";
import { clipsDir } from "../paths";
import { JobStore } from "../service/job-store";
import { JobQueue } from "../service/jobs";
import type { Job } from "../service/protocol";
import { studioHandlers } from "../service/studio-handlers";
import { quietMac } from "../service/test-service";
import { needsOf } from "./needs";
import {
    learnedVoiceProblem,
    learningFiles,
    mayLearn,
    type OwnVoiceWay,
    ownVoiceLanguage,
    ownVoiceState,
    removeLearningFiles,
    voiceLabel,
    withoutRecording,
} from "./own-voice";
import { madeByAiOf, usedVoice, voiceLines } from "./post-rules";
import { setScript } from "./script";
import { newVideo, readVideo } from "./store";
import { fakeDoor, sentence } from "./test-video";
import { fakeLearner, playedElevenLabs, recordingFile } from "./test-voice";
import { turnVoiceService, voiceServices } from "./voice-services";
import { studioVoices } from "./voices";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";
let recording = "";

beforeEach(() => {
    p.setBackend(prompts.backend);
    folder = mkdtempSync(join(tmpdir(), "clips-own-voice-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    recording = recordingFile(join(folder, "alice-says-it.wav"), 12);
});

afterEach(() => {
    p.setBackend(ownBackend);
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const flags = { name: "Alice", language: "cs", way: "fingerprint" } as const;
const person = { kind: "person", name: null, session: null } as const;

/** One way at the terminal, as most tests need it. */
async function learnOne({
    flags: { name, language, way, writtenConsent },
    learner,
    ...rest
}: Pick<LearnWays, "recording" | "ask" | "agent" | "say"> & {
    flags: { name: string; language: "cs"; way: OwnVoiceWay; writtenConsent?: boolean };
    learner: VoiceLearner;
}) {
    const input = { ...rest, name, language, ways: [way], writtenConsent, learnerOf: () => learner };
    const { voices, failed } = await learnInTerminal(input);

    if (failed[0]) {
        throw new Error(failed[0].why);
    }

    return voices[0] ?? null;
}

/** A terminal with nobody at it: it presses these keys, and each take is as many seconds of speech as the test says. */
function playedTerminal(keys: ("enter" | "leave")[], seconds: number[]) {
    const takes = { recorded: 0, played: 0, shown: [] as string[] };
    const folders: string[] = [];
    const terminal: VoiceTerminal = {
        key: async () => keys.shift() ?? null,
        play: async () => {
            takes.played++;
        },
        show: (text) => takes.shown.push(text),
        record: async ({ output, sampleRateHz = 0, onEvent, signal }) => {
            const sec = seconds[takes.recorded++] ?? 0;
            await Bun.sleep(1);
            signal?.throwIfAborted();
            folders.push(dirname(dirname(output)));
            writeFileSync(output, pcm16([testSpeech(1, sec, sampleRateHz)]));
            onEvent?.({ kind: "level", rms: 0.1, durationMs: sec * 1000 });
            const bytes = statSync(output).size;
            const clip = { path: output, bytes, sampleRateHz, durationMs: sec * 1000, peakRms: 0.1 };
            return { ...clip, channels: 1, encoding: "s16le", endedBy: "stop" };
        },
    };
    return { terminal, takes, folders };
}

const prompts = makeScriptedBackend();
const ownBackend = getBackend();

/** This learner for the ways of this Mac. The service is the played one, and it is off. */
const onThisMac = (learner: VoiceLearner) => (provider: string) =>
    provider === "elevenlabs" ? playedElevenLabs().learner : learner;

/** What he answers, in order. A question that is not among them fails the test. */
function answers(...steps: ScriptedStep[]) {
    prompts.play(steps);
    return prompts.asked;
}

describe("a voice of his own at the terminal", () => {
    test("the question names whose voice it is and the bytes, and a no loads nothing", async () => {
        const { learner, state } = fakeLearner();
        const asked: string[] = [];
        const ask = async (question: string) => {
            asked.push(question);
            return false;
        };

        expect(await learnOne({ recording, flags, ask, agent: null, learner, say: () => {} })).toBeNull();
        await learnOne({
            recording,
            flags: { ...flags, writtenConsent: true },
            ask,
            agent: null,
            learner,
            say: () => {},
        });

        expect(asked).toEqual([
            "Is this your own voice, and may a program learn it? It loads 42.9 MB first.",
            "Do you have the written consent of this person? It loads 42.9 MB first.",
        ]);
        expect(state.loads).toEqual([]);
        expect(listLearnedVoices()).toEqual([]);
    });

    test("an agent is refused before the question, and a yes learns the voice", async () => {
        const { learner, state } = fakeLearner();
        let asked = 0;
        const ask = async () => ++asked > 0;

        await expect(learnOne({ recording, flags, ask, agent: "claude-code", learner, say: () => {} })).rejects.toThrow(
            "Only a person"
        );
        expect([asked, state.loads.length, listLearnedVoices().length]).toEqual([0, 0, 0]);

        const voice = await learnOne({ recording, flags, ask, agent: null, learner, say: () => {} });
        expect(voice).toMatchObject({ name: "Alice", way: "fingerprint", consent: { kind: "own-voice" } });
        expect(state.loads).toEqual(["fingerprint"]);
        expect(listLearnedVoices().map(({ name }) => name)).toEqual(["Alice"]);
    });

    test("without a recording it records him, asks for the rest, and learns both ways after one yes", async () => {
        const { learner, state } = fakeLearner();
        const { terminal, takes, folders } = playedTerminal(["enter", "enter"], [24]);
        const asked = answers(
            step.select("listen"),
            step.select("use"),
            step.text(" Alice "),
            step.select("sk"),
            step.multiselect(["fingerprint", "codes"]),
            step.confirm(true)
        );
        const voices = await learnWithQuestions({
            flags: {},
            agent: null,
            learnerOf: onThisMac(learner),
            terminal,
            say: () => {},
        });

        expect(voices.map(({ name, language, way }) => [name, language, way])).toEqual([
            ["Alice (quick)", "sk", "fingerprint"],
            ["Alice (exact)", "sk", "codes"],
        ]);
        expect(asked.map(({ message }) => message)).toEqual([
            "Recorded 0:24 of speech.",
            "Recorded 0:24 of speech.",
            "What is the voice called?",
            "Which language is spoken in the recording?",
            "How is it learned? Each way makes a voice of its own.",
            "Is this your own voice, and may a program learn it? It loads 5.3 GB first.",
        ]);
        expect(asked[4]?.options?.map(({ hint }) => hint)).toEqual(["loads 42.9 MB", "loads 5.2 GB"]);
        expect(state.loads).toEqual(["fingerprint", "codes"]);
        // It said how long he spoke, it played the take when he asked, and nothing of the recording stays.
        expect(takes.shown.some((line) => line.includes("0:24") && line.includes("Long enough"))).toBe(true);
        expect([takes.played, folders.map((path) => existsSync(path))]).toEqual([1, [false]]);
    });

    test("a take that is too short is said and recorded again, and Escape learns nothing", async () => {
        const { learner } = fakeLearner();
        const { terminal, takes, folders } = playedTerminal(["enter", "enter", "enter", "leave"], [2, 24]);
        answers();
        const all = { flags: {}, agent: null, learnerOf: onThisMac(learner), terminal, say: () => {} };
        expect(await learnWithQuestions(all)).toEqual([]);
        expect([takes.recorded, listLearnedVoices().length, folders.some((path) => existsSync(path))]).toEqual([
            2,
            0,
            false,
        ]);
    });

    test("a no to the question learns nothing and says so", async () => {
        const { learner, state } = fakeLearner();
        const { terminal } = playedTerminal(["enter", "enter"], [24]);
        answers(step.select("use"), step.confirm(false));
        const told = spyOn(prompts.backend.log, "info");
        const rest = { agent: null, learnerOf: onThisMac(learner), terminal, say: () => {} };
        expect(await learnWithQuestions({ ...rest, flags: { ...flags } })).toEqual([]);
        expect([state.loads, told.mock.calls.at(-1)]).toEqual([[], ["Nothing was learned."]]);
    });

    test("what a flag gives is not asked, and a wrong one is refused before he speaks", async () => {
        const { learner } = fakeLearner();
        const { terminal, takes } = playedTerminal(["enter", "enter"], [24]);
        const rest = { agent: null, learnerOf: onThisMac(learner), terminal, say: () => {} };
        const wrong = [
            [{ way: "loud" }, "--way is fingerprint, codes, elevenlabs"],
            [{ language: "de" }, "--language is cs, sk, en"],
            [{ language: "cs,sk" }, "--language takes one language"],
            [{ name: "  " }, "--name is empty"],
            [{ way: "elevenlabs" }, "ElevenLabs is off"],
        ] as const;

        for (const [given, says] of wrong) {
            await expect(learnWithQuestions({ ...rest, flags: given })).rejects.toThrow(says);
        }

        const blocked = fakeLearner();
        blocked.state.blocked = true;
        await expect(learnWithQuestions({ ...rest, learnerOf: onThisMac(blocked.learner), flags: {} })).rejects.toThrow(
            "is not on this Mac yet"
        );
        await expect(learnWithQuestions({ ...rest, agent: "claude-code", flags: {} })).rejects.toThrow("Only a person");
        expect(takes.recorded).toBe(0);

        const asked = answers(step.select("use"), step.confirm(true));
        const [voice] = await learnWithQuestions({ ...rest, flags: { ...flags } });
        expect([voice?.name, asked.length]).toEqual(["Alice", 2]);
    });

    test("a way that fails leaves the others, and the same recording can be tried again", async () => {
        const quick = fakeLearner();
        const exact = fakeLearner();
        exact.state.fail = "The encoder stopped at";
        const { terminal, takes } = playedTerminal(["enter", "enter"], [24]);
        const asked = answers(
            step.select("use"),
            step.confirm(true),
            step.confirm(true),
            step.confirm(true),
            step.confirm(false)
        );
        // One driver for both ways, and only the exact one fails.
        const learner: VoiceLearner = {
            ...quick.learner,
            learn: (input) => (input.way === "codes" ? exact : quick).learner.learn(input),
        };
        const before = process.exitCode;
        const input = { ...flags, way: "fingerprint,codes" };
        const voices = await learnWithQuestions({
            flags: input,
            agent: null,
            learnerOf: onThisMac(learner),
            terminal,
            say: () => {},
        });
        const code = process.exitCode;
        process.exitCode = before ?? 0;

        expect([voices.map(({ name }) => name), takes.recorded, code]).toEqual([["Alice (quick)"], 1, 1]);
        expect(asked.map(({ message }) => message).filter((message) => message.startsWith("Try again"))).toHaveLength(
            2
        );
    });

    test("a recording that cannot be looked at is said without its path", async () => {
        const { learner } = fakeLearner();
        // Too long for every file system, so the look at it fails with a message that repeats it.
        const long = join(folder, `alice-${"x".repeat(300)}.wav`);
        const failed = await mayLearn({ recording: long, way: "fingerprint", loadsBytes: 0, learner }).catch(
            (error: Error) => error.message
        );
        expect(failed).toBe("This recording cannot be opened. Choose another file.");
    });

    test("no error keeps the path or the name of the recording", async () => {
        const { learner, state } = fakeLearner();
        // A driver may name the file that the person gave, and not only the link that it was handed.
        state.fail = `The encoder stopped at ${recording} and`;
        const failed = await learnOne({
            recording,
            flags,
            ask: async () => true,
            agent: null,
            learner,
            say: () => {},
        }).catch((error: Error) => error.message);

        expect(failed).toStartWith("The encoder stopped at the recording and ");
        expect(failed).not.toContain("alice-says-it");
        expect(withoutRecording(new Error(`There is no recording at ${recording}`), recording).message).toBe(
            "There is no recording at the recording"
        );
    });
});

describe("what a learned voice needs and how it is named", () => {
    test("a language that no way speaks is refused in words", () => {
        expect(["cs", "cs-CZ", "sk", "en-US"].map(ownVoiceLanguage)).toEqual(["cs", "cs", "sk", "en"]);
        expect(() => ownVoiceLanguage("de")).toThrow(
            "A voice can be made for Czech, Slovak and English, not for German."
        );
    });

    test("the quick way stands first, and a missing program is said without a command", async () => {
        const { learner, state } = fakeLearner();
        const service = playedElevenLabs().learner;
        const learnerOf = (provider: string) => (provider === "zonos3" ? learner : service);
        const free = await ownVoiceState(learnerOf);
        expect(free.ways.map(({ id, missing }) => [id, missing?.size])).toEqual([
            ["fingerprint", "42.9 MB"],
            ["codes", "5.2 GB"],
        ]);
        expect(free.ways.map(({ why, sendsTo }) => [why, sendsTo])).toEqual([
            [null, null],
            [null, null],
        ]);
        expect(free.ways[0]?.hint).toBe("20 to 30 seconds in a quiet room, without music. The recording is not kept.");

        state.blocked = true;
        const blocked = await ownVoiceState(learnerOf);
        expect(blocked.ways.map(({ why }) => why)).toEqual([
            "The program that learns a voice is not on this Mac yet.",
            "The program that learns a voice is not on this Mac yet.",
        ]);
        await expect(mayLearn({ recording, way: "fingerprint", loadsBytes: 1e12, learner })).rejects.toThrow(
            "not on this Mac yet"
        );
    });

    test("a load says how far it is, and its files can go while the voice stays", async () => {
        const { learner, state } = fakeLearner();
        const learnerOf = () => learner;
        const said: string[] = [];
        expect(learningFiles(learnerOf)).toBeNull();
        await learnOne({
            recording,
            flags: { ...flags, way: "codes" },
            ask: async () => true,
            agent: null,
            learner,
            say: (line) => said.push(line),
        });
        expect(said.slice(0, 2)).toEqual(["Loading 5.2 GB", "Loading 5.2 GB, 50 %"]);
        expect(learningFiles(learnerOf)?.size).toBe("5.2 GB");

        await removeLearningFiles(learnerOf);
        expect([learningFiles(learnerOf), state.loaded.size]).toEqual([null, 0]);
        expect(listLearnedVoices().map(({ name }) => name)).toEqual(["Alice"]);
    });

    test("more to load than the person saw is refused", async () => {
        const { learner } = fakeLearner();

        await expect(mayLearn({ recording, way: "codes", loadsBytes: 45_000_000, learner })).rejects.toThrow(
            "more than you said yes to"
        );
        expect(await mayLearn({ recording, way: "codes", loadsBytes: 5_600_000_000, learner })).toBe(5_600_000_000);
    });

    test("a voice that is gone is said by its name, once for the video, and no other voice takes its place", async () => {
        const { learner } = fakeLearner();
        const voice = await learnOne({
            recording,
            flags,
            ask: async () => true,
            agent: null,
            learner,
            say: () => {},
        });
        const id = voice?.id ?? "";
        const own = (await studioVoices({ language: "cs", find: () => undefined })).filter(
            ({ group }) => group === "own"
        );
        expect(own.map(({ title, voice: row }) => [title, row.name])).toEqual([["Alice, ZONOS3-Mini", id]]);
        expect(voiceLabel("zonos3", id)).toBe("Alice");
        expect(learnedVoiceProblem({ provider: "zonos3", name: id }, new Set())).toBeNull();
        expect(learnedVoiceProblem({ provider: "zonos3", name: id }, new Set(["zonos3"]))).toContain("speaks");

        const gone = "alice-0a1b2c";
        expect(voiceLabel("zonos3", gone)).toBe("alice");
        const { id: videoId, revision } = await newVideo({ series: "science", question: "Why?", id: "cloud" });
        const scenes = ["s1", "s2"].map((name) => {
            const { verdict: _verdict, ...scene } = sentence(name, "One cloud.");
            return scene;
        });
        const maker = { accountId: "this-mac", provider: "zonos3", model: "zonos3-mini", name: gone };
        await setScript({ videoId, revision, change: { scenes, voice: maker } });
        const door = {
            ...fakeDoor(join(folder, "made"), [
                {
                    provider: "zonos3",
                    model: "zonos3-mini",
                    kind: "speech" as const,
                    title: "Z",
                    shape: {},
                    price: [],
                    readAt: "",
                },
            ]),
            unusable: (asked: { provider: string; name?: string }) => {
                const say = learnedVoiceProblem(asked, new Set());
                return say ? { say, inTerminal: say } : null;
            },
        };
        const now = () => {
            const needs = needsOf({ video: readVideo(videoId), door, until: "voice", mayPay: () => true });
            return needs.map(({ state, why, waitsForModel }) => [state, why, waitsForModel]);
        };
        const says: ReturnType<typeof now>[number] = [
            "asks",
            'The voice "alice" is not on this Mac. Choose another voice.',
            true,
        ];
        expect(now()).toEqual([says, says]);

        // One order serves both sentences, which say the same. A part that is on its way goes on, and a stopped one rests.
        const [need] = needsOf({ video: readVideo(videoId), door, until: "voice", mayPay: () => true });
        const order = await door.make(need?.wish ?? expect.unreachable("no wish"), new AbortController().signal);
        order.state = "queued";
        expect(now().map(([state]) => state)).toEqual(["working", "working"]);
        order.stoppedAt = "2026-12-30T09:00:00.000Z";
        expect(now()).toEqual([says, says]);
        expect(madeByAiOf(readVideo(videoId)).reason).toBe("a generated voice (alice)");
    });
});

describe("a service that learns the voice", () => {
    const sent = { ...flags, way: "elevenlabs" } as const;
    const quiet = { recording, agent: null, say: () => {} };
    const learnerOf = (service: VoiceLearner) => (provider: string) =>
        provider === "elevenlabs" ? service : fakeLearner().learner;

    test("it is off at first: no way names it, and nothing asks or sends", async () => {
        const { learner, asked } = playedElevenLabs();
        const ways = async () => (await ownVoiceState(learnerOf(learner))).ways.map(({ id }) => id);
        const ask = async () => true;
        expect(await ways()).toEqual(["fingerprint", "codes"]);
        await expect(learnOne({ ...quiet, recording, flags: sent, ask, learner })).rejects.toThrow("ElevenLabs is off");

        turnVoiceService("elevenlabs", true);
        expect(await ways()).toEqual(["fingerprint", "codes", "elevenlabs"]);
        turnVoiceService("elevenlabs", false);
        expect(await ways()).toEqual(["fingerprint", "codes"]);
        expect(asked).toEqual([]);
        expect(() => turnVoiceService("zonos3", true)).toThrow("nothing to turn on");
    });

    test("the question names the site, and a no sends nothing", async () => {
        turnVoiceService("elevenlabs", true);
        const { learner, asked } = playedElevenLabs();
        const questions: string[] = [];
        const ask = async (question: string) => questions.push(question) < 1;
        expect(await learnOne({ ...quiet, recording, flags: sent, ask, learner })).toBeNull();
        expect(questions).toEqual([
            "Is this your own voice, and may ElevenLabs learn it? The recording is sent to elevenlabs.io, and the voice stays there until you forget it.",
        ]);
        expect([asked, listLearnedVoices()]).toEqual([[], []]);
    });

    test("a held voice is a row with its price and its name, and a post says that AI made it, also when it is gone", async () => {
        turnVoiceService("elevenlabs", true);
        const { learner } = playedElevenLabs();
        const voice = await learnOne({ ...quiet, recording, flags: sent, ask: async () => true, learner });
        const rows = async () =>
            (await studioVoices({ language: "cs-CZ", find: () => undefined })).filter(({ group }) => group === "own");
        const [row] = await rows();
        expect(row).toEqual({
            voice: { accountId: "acc_voice", provider: "elevenlabs", model: "eleven_v4", name: "v_new" },
            title: "Alice, ElevenLabs v4",
            group: "own",
            note: "It costs $0.08 for 1000 letters. A post says that the voice is made by AI.",
            missing: null,
            learned: { id: voice?.id ?? "", heldAt: "ElevenLabs" },
        });
        expect(voiceLabel("elevenlabs", "v_new")).toBe("Alice");
        // A voice of the service that nobody learned here is a normal voice, and not one that is gone.
        expect([
            voiceLabel("elevenlabs", "v_site"),
            learnedVoiceProblem({ provider: "elevenlabs", name: "v_site" }, new Set()),
        ]).toEqual(["v_site", null]);

        const lineOf = (name: string) =>
            voiceLines("cs", [usedVoice({ provider: "elevenlabs", model: "eleven_v4", name })], mediaOffers());
        expect(lineOf("v_new")).toEqual(["Hlas vytvořila umělá inteligence."]);
        expect(lineOf("v_site")).toEqual([]);

        turnVoiceService("elevenlabs", false);
        expect(await rows()).toHaveLength(1);
        await forgetVoice(voice?.id ?? "", learner);
        expect(await rows()).toEqual([]);
        // The sentences that it spoke are still there, and a new build of them says so too.
        expect([lineOf("v_new"), lineOf("v_site")]).toEqual([["Hlas vytvořila umělá inteligence."], []]);
    });

    test("a choice that cannot be read counts as off, and only its own row says so", async () => {
        turnVoiceService("elevenlabs", true);
        const { learner } = playedElevenLabs();
        const path = clipsDir("voice-services.json");
        mkdirSync(clipsDir(), { recursive: true });
        writeFileSync(path, '{"version":7}');
        expect((await ownVoiceState(learnerOf(learner))).ways.map(({ id }) => id)).toEqual(["fingerprint", "codes"]);
        const ask = async () => true;
        await expect(learnOne({ ...quiet, recording, flags: sent, ask, learner })).rejects.toThrow("ElevenLabs is off");
        const why = `It is off, because the file with your choice cannot be read: ${path}`;
        expect(await voiceServices()).toEqual([
            { provider: "elevenlabs", title: "ElevenLabs", site: "elevenlabs.io", on: false, why, unread: true },
        ]);
    });
});

describe("learning a voice as a job of the service", () => {
    function service(site?: VoiceLearner) {
        const { learner, state } = fakeLearner();
        const results: Job[] = [];
        const queue = new JobQueue({
            store: new JobStore(clipsDir("jobs")),
            mac: () => quietMac.read(),
            onChange: (job) => results.push(job),
        });
        const loadPage = () => Promise.reject(new Error("no page"));
        const deps = {
            openDoor: async () => fakeDoor(join(folder, "made")),
            loadPage,
            download: () => undefined,
            learner: (provider: string) => (site && provider === "elevenlabs" ? site : learner),
        };
        const handlers = studioHandlers({ jobs: queue, changed: () => undefined, deps });
        const context = { by: () => person, signal: new AbortController().signal };
        const asked = {
            recording,
            name: "Alice",
            language: "cs" as const,
            way: "fingerprint" as const,
            consent: "own-voice" as const,
            loadsBytes: 45_000_000,
            confirmed: true as const,
        };
        const learn = (change: Partial<typeof asked> = {}) =>
            handlers["studio.learnVoice"]({ ...asked, ...change }, context);
        return { queue, state, learn, handlers, context };
    }

    const jobFiles = () =>
        readdirSync(clipsDir("jobs"))
            .map((name) => readFileSync(join(clipsDir("jobs"), name), "utf8"))
            .join("\n");
    const until = async (what: string, isTrue: () => boolean) => {
        const end = Date.now() + 15_000;

        while (!isTrue()) {
            if (Date.now() > end) {
                throw new Error(`It never happened: ${what}`);
            }

            await Bun.sleep(10);
        }
    };

    test("a wrong size and a missing file are refused, and a learned voice comes back as a row", async () => {
        const { queue, state, learn, handlers, context } = service();
        queue.open();
        await expect(learn({ loadsBytes: 0 })).rejects.toThrow("more than you said yes to");
        await expect(learn({ recording: join(folder, "no.wav") })).rejects.toThrow("not there any more");
        await expect(
            handlers["studio.learnVoice"](
                {
                    recording,
                    name: "Alice",
                    language: "cs",
                    way: "fingerprint",
                    consent: "own-voice",
                    loadsBytes: 45_000_000,
                    confirmed: true,
                },
                { ...context, by: () => ({ kind: "agent", name: "codex", session: null }) }
            )
        ).rejects.toThrow("Only a person");
        expect(queue.list()).toEqual([]);

        await learn();
        await until("it ended", () => queue.idle());
        const [job] = queue.list();
        expect(job).toMatchObject({ kind: "voice.learn", state: "done", label: "Making the voice Alice" });
        expect(job.result?.voice).toMatchObject({ title: "Alice, ZONOS3-Mini", group: "own" });
        expect(state.loads).toEqual(["fingerprint"]);
        expect(jobFiles()).not.toContain("alice-says-it");

        const id = job.result?.voice?.voice.name ?? "";
        await handlers["studio.forgetVoice"]({ id, confirmed: true });
        expect(listLearnedVoices()).toEqual([]);
        queue.close();
    });

    test("a recording goes to a service only when the window named that site, and forgetting deletes the voice there", async () => {
        turnVoiceService("elevenlabs", true);
        const { learner, asked } = playedElevenLabs();
        const { queue, handlers, context } = service(learner);
        const learn = (sendsTo?: string) =>
            handlers["studio.learnVoice"](
                {
                    recording,
                    name: "Alice",
                    language: "cs",
                    way: "elevenlabs",
                    consent: "own-voice",
                    loadsBytes: 0,
                    confirmed: true,
                    ...(sendsTo ? { sendsTo } : {}),
                },
                context
            );
        queue.open();
        await expect(learn()).rejects.toThrow("The recording goes to elevenlabs.io");
        await expect(learn("example.com")).rejects.toThrow("The recording goes to elevenlabs.io");
        expect([queue.list(), asked]).toEqual([[], []]);

        await learn("elevenlabs.io");
        await until("it ended", () => queue.idle());
        const learned = queue.list()[0]?.result?.voice?.learned;
        expect(learned?.heldAt).toBe("ElevenLabs");
        expect(asked).toEqual(["GET /v1/user/subscription", "POST /v1/voices/add"]);
        expect(jobFiles()).not.toContain("alice-says-it");
        await handlers["studio.forgetVoice"]({ id: learned?.id ?? "", confirmed: true });
        expect([asked.at(-1), listLearnedVoices()]).toEqual(["DELETE /v1/voices/v_new", []]);
        queue.close();
    });

    test("a stop in the middle makes no voice", async () => {
        const { queue, state, learn, handlers } = service();
        let began = false;
        state.gate = (signal) =>
            new Promise((_, reject) => {
                began = true;
                signal?.addEventListener("abort", () => reject(signal.reason));
            });
        queue.open();
        const { jobId } = await learn();
        await until("it begins", () => began);
        await expect(handlers["studio.removeLearningFiles"]({ confirmed: true })).rejects.toThrow("is being made");
        expect(state.loaded.size).toBe(1);
        queue.cancel(jobId);
        await until("it ended", () => queue.idle());
        expect(queue.list()).toMatchObject([{ state: "cancelled" }]);
        expect(listLearnedVoices()).toEqual([]);
        queue.close();
    });

    test("after a restart it does not go on by itself, and no file of it names the recording", async () => {
        const first = service();
        let began = false;
        first.state.gate = (signal) =>
            new Promise((_, reject) => {
                began = true;
                signal?.addEventListener("abort", () => reject(signal.reason));
            });
        first.queue.open();
        await first.learn();
        await until("it begins", () => began);
        expect(jobFiles()).not.toContain("alice-says-it");
        first.queue.close();

        const next = service();
        next.queue.open();
        await until("it ended", () => next.queue.idle());
        expect(next.queue.list()).toMatchObject([{ kind: "voice.learn", state: "failed" }]);
        expect([next.state.learned, listLearnedVoices().length]).toEqual([0, 0]);
        expect(existsSync(recording)).toBe(true);
        expect(SafeJSON.stringify(next.queue.list())).not.toContain("alice-says-it");
        next.queue.close();
    });
});
