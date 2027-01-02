import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CUE_GROUP_TITLES, cuesFor } from "@genesiscz/utils/ai/cues/guide";
import { zyphraLearner } from "@genesiscz/utils/ai/providers/zyphra/learner";
import { testSpeech } from "@genesiscz/utils/audio/test-speech";
import { pcm16, samplesOfWav, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import { createConfigStore } from "@genesiscz/utils/genesis-tools/actions/config";
import { createAreaEventBus } from "@genesiscz/utils/genesis-tools/actions/events";
import type { EngineDeps } from "@genesiscz/utils/genesis-tools/actions/registry";
import { runAreaAction } from "@genesiscz/utils/genesis-tools/actions/run";
import { memoryStateStore } from "@genesiscz/utils/genesis-tools/actions/state";
import { AREAS } from "@genesiscz/utils/genesis-tools/areas";
import { SafeJSON } from "@genesiscz/utils/json";
import { SayConfigManager } from "@genesiscz/utils/macos/SayConfigManager";
import * as p from "@genesiscz/utils/prompts/p";
import { makeScriptedBackend, type ScriptedStep, step } from "@genesiscz/utils/prompts/p/__tests__/test-backend";
import { getBackend } from "@genesiscz/utils/prompts/p/backend";
import { personConsent } from "./consent";
import {
    forgetAtDesk,
    learnAtDesk,
    loadPartAtDesk,
    removePartAtDesk,
    sampleVoice,
    stopAtDesk,
    voicesState,
} from "./desk";
import { chooseModelPart, voiceModels } from "./models";
import { learnOwnVoice, loadsTogether, mayLearn, ownVoiceState, withoutRecording } from "./own-voice";
import { READ_THIS } from "./reading";
import { changeSayProfile, endVoice, learnedFor, sayProfiles, saySpeaker, sayVoiceOf, speakForSay } from "./say-voice";
import {
    type LearnedVoiceRow,
    type LearningNow,
    type LoadingNow,
    OWN_VOICE_LANGUAGES,
    OWN_VOICE_WAYS,
    type OwnVoiceWay,
    voicesStateSchema,
} from "./schemas";
import { turnVoiceService, voiceServices } from "./services";
import { voiceSettingsPath } from "./settings";
import { getLearnedVoice, listLearnedVoices, saveVoice, voiceDir } from "./store";
import { type LearnWays, learnInTerminal, learnWithQuestions, type VoiceTerminal } from "./terminal";
import { fakeLearner, playedElevenLabs, recordingFile } from "./test-voice";
import type { VoiceLearner } from "./types";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";
let recording = "";

beforeEach(() => {
    p.setBackend(prompts.backend);
    folder = mkdtempSync(join(tmpdir(), "gt-own-voice-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    recording = recordingFile(join(folder, "alice-says-it.wav"), 12);
});

afterEach(() => {
    p.setBackend(ownBackend);
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const flags = { name: "Alice", language: "cs", way: "fingerprint" } as const;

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
const onThisMac = (learner: VoiceLearner, service?: VoiceLearner) => (provider: string) =>
    provider === "elevenlabs"
        ? (service ?? playedElevenLabs().learner)
        : provider === "zyphra"
          ? zyphraLearner
          : learner;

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
            "Is this your own voice, and may a program learn it? It loads 45.0 MB first.",
            "Do you have the written consent of this person? It loads 45.0 MB first.",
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
            "Is this your own voice, and may a program learn it? It loads 5.6 GB first.",
        ]);
        expect(asked[4]?.options?.map(({ hint }) => hint)).toEqual([
            "ZONOS3-Mini on this Mac, loads 45.0 MB",
            "ZONOS3-Mini on this Mac, loads 5.6 GB",
        ]);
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
            [{ way: "loud" }, "--way is fingerprint, codes, elevenlabs, zyphra"],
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
    test("the quick way stands first, and a missing program is said without a command", async () => {
        const { learner, state } = fakeLearner();
        const service = playedElevenLabs().learner;
        const learnerOf = (provider: string) => (provider === "zonos3" ? learner : service);
        const free = await ownVoiceState(learnerOf);
        expect(free.ways.map(({ id, missing }) => [id, missing?.size])).toEqual([
            ["fingerprint", "45.0 MB"],
            ["codes", "5.6 GB"],
        ]);
        expect(free.ways.map(({ why, sendsTo }) => [why, sendsTo])).toEqual([
            [null, null],
            [null, null],
        ]);
        expect(free.ways[0]?.hint).toBe(
            "20 to 30 seconds in a quiet room, without music. The recording is kept in your library of recordings, where you can remove it."
        );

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
        const partsHere = async () =>
            (await voiceModels(learnerOf)).flatMap(({ parts }) =>
                parts.flatMap((part) => (part.missing ? [] : [part.id]))
            );
        expect(await partsHere()).toEqual(["speak"]);
        await learnOne({
            recording,
            flags: { ...flags, way: "codes" },
            ask: async () => true,
            agent: null,
            learner,
            say: (line) => said.push(line),
        });
        expect(said.slice(0, 2)).toEqual(["Loading 5.6 GB", "Loading 5.6 GB, 50 %"]);
        expect(await partsHere()).toEqual(["speak", "codes"]);

        await removePartAtDesk({ model: "zonos3-mini", part: "codes" }, learnerOf);
        expect([await partsHere(), [...state.loaded]]).toEqual([["speak"], ["speak"]]);
        expect(listLearnedVoices().map(({ name }) => name)).toEqual(["Alice"]);
    });

    test("more to load than the person saw is refused", async () => {
        const { learner } = fakeLearner();

        await expect(mayLearn({ recording, way: "codes", loadsBytes: 45_000_000, learner })).rejects.toThrow(
            "more than you said yes to"
        );
        expect(await mayLearn({ recording, way: "codes", loadsBytes: 5_600_000_000, learner })).toBe(5_600_000_000);
    });

    test("a voice is learned with the part that speaks it, and two ways load that part once", async () => {
        const { learner, state } = fakeLearner();
        state.loaded.delete("speak");
        const both = (["fingerprint", "codes"] as const).map((way) => ({ way, learner }));
        expect(await loadsTogether(both)).toBe(1_100_000_000 + 45_000_000 + 5_600_000_000);
        await expect(mayLearn({ recording, way: "fingerprint", loadsBytes: 45_000_000, learner })).rejects.toThrow(
            "It has to load 1.1 GB"
        );

        const said: (number | null)[] = [];
        await learnOwnVoice({
            recording,
            name: "Alice",
            language: "cs",
            way: "codes",
            consent: personConsent({ kind: "own-voice", agent: null }),
            loadsBytes: 6_700_000_000,
            learner,
            progress: (share, words) => words.startsWith("Loading") && said.push(share),
        });
        expect(state.loads).toEqual(["speak", "codes"]);
        expect(said.map((share) => share && Math.round(share * 100))).toEqual([null, 8, 58]);
    });
});

describe("a service that learns the voice", () => {
    const sent = { ...flags, way: "elevenlabs" } as const;
    const quiet = { recording, agent: null, say: () => {} };
    const learnerOf = (service: VoiceLearner) => (provider: string) =>
        provider === "elevenlabs" ? service : provider === "zyphra" ? zyphraLearner : fakeLearner().learner;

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

    test("a choice that cannot be read counts as off, and only its own row says so", async () => {
        turnVoiceService("elevenlabs", true);
        const { learner } = playedElevenLabs();
        const path = voiceSettingsPath();
        writeFileSync(path, '{"version":7}');
        expect((await ownVoiceState(learnerOf(learner))).ways.map(({ id }) => id)).toEqual(["fingerprint", "codes"]);
        const ask = async () => true;
        await expect(learnOne({ ...quiet, recording, flags: sent, ask, learner })).rejects.toThrow("ElevenLabs is off");
        const why = `It is off, because the file with your choice cannot be read: ${path}`;
        expect(await voiceServices()).toEqual([
            { provider: "elevenlabs", title: "ElevenLabs", site: "elevenlabs.io", on: false, why, unread: true },
            { provider: "zyphra", title: "ZONOS3-Small", site: "zyphra.com", on: false, why, unread: true },
        ]);
    });
});

/** A voice of this Mac, learned in no time. */
const learnedHere = (name = "Alice", learner = fakeLearner().learner) =>
    learnOwnVoice({
        recording,
        name,
        language: "cs",
        way: "fingerprint",
        consent: personConsent({ kind: "own-voice", agent: null }),
        loadsBytes: 1e9,
        learner,
    });

describe("the Voices window", () => {
    test("reads the answer that its Swift tests and its pictures use", () => {
        const answer = SafeJSON.parse(readFileSync(join(import.meta.dir, "__fixtures__/window.json"), "utf8"));
        const state = voicesStateSchema.parse(answer);
        expect(state.reading.map(({ language, lines }) => [language, lines])).toEqual(
            OWN_VOICE_LANGUAGES.map((language) => [language, [...READ_THIS[language]]])
        );
        // A service that is off is not among the ways of a window.
        expect(state.ways.map(({ id }) => id)).toEqual(OWN_VOICE_WAYS.filter((id) => id !== "zyphra"));

        const { provider, model } = state.voices[0] ?? {};
        const shown = cuesFor(provider ?? "", model ?? null).map((cue) => ({
            ...cue,
            group: CUE_GROUP_TITLES[cue.group],
        }));
        expect(SafeJSON.parse(readFileSync(join(import.meta.dir, "__fixtures__/cues.json"), "utf8"))).toEqual({
            cues: shown,
        });
    });

    const quickWay = { id: "fingerprint", loadsBytes: 45_000_000, sendsTo: null } as const;
    const exactWay = { id: "codes", loadsBytes: 5_600_000_000, sendsTo: null } as const;
    const args = { recording: "", name: "Alice", language: "cs", ways: [quickWay], consent: "own-voice" } as const;

    test("it learns each way, says how far it is, and the newest voice stands first", async () => {
        const { learner } = fakeLearner();
        const told: LearningNow[] = [];
        const { voices, failed } = await learnAtDesk({
            args: { ...args, recording, ways: [quickWay, exactWay] },
            told: (now) => told.push(now),
            learnerOf: onThisMac(learner),
        });

        expect([voices.map(({ name }) => name), failed]).toEqual([["Alice (quick)", "Alice (exact)"], []]);
        expect(told.map(({ words, share }) => [words, share])).toContainEqual(["Loading 5.6 GB", 0.5]);

        const state = await voicesState(onThisMac(learner));
        const row = ({ name, way, language, heldAt }: LearnedVoiceRow) => [name, way, language, heldAt];
        expect(state.voices.map(row)).toEqual([
            ["Alice (exact)", "exact", "Czech", null],
            ["Alice (quick)", "quick", "Czech", null],
        ]);
        // The part that speaks, and what the two ways have loaded.
        expect([state.learning, state.loading, state.models[0]?.here?.size]).toEqual([null, null, "6.7 GB"]);
        expect(state.reading.map(({ title, lines }) => [title, lines.length > 4])).toEqual([
            ["Czech", true],
            ["Slovak", true],
            ["English", true],
        ]);
    });

    test("what he did not see is refused before anything is loaded or sent", async () => {
        const { learner, state } = fakeLearner();
        turnVoiceService("elevenlabs", true);
        const { learner: site, asked } = playedElevenLabs();
        const learnerOf = onThisMac(learner, site);
        const learn = (change: Partial<Parameters<typeof learnAtDesk>[0]["args"]>) =>
            learnAtDesk({ args: { ...args, recording, ways: [quickWay], ...change }, learnerOf });

        await expect(learn({ recording: join(folder, "no.wav") })).rejects.toThrow("not there any more");
        await expect(learn({ ways: [{ ...quickWay, loadsBytes: 0 }] })).rejects.toThrow("more than you said yes to");
        await expect(learn({ ways: [{ id: "elevenlabs", loadsBytes: 0, sendsTo: null }] })).rejects.toThrow(
            "another place than the one you saw"
        );
        // One wrong way stops the others too: he said yes to all of it or to nothing.
        await expect(learn({ ways: [quickWay, { ...exactWay, sendsTo: "elevenlabs.io" }] })).rejects.toThrow(
            "another place"
        );
        expect([state.loads, asked, listLearnedVoices()]).toEqual([[], [], []]);

        const sent = await learn({ ways: [{ id: "elevenlabs", loadsBytes: 0, sendsTo: "elevenlabs.io" }] });
        expect(sent.voices[0]?.consent.sendsTo).toBe("elevenlabs.io");
        const [row] = (await voicesState(learnerOf)).voices;
        expect([row?.heldAt, row?.canListen]).toEqual(["ElevenLabs", false]);
        await expect(sampleVoice({ id: row?.id ?? "" })).rejects.toThrow("takes money");
        await forgetAtDesk(row?.id ?? "", learnerOf);
        expect(asked.at(-1)).toBe("DELETE /v1/voices/v_new");
    });

    test("one voice at a time, its files stay while it is made, and a stop makes no voice", async () => {
        const { learner, state } = fakeLearner();
        const stop = new AbortController();
        const began = Promise.withResolvers<void>();
        state.gate = (signal) =>
            new Promise((_, reject) => {
                began.resolve();
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
        const learnerOf = onThisMac(learner);
        const first = learnAtDesk({ args: { ...args, recording, ways: [quickWay] }, signal: stop.signal, learnerOf });
        await began.promise;

        expect((await voicesState(learnerOf)).learning?.name).toBe("Alice");
        await expect(learnAtDesk({ args: { ...args, recording, ways: [quickWay] }, learnerOf })).rejects.toThrow(
            'The voice "Alice" is being made'
        );
        const quick = { model: "zonos3-mini", part: "fingerprint" };
        await expect(removePartAtDesk(quick, learnerOf)).rejects.toThrow("is being made");
        const load = { args: { ...quick, loadsBytes: 45_000_000 }, learnerOf };
        await expect(loadPartAtDesk(load)).rejects.toThrow("is being made");

        stop.abort(new Error("he closed it"));
        await expect(first).rejects.toThrow("he closed it");

        // The key of the window does the same, without the call that began it.
        const again = learnAtDesk({ args: { ...args, recording, ways: [quickWay] }, learnerOf });
        stopAtDesk();
        await expect(again).rejects.toThrow("You stopped it");
        expect([listLearnedVoices(), (await voicesState(learnerOf)).learning]).toEqual([[], null]);
        await removePartAtDesk(quick, learnerOf);
        expect([...state.loaded]).toEqual(["speak"]);
    });

    test("a model says what it is, and a part is loaded, chosen and taken away", async () => {
        const { learner, state } = fakeLearner();
        const learnerOf = onThisMac(learner);
        const full = { model: "zonos3-mini", part: "full-sound" };
        const row = async (id = "full-sound") => {
            const [model] = await voiceModels(learnerOf);
            return model?.parts.find((part) => part.id === id);
        };
        const [model] = await voiceModels(learnerOf);
        expect([model?.title, model?.here?.size, model?.folder, model?.why, model?.build]).toEqual([
            "ZONOS3-Mini",
            "1.1 GB",
            null,
            null,
            null,
        ]);
        expect(await row()).toMatchObject({ size: { size: "2.2 GB" }, missing: { size: "2.2 GB" }, inUse: false });
        expect(() => chooseModelPart({ ...full, on: true }, learnerOf)).toThrow("Load it first");
        expect(() => chooseModelPart({ ...full, part: "codes", on: true }, learnerOf)).toThrow("is no choice");

        // The person saw a smaller size, so nothing comes.
        await expect(loadPartAtDesk({ args: { ...full, loadsBytes: 1e9 }, learnerOf })).rejects.toThrow(
            "more than you said yes to"
        );
        expect(state.loads).toEqual([]);

        const told: LoadingNow[] = [];
        await loadPartAtDesk({ args: { ...full, loadsBytes: 2.2e9 }, told: (now) => told.push(now), learnerOf });
        expect(told.at(-1)).toMatchObject({ ...full, words: "Loading 2.2 GB", share: 0.5 });
        expect(await row()).toMatchObject({ missing: null, inUse: true });
        chooseModelPart({ ...full, on: false }, learnerOf);
        expect((await row())?.inUse).toBe(false);
        chooseModelPart({ ...full, on: true }, learnerOf);
        await removePartAtDesk(full, learnerOf);
        expect(await row()).toMatchObject({ missing: { size: "2.2 GB" }, inUse: false });

        // A voice that is here speaks with the part that speaks, so that one stays as long as the voice.
        const speak = { ...full, part: "speak" };
        const { id } = await learnedHere();
        expect((await row("speak"))?.stays).toBe("Your voices speak with it.");
        await expect(removePartAtDesk(speak, learnerOf)).rejects.toThrow("This part stays");
        await forgetAtDesk(id, learnerOf);
        await removePartAtDesk(speak, learnerOf);
        expect((await row("speak"))?.missing?.size).toBe("1.1 GB");

        state.blocked = true;
        const [without] = await voiceModels(learnerOf);
        expect(without?.why).toContain("not on this Mac yet");
        expect(without?.build?.command).toMatch(/^sh .*test-voice\.ts'?$/);
        await expect(loadPartAtDesk({ args: { ...speak, loadsBytes: 2e9 }, learnerOf })).rejects.toThrow(
            "not on this Mac"
        );
    });

    test("a load can be stopped, and no voice is made while it runs", async () => {
        const { learner, state } = fakeLearner();
        const learnerOf = onThisMac(learner);
        const began = Promise.withResolvers<void>();
        state.loadGate = (signal) =>
            new Promise((_, reject) => {
                began.resolve();
                signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
        const args = { model: "zonos3-mini", part: "full-sound", loadsBytes: 2.2e9 };
        const load = loadPartAtDesk({ args, learnerOf });
        await began.promise;
        expect((await voicesState(learnerOf)).loading).toMatchObject({ part: "full-sound", share: 0.5 });
        await expect(
            learnAtDesk({
                args: { recording, name: "Alice", language: "cs", ways: [quickWay], consent: "own-voice" },
                learnerOf,
            })
        ).rejects.toThrow("is being loaded");
        stopAtDesk();
        await expect(load).rejects.toThrow("You stopped it. Nothing was loaded.");
        const after = await voicesState(learnerOf);
        expect([after.loading, after.models[0]?.parts[1]?.inUse]).toEqual([null, false]);
    });

    test("a sample is one file in the folder of the voice, and goes with it", async () => {
        const { id } = await learnedHere();
        const spoken: [string, string | undefined, string | undefined][] = [];
        const engineOf = () => ({
            type: "zonos3" as const,
            isAvailable: async () => true,
            supports: () => true,
            synthesize: async (text: string, options?: { voice?: string; language?: string }) => {
                spoken.push([text, options?.voice, options?.language]);
                return { audio: readFileSync(recording), contentType: "audio/wav" };
            },
        });
        const first = await sampleVoice({ id, engineOf });
        const second = await sampleVoice({ id, text: " Good evening. ", language: "en", engineOf });

        expect(spoken).toEqual([
            ["Ahoj, takhle zní můj hlas, když ho mluví počítač.", id, "cs"],
            ["Good evening.", id, "en"],
        ]);
        expect(dirname(second.path)).toBe(voiceDir(id));
        expect([existsSync(first.path), statSync(second.path).mode & 0o777]).toEqual([false, 0o600]);
        expect(readdirSync(voiceDir(id)).filter((name) => name.startsWith("sample-"))).toHaveLength(1);
    });

    test("an agent reads the list, and only a person learns, ends or turns on", async () => {
        const { id } = await learnedHere();
        const run = (agent: boolean, action: string, params: unknown) => {
            const deps: EngineDeps = {
                config: createConfigStore({ registry: AREAS, file: join(folder, "config.json") }),
                state: memoryStateStore(),
                facts: {
                    platform: () => "darwin",
                    isAgent: () => agent,
                    isTest: () => true,
                    appBundle: () => ({ installed: false, launcher: false, routingOff: false, path: "/None.app" }),
                    appManifest: () => null,
                    hasDisplay: async () => false,
                    hasTerminal: () => false,
                },
                app: { rpc: async () => ({ ok: false, error: { code: "refused_in_test", message: "test" } }) },
                builder: null,
                events: createAreaEventBus(),
                now: () => new Date(),
                // In the service the caller decides, and not whoever started this test.
                service: {
                    journal: expect.anything(),
                    hasClient: () => false,
                    present: () => Promise.reject(new Error("no window in a test")),
                },
            };
            return runAreaAction(AREAS, action, params, deps);
        };
        const personOnly: [string, unknown][] = [
            ["voices.learn", { ...args, recording, ways: [quickWay] }],
            ["voices.forget", { id }],
            ["voices.stop", {}],
            ["voices.loadPart", { model: "zonos3-mini", part: "full-sound", loadsBytes: 1 }],
            ["voices.removePart", { model: "zonos3-mini", part: "codes" }],
            ["voices.setService", { provider: "elevenlabs", on: true }],
            ["voices.copyToGpu", { id, name: "modal-alice", sendsTo: "modal.com" }],
            ["voices.allowSend", { subject: "voice", id, site: "modal.com", accountId: "acc_gpu" }],
            ["voices.playRented", { id, wake: true }],
        ];

        for (const [action, params] of personOnly) {
            const outcome = await run(true, action, params);
            expect([action, outcome.status, outcome.skipped[0]?.reason]).toEqual([
                action,
                "unreachable",
                "Only a person does this, in the Voices window or in a terminal of their own.",
            ]);
        }

        // The card of the settings spends and removes, so it is for a person too.
        for (const [action, params] of [
            ["gpu.setUp", { account: "work", monthLimitUsd: 30 }],
            ["gpu.setLimit", { usd: 100 }],
            ["gpu.remove", {}],
            ["gpu.stop", {}],
            ["gpu.setUpAgain", {}],
        ] satisfies [string, unknown][]) {
            const outcome = await run(true, action, params);
            expect([action, outcome.status, outcome.skipped[0]?.reason]).toEqual([
                action,
                "unreachable",
                "Only a person does this, in the settings window or in a terminal of their own.",
            ]);
        }

        expect((await run(true, "voices.useFor", { app: "claude", id })).status).toBe("ran");
        expect(await run(true, "voices.state", {})).toMatchObject({ status: "ran", value: { voices: [{ id }] } });
        expect((await voiceServices())[0]?.on).toBe(false);

        expect((await run(false, "voices.setService", { provider: "elevenlabs", on: true })).status).toBe("ran");
        expect((await voiceServices())[0]?.on).toBe(true);
    });
});

test("a recording whose last sample is cut in half is not read as finished sound", () => {
    expect(samplesOfWav(wavOfPcm16(Buffer.alloc(4), 16_000), 16_000)).toHaveLength(2);
    expect(samplesOfWav(wavOfPcm16(Buffer.alloc(3), 16_000), 16_000)).toBeNull();
});

describe("tools say with a learned voice", () => {
    test("a name that is typed finds its voice, and a saved system voice of that name stays", async () => {
        const { id } = await learnedHere("Zuzana");
        const typed = { voice: true, provider: false };
        const saved = { voice: false, provider: false };
        const own = { id, provider: "zonos3", voice: id, model: "zonos3-mini", account: null };

        expect(learnedFor({ voice: "zuzana", provider: "macos" }, typed)).toMatchObject(own);
        expect(learnedFor({ voice: id }, saved)).toMatchObject(own);
        expect(learnedFor({ voice: "Zuzana", provider: "macos" }, saved)).toBeNull();
        expect(learnedFor({ voice: "Zuzana", provider: "macos" }, { voice: true, provider: true })).toBeNull();
        expect(learnedFor({ voice: "Samantha" }, typed)).toBeNull();
        // Of two with one name the newer one speaks.
        await Bun.sleep(2);
        const newer = await learnedHere("Zuzana");
        expect(sayVoiceOf("Zuzana")?.id).toBe(newer.id);
    });

    test("a profile gets the voice, keeps its volume, and goes back to what it had", async () => {
        const manager = new SayConfigManager();
        await manager.patchApp("claude", { voice: "eve", provider: "xai", volume: 0.4, language: "en" });
        const [alice, bob] = [await learnedHere("Alice"), await learnedHere("Bob")];
        const now = async () => (await sayProfiles(manager)).find(({ app }) => app === "claude");

        await speakForSay({ app: "claude", id: alice.id, manager });
        await speakForSay({ app: "claude", id: bob.id, manager });
        expect(await now()).toEqual({ app: "claude", speaksWith: "Bob", voiceId: bob.id, asDefault: false });
        expect(await manager.getApp("claude")).toMatchObject({ provider: "zonos3", volume: 0.4, language: null });

        await speakForSay({ app: "claude", id: null, manager });
        expect(await now()).toEqual({ app: "claude", speaksWith: "eve, xAI", voiceId: null, asDefault: false });
        expect(await manager.getApp("claude")).toMatchObject({ voice: "eve", volume: 0.4, language: "en" });
    });

    test("a forgotten voice gives each profile back what it had, so no tool falls silent", async () => {
        const manager = new SayConfigManager();
        await manager.patchApp("claude", { voice: "eve", provider: "xai" });
        await manager.patchApp("codex", { volume: 0.2 });
        const { id } = await learnedHere();
        await speakForSay({ app: "claude", id, manager });
        await speakForSay({ app: "default", id, manager });
        const row = async (name: string) => (await sayProfiles(new SayConfigManager())).find(({ app }) => app === name);
        expect(await row("codex")).toEqual({ app: "codex", speaksWith: "Alice", voiceId: id, asDefault: true });

        await forgetAtDesk(id, () => fakeLearner().learner);
        expect([(await row("claude"))?.speaksWith, (await row("codex"))?.speaksWith]).toEqual([
            "eve, xAI",
            "the voice of macOS",
        ]);
        expect(await new SayConfigManager().getApp("codex")).toMatchObject({ volume: 0.2 });
    });

    test("the learned voice of the base profile speaks only where nobody named another speaker", async () => {
        const manager = new SayConfigManager();
        const { id } = await learnedHere();
        await manager.patchApp("default", { voice: "Samantha", provider: "macos" });
        await manager.patchApp("codex", { voice: "Daniel" });
        await manager.patchApp("grok", { provider: "xai" });
        await speakForSay({ app: "default", id, manager });
        await speakForSay({ app: "claude", id, manager });
        const who = async (app: string, typed = {}) => {
            const { profile, learned } = await saySpeaker({ app, typed, manager });
            return learned ? learned.name : [profile.voice, profile.provider];
        };

        expect(await who("unknown")).toBe("Alice");
        expect(await who("codex")).toEqual(["Daniel", "macos"]);
        expect(await who("grok")).toEqual(["Samantha", "xai"]);
        expect(await who("claude", { voice: "Daniel" })).toEqual(["Samantha", "macos"]);
        expect(await who("codex", { voice: "alice" })).toBe("Alice");
        expect(await who("claude", { provider: "xai" })).toEqual(["Samantha", "macos"]);
        expect(await who("claude", { provider: "zonos3" })).toBe("Alice");
        expect(await who("claude", { dropsVoice: true })).toEqual(["Samantha", "macos"]);
    });

    test("an account that does not hold the voice is refused, and never replaced by the one that does", async () => {
        const manager = new SayConfigManager();
        const { learner } = playedElevenLabs();
        saveVoice(
            {
                ...getLearnedVoice((await learnedHere("Bob")).id),
                id: "alice-held",
                name: "Alice",
                provider: learner.provider,
                held: { accountId: "acc_a", voiceId: "v_alice" },
            },
            []
        );
        await speakForSay({ app: "claude", id: "alice-held", manager });
        const account = (id: string) => ({ id, name: id, provider: "elevenlabs" as const });

        expect((await saySpeaker({ app: "claude", typed: { account: account("acc_a") }, manager })).learned?.name).toBe(
            "Alice"
        );
        for (const typed of [{ account: account("acc_b") }, { account: account("acc_b"), voice: "Alice" }]) {
            await expect(saySpeaker({ app: "claude", typed, manager })).rejects.toThrow(
                "acc_b does not hold the voice"
            );
        }
        // A voice of this Mac needs no account, so an account means a voice of its own with that name.
        expect((await saySpeaker({ typed: { account: account("acc_b"), voice: "Bob" }, manager })).learned).toBeNull();
    });

    test("a save keeps the account that was typed, also when a learned voice of another provider has that name", async () => {
        const manager = new SayConfigManager();
        saveVoice(
            {
                ...getLearnedVoice((await learnedHere("Bob")).id),
                id: "alice-held",
                name: "Alice",
                provider: "elevenlabs",
                held: { accountId: "acc_a", voiceId: "v_alice" },
            },
            []
        );
        const save = (account: { id: string; name: string; provider: "elevenlabs" | "xai" }) =>
            changeSayProfile({ app: "claude", patch: { voice: "Alice", account: account.name }, account, manager });

        await save({ id: "acc_x", name: "other", provider: "xai" });
        expect(await manager.getApp("claude")).toMatchObject({ voice: "Alice", account: "other", provider: null });
        expect((await saySpeaker({ app: "claude", manager })).learned).toBeNull();
        await expect(save({ id: "acc_b", name: "b", provider: "elevenlabs" })).rejects.toThrow(
            "does not hold the voice"
        );
        expect(await manager.getApp("claude")).toMatchObject({ account: "other" });
        await save({ id: "acc_a", name: "a", provider: "elevenlabs" });
        expect(await manager.getApp("claude")).toMatchObject({ provider: "elevenlabs", account: "acc_a" });

        // Its own account again changes nothing. Another one means somebody else.
        const only = (id: string) =>
            changeSayProfile({
                app: "claude",
                patch: { account: id },
                account: { id, name: id, provider: "elevenlabs" },
                manager,
            });
        await only("acc_a");
        expect((await saySpeaker({ app: "claude", manager })).learned?.name).toBe("Alice");
        await only("acc_b");
        expect((await saySpeaker({ app: "claude", manager })).learned).toBeNull();
    });

    test("a voice whose profiles cannot go back stays, and they still speak with it", async () => {
        const manager = new SayConfigManager();
        await manager.patchApp("claude", { voice: "eve", provider: "xai" });
        await manager.patchApp("codex", { voice: "Daniel", provider: "macos" });
        const { id } = await learnedHere();
        await speakForSay({ app: "claude", id, manager });
        await speakForSay({ app: "codex", id, manager });
        const patch = manager.patchApp.bind(manager);
        let writes = 0;
        const disk = spyOn(manager, "patchApp").mockImplementation(async (...change) => {
            if (++writes === 2) {
                throw new Error("the disk is full");
            }

            return patch(...change);
        });

        await expect(endVoice({ id, learner: fakeLearner().learner, manager })).rejects.toThrow("the disk is full");
        disk.mockRestore();
        expect(listLearnedVoices().map((voice) => voice.id)).toEqual([id]);
        expect((await sayProfiles(manager)).filter(({ voiceId }) => voiceId === id).map(({ app }) => app)).toEqual([
            "claude",
            "codex",
        ]);

        await endVoice({ id, learner: fakeLearner().learner, manager });
        expect(await manager.getApp("claude")).toMatchObject({ voice: "eve", provider: "xai" });
        expect(await manager.getApp("codex")).toMatchObject({ voice: "Daniel", provider: "macos" });
    });

    test("a saved name brings its provider along, and another voice takes the learned one away whole", async () => {
        const manager = new SayConfigManager();
        await manager.patchApp("default", { provider: "macos" });
        await manager.patchApp("claude", { voice: "eve", provider: "xai", volume: 0.4 });
        const { id } = await learnedHere();
        const claude = async () => (await sayProfiles(manager)).find(({ app }) => app === "claude")?.speaksWith;

        await changeSayProfile({ app: "claude", patch: { voice: "Alice", volume: 0.3 }, manager });
        expect(await manager.getApp("claude")).toMatchObject({ voice: id, provider: "zonos3", volume: 0.3 });
        await changeSayProfile({ app: "claude", patch: { rate: 1.2 }, manager });
        await changeSayProfile({ app: "claude", patch: { provider: "zonos3" }, manager });
        expect(await claude()).toBe("Alice");
        await changeSayProfile({ app: "claude", patch: { voice: "ara" }, manager });
        expect(await claude()).toBe("ara, xAI");
        await changeSayProfile({ app: "claude", patch: { voice: "Alice" }, manager });
        await changeSayProfile({ app: "claude", patch: {}, unset: ["voice"], manager });
        expect(await manager.getApp("claude")).toMatchObject({ voice: null, provider: "xai", volume: 0.3 });
    });

    test("a change of a profile is one write, so a disk that is full saves all of it or nothing", async () => {
        const manager = new SayConfigManager();
        await manager.patchApp("claude", { voice: "eve", provider: "xai", volume: 0.4, rate: 1.2 });
        await learnedHere();
        const saves = spyOn(manager, "save");
        const change = async (patch: Parameters<typeof changeSayProfile>[0]["patch"], unset?: "rate"[]) => {
            saves.mockClear();
            await changeSayProfile({ app: "claude", patch, unset, manager });
            expect(saves).toHaveBeenCalledTimes(1);
            return manager.getApp("claude");
        };

        expect(await change({ volume: 0.5 }, ["rate"])).toMatchObject({ voice: "eve", volume: 0.5, rate: null });
        expect(await change({ voice: "Alice", rate: 1.1, volume: 0.6 })).toMatchObject({
            provider: "zonos3",
            rate: 1.1,
        });
        // Fields that were not typed come as undefined, and the voice from before the learned one is back.
        expect(await change({ voice: undefined, provider: "macos", volume: 0.7 }, ["rate"])).toMatchObject({
            voice: "eve",
            provider: "macos",
            volume: 0.7,
            rate: null,
        });
        saves.mockRestore();
    });

    test("a forgotten voice leaves a system voice of its name alone, and stays when a profile could not go back", async () => {
        const manager = new SayConfigManager();
        await manager.patchApp("default", { provider: "macos" });
        await manager.patchApp("work", { voice: "Zuzana" });
        const first = await learnedHere("Zuzana");
        await forgetAtDesk(first.id, () => fakeLearner().learner);
        expect(await new SayConfigManager().getApp("work")).toMatchObject({ voice: "Zuzana" });

        const { id } = await learnedHere();
        await speakForSay({ app: "claude", id, manager: new SayConfigManager() });
        writeFileSync(voiceSettingsPath(), "{");
        await expect(forgetAtDesk(id, () => fakeLearner().learner)).rejects.toThrow();
        expect(listLearnedVoices().map((voice) => voice.id)).toEqual([id]);
    });

    test("a profile whose voice was taken away by hand says so", async () => {
        const manager = new SayConfigManager();
        const { id } = await learnedHere();
        await speakForSay({ app: "claude", id, manager });
        rmSync(voiceDir(id), { recursive: true });
        const profile = (await sayProfiles(manager)).find(({ app }) => app === "claude");
        expect([profile?.speaksWith, profile?.voiceId]).toEqual(["a voice that is not on this Mac any more", null]);
    });
});
