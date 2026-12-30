import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listLearnedVoices } from "@genesiscz/utils/ai/voices/store";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { learnInTerminal } from "../../commands/studio-voice";
import { clipsDir } from "../paths";
import { JobStore } from "../service/job-store";
import { JobQueue } from "../service/jobs";
import type { Job } from "../service/protocol";
import { studioHandlers } from "../service/studio-handlers";
import { quietMac } from "../service/test-service";
import { needsOf } from "./needs";
import { learnedVoiceProblem, mayLearn, ownVoiceState, voiceLabel, withoutRecording } from "./own-voice";
import { madeByAiOf } from "./post-rules";
import { setScript } from "./script";
import { newVideo, readVideo } from "./store";
import { fakeDoor, sentence, speechFile } from "./test-video";
import { fakeLearner } from "./test-voice";
import { studioVoices } from "./voices";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";
let recording = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-own-voice-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    recording = speechFile(join(folder, "alice-says-it.wav"), 12);
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const flags = { name: "Alice", language: "cs", way: "fingerprint" };
const person = { kind: "person", name: null, session: null } as const;

describe("a voice of his own at the terminal", () => {
    test("the question names whose voice it is and the bytes, and a no loads nothing", async () => {
        const { learner, state } = fakeLearner();
        const asked: string[] = [];
        const ask = async (question: string) => {
            asked.push(question);
            return false;
        };

        expect(await learnInTerminal({ recording, flags, ask, agent: null, learner, say: () => {} })).toBeNull();
        await learnInTerminal({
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

        await expect(
            learnInTerminal({ recording, flags, ask, agent: "claude-code", learner, say: () => {} })
        ).rejects.toThrow("Only a person");
        expect([asked, state.loads.length, listLearnedVoices().length]).toEqual([0, 0, 0]);

        const voice = await learnInTerminal({ recording, flags, ask, agent: null, learner, say: () => {} });
        expect(voice).toMatchObject({ name: "Alice", way: "fingerprint", consent: { kind: "own-voice" } });
        expect(state.loads).toEqual(["fingerprint"]);
        expect(listLearnedVoices().map(({ name }) => name)).toEqual(["Alice"]);
    });

    test("no error keeps the path or the name of the recording", async () => {
        const { learner, state } = fakeLearner();
        // A driver may name the file that the person gave, and not only the link that it was handed.
        state.fail = `The encoder stopped at ${recording} and`;
        const failed = await learnInTerminal({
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
        const free = await ownVoiceState(learner);
        expect(free.ways.map(({ id, missing }) => [id, missing?.size])).toEqual([
            ["fingerprint", "42.9 MB"],
            ["codes", "5.2 GB"],
        ]);
        expect([free.ready, free.why]).toEqual([true, null]);

        state.blocked = true;
        const blocked = await ownVoiceState(learner);
        expect([blocked.ready, blocked.why]).toEqual([
            false,
            "The program that learns a voice is not on this Mac yet.",
        ]);
        await expect(mayLearn({ recording, way: "fingerprint", loadsBytes: 1e12, learner })).rejects.toThrow(
            "not on this Mac yet"
        );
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
        const voice = await learnInTerminal({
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
        const needs = needsOf({ video: readVideo(videoId), door, until: "voice", mayPay: () => true });
        expect(needs.map(({ state, why, waitsForModel }) => [state, why, waitsForModel])).toEqual([
            ["asks", 'The voice "alice" is not on this Mac. Choose another voice.', true],
            ["asks", 'The voice "alice" is not on this Mac. Choose another voice.', true],
        ]);
        expect(madeByAiOf(readVideo(videoId)).reason).toBe("a generated voice (alice)");
    });
});

describe("learning a voice as a job of the service", () => {
    function service() {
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
            learner: () => learner,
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

    test("a stop in the middle makes no voice", async () => {
        const { queue, state, learn } = service();
        let began = false;
        state.gate = (signal) =>
            new Promise((_, reject) => {
                began = true;
                signal?.addEventListener("abort", () => reject(signal.reason));
            });
        queue.open();
        const { jobId } = await learn();
        await until("it begins", () => began);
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
