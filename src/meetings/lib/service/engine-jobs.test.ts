import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEETINGS_REGISTRARS } from "@app/meetings/registrars";
import { SerialLane } from "@genesiscz/utils/async";
import { ui } from "@genesiscz/utils/cli/ui";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { MeetingsConfigStore, meetingsConfigSchema } from "@genesiscz/utils/meetings/config";
import { MeetingStore, meetingItemSchema } from "@genesiscz/utils/meetings/record";
import {
    correctVoiceSample,
    insertVoiceSample,
    type SampleId,
    sourceForVoicePrint,
} from "@genesiscz/utils/meetings/voice-library";
import { Command } from "commander";
import { z } from "zod";
import { ANSWER_LOG_FILE, appendAnswerEvent } from "../answer-log";
import type { DecisionAction } from "../decision-actions";
import { DecisionJournal } from "../decision-journal";
import { KeptDetections, NOT_HEARD } from "../engine/diarization/KeptDetections";
import { notCompared } from "../engine/input/RecordingInputs";
import { wholeVoiceTeachers } from "../engine/learning/guess-sources";
import { MODE_DEFAULTS } from "../engine/modes/resolve";
import { type ExecuteGuess, executeGuess } from "../engine-jobs/execute";
import { gateCommands, JobRunningError, withJob, withoutEngineJob } from "../engine-jobs/gate";
import { gatedPaths, JOB_GATES } from "../engine-jobs/gate-table";
import {
    type GuessEvent,
    heldNote,
    missingNotes,
    notKeptNote,
    runGuess,
    unheardNotes,
    voiceNote,
} from "../engine-jobs/guess";
import { ENGINE_STEPS, type EngineJob, type EngineJobTrigger, jobLine } from "../engine-jobs/job";
import {
    type EngineJobFacts,
    engineJobFacts,
    OTHER_SOURCE_WITHIN_MS,
    TRANSCRIPT_WITHIN_MS,
    type TranscriptState,
} from "../engine-jobs/readiness";
import {
    endAnswerWait,
    QUIET_AFTER_ANSWER_MS,
    requestAfterProject,
    requestAfterRecording,
    saysWhoSpeaks,
} from "../engine-jobs/request";
import { engineSettings, parseEngineSettingKey, resolveEngineRun, setEngineSetting } from "../engine-jobs/setting";
import { CUT_OFF_ONCE_TEXT, CUT_OFF_TEXT, EngineJobStore } from "../engine-jobs/store";
import { type ChangedVoice, planVoiceRound, reasonText } from "../engine-jobs/voice-plan";
import { changedAfter, noteVoiceChange, QUIET_ROUND_MS, type UsableRow, VoiceRounds } from "../engine-jobs/voice-round";
import { createEngineWaker } from "../engine-jobs/wake";
import { setMeetingFields } from "../meeting-fields";
import { ownRecordingSource } from "../own-recording/source";
import { appendAudioRow } from "../sound";
import { StaleSuggestionError } from "../suggest";
import type { RunSuggestOptions, runSuggest } from "../suggest-run";
import { InProcessMeetingsClient } from "./client";
import { HOLD_WAITING_MS, MeetingEngineJobs, type MeetingEngineJobsOptions } from "./engine-jobs";

const START = Date.parse("2026-03-02T10:00:00Z");
const COUNTED = { guesses: 3, questions: 1, mode: "automatic", words: "model", notes: [] };
const RESULT = { ...COUNTED, calls: ["call-1"] };

let previousHome: string;
beforeEach(() => {
    previousHome = env.tools.getHome();
    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "engine-jobs-")));
});
afterEach(() => env.testing.set("GENESIS_TOOLS_HOME", previousHome));

/** A queue with a clock, readings and a run the test holds in its hand. */
async function rig(options: Partial<MeetingEngineJobsOptions> = {}) {
    let now = START;
    const clock = () => new Date(now);
    const store = new MeetingStore();
    const create = (title: string, project?: string) =>
        store.create(
            { title, start: "2026-03-02T09:00:00Z", createdBy: "new", ...(project ? { project } : {}) },
            { command: "new", change: "fixture" }
        );
    const is = {
        recording: false,
        battery: false,
        transcript: "ended" as TranscriptState,
        /** The meeting whose transcript never comes. */
        silent: undefined as string | undefined,
        unlinked: false,
    };
    const facts: EngineJobFacts = {
        recording: async () => is.recording,
        onBattery: async () => is.battery,
        transcript: async ({ id }) => (id === is.silent ? "none" : is.transcript),
        unlinkedMeeting: async () => is.unlinked,
    };
    const runs: Array<{
        meeting: string;
        trigger: EngineJobTrigger;
        finish: () => void;
        fail: (text: string) => void;
        stopped: boolean;
    }> = [];
    const execute: ExecuteGuess = ({ meeting, trigger, signal, tell }) => {
        const { promise, resolve, reject } = Promise.withResolvers<typeof RESULT>();
        const run = {
            meeting,
            trigger,
            finish: () => resolve(RESULT),
            fail: (text: string) => reject(new Error(text)),
            stopped: false,
        };
        signal.addEventListener("abort", () => {
            run.stopped = true;
            reject(signal.reason);
        });
        runs.push(run);
        tell({ kind: "step", step: "sound" });
        return promise;
    };
    const config = { current: meetingsConfigSchema.parse({}) };
    const jobs = options.jobs ?? new EngineJobStore({ now: clock });
    const told: EngineJob[] = [];
    const engine = new MeetingEngineJobs({
        jobs,
        store,
        config: async () => config.current,
        facts,
        lane: new SerialLane(),
        notify: (job) => told.push(job),
        execute,
        now: clock,
        watch: false,
        ...options,
    });
    /** Waits until `runs` holds that many, by the promise turns the runner takes. */
    const running = async (count: number) => {
        const deadline = Date.now() + 5_000;

        while (runs.length < count) {
            if (Date.now() > deadline) {
                throw new Error(`only ${runs.length} runs started`);
            }

            await Bun.sleep(1);
        }
    };
    return {
        store,
        create,
        is,
        facts,
        clock,
        jobs,
        engine,
        runs,
        running,
        told,
        config,
        pass: (ms: number) => (now += ms),
    };
}

const texts = (jobs: EngineJobStore, id: string) => jobs.log(id).map((line) => line.text);

describe("the setting", () => {
    const config = (global: object, project?: object) =>
        meetingsConfigSchema.parse({ global: { engine: global }, projects: { work: { engine: project } } });

    test("a project wins over the global value, which wins over the default, each key by itself", () => {
        expect(resolveEngineRun({ record: {}, config: config({}) })).toEqual({
            afterRecording: { value: "guess", from: "default" },
            afterAnswers: { value: "guess", from: "default" },
            otherMeetings: { value: "guess", from: "default" },
            onBattery: { value: "wait", from: "default" },
            afterFinish: { value: "off", from: "default" },
        });
        expect(
            resolveEngineRun({
                record: { project: "work" },
                config: config(
                    { afterRecording: "guess", afterAnswers: "guess", onBattery: "run", afterFinish: "off" },
                    { afterRecording: "off", afterAnswers: "off", otherMeetings: "off", afterFinish: "summary" }
                ),
            })
        ).toEqual({
            afterRecording: { value: "off", from: "project" },
            afterAnswers: { value: "off", from: "project" },
            otherMeetings: { value: "off", from: "project" },
            onBattery: { value: "run", from: "global" },
            afterFinish: { value: "summary", from: "project" },
        });
    });

    test("a config from before the key reads without one", () => {
        const config = meetingsConfigSchema.parse({ projects: { work: {} } });
        expect(config.global.engine).toEqual({});
        // A key that appears by itself is another config for each finished review, and starts it again.
        expect("words" in config.sources.recorder).toBe(false);
    });

    test("a value a newer version saved runs as the careful choice and is named", () => {
        expect(
            resolveEngineRun({
                record: {},
                config: config({
                    afterRecording: "finish",
                    afterAnswers: "hear",
                    otherMeetings: "ask",
                    onBattery: "half",
                    afterFinish: "translate",
                }),
            })
        ).toEqual({
            afterRecording: { value: "off", from: "global", unknown: "finish" },
            afterAnswers: { value: "off", from: "global", unknown: "hear" },
            otherMeetings: { value: "off", from: "global", unknown: "ask" },
            onBattery: { value: "wait", from: "global", unknown: "half" },
            afterFinish: { value: "off", from: "global", unknown: "translate" },
        });
    });

    test("a door saves a value per level, clears it again, and shows words, origin and choices", async () => {
        const store = new MeetingsConfigStore();
        await store.update((raw) => {
            raw.projects = { "work.v2": {} };
        });
        await setEngineSetting({ config: store, key: "engine.afterRecording", value: "off", project: "work.v2" });
        const saved = await engineSettings({ config: store, record: { project: "work.v2" } });
        expect(saved).toMatchObject({
            project: "work.v2",
            settings: [
                {
                    key: "engine.afterRecording",
                    value: "off",
                    from: "project",
                    saved: { project: "off" },
                    fallback: "guess",
                },
                { key: "sources.recorder.words.afterRecording", value: "when-missing", from: "default", saved: {} },
                { key: "engine.afterAnswers", value: "guess", from: "default", saved: {} },
                { key: "engine.otherMeetings", value: "guess", from: "default", saved: {} },
                { key: "engine.onBattery", value: "wait", from: "default", saved: {} },
                { key: "engine.afterFinish", value: "off", from: "default", saved: {}, fallback: "off" },
                { key: "meetings.voices.witnesses", value: "teach", from: "default", saved: {}, fallback: "teach" },
                { key: "meetings.voices.unknown", value: "once", from: "default", saved: {}, fallback: "once" },
            ],
        });
        expect(saved.settings.map((row) => row.choices?.map((choice) => choice.id))).toEqual([
            ["guess", "off"],
            ["when-missing", "off"],
            ["guess", "off"],
            ["guess", "off"],
            ["wait", "run"],
            ["off", "summary"],
            ["teach", "name", "off"],
            ["once", "each"],
        ]);
        expect((await engineSettings({ config: store })).settings[0]).toMatchObject({
            value: "guess",
            from: "default",
        });
        const cleared = await setEngineSetting({
            config: store,
            key: "engine.afterRecording",
            clear: true,
            project: "work.v2",
        });
        expect(cleared.settings[0]).toMatchObject({ value: "guess", from: "default", saved: {} });
    });

    test("a wrong key, value or project is refused and saves nothing", async () => {
        const store = new MeetingsConfigStore();
        const key = parseEngineSettingKey("onBattery");
        expect(key).toBe("engine.onBattery");
        expect(() => parseEngineSettingKey("battery")).toThrow(
            "engine.afterRecording, sources.recorder.words.afterRecording, engine.afterAnswers, engine.otherMeetings, engine.onBattery, engine.afterFinish, meetings.voices.witnesses, meetings.voices.unknown"
        );
        await expect(setEngineSetting({ config: store, key, value: "never" })).rejects.toThrow(
            "The values: wait, run."
        );
        await expect(setEngineSetting({ config: store, key })).rejects.toThrow("Give a value (wait, run)");
        await expect(setEngineSetting({ config: store, key, value: "run", clear: true })).rejects.toThrow(
            "one of the two"
        );
        await expect(setEngineSetting({ config: store, key, value: "run", project: "nope" })).rejects.toThrow(
            "No project nope"
        );
        await expect(engineSettings({ config: store, record: {}, project: "work" })).rejects.toThrow("not both");
        expect((await engineSettings({ config: store })).settings[4]).toMatchObject({ value: "wait", from: "default" });
    });

    test("what the facts of a meeting may do is one value for every meeting, and the engine reads the saved one", async () => {
        const store = new MeetingsConfigStore();
        await store.update((raw) => {
            raw.projects = { orchard: {} };
        });
        const key = parseEngineSettingKey("witnesses");
        const teachers = async () => wholeVoiceTeachers(await store.read(), "orchard").facts;
        expect(await teachers()).toBe(true);
        const saved = await setEngineSetting({ config: store, key, value: "name" });
        const rowOf = ({ settings }: typeof saved) => settings.find((row) => row.key === key);
        expect(rowOf(saved)).toMatchObject({ value: "name", from: "global", saved: { global: "name" } });
        expect(await teachers()).toBe(false);
        await expect(setEngineSetting({ config: store, key, value: "off", project: "orchard" })).rejects.toThrow(
            "one value for every meeting"
        );
        const cleared = await setEngineSetting({ config: store, key, clear: true });
        expect(rowOf(cleared)).toMatchObject({ value: "teach", from: "default", saved: {} });
    });

    test("the words of our own recording are one value for every meeting, saved and cleared at the same door", async () => {
        const store = new MeetingsConfigStore();
        await store.update((raw) => {
            raw.projects = { orchard: {} };
        });
        const key = parseEngineSettingKey("ownWords");
        const rowOf = (report: Awaited<ReturnType<typeof engineSettings>>) =>
            report.settings.find((row) => row.key === "sources.recorder.words.afterRecording");

        expect(rowOf(await engineSettings({ config: store }))).toMatchObject({
            value: "when-missing",
            from: "default",
        });
        expect(rowOf(await setEngineSetting({ config: store, key, value: "off" }))).toMatchObject({
            value: "off",
            from: "global",
            saved: { global: "off" },
            fallback: "when-missing",
        });
        expect((await store.read()).sources.recorder.words?.afterRecording).toBe("off");
        // A meeting shows what runs for it; a project's page offers only what a project can save.
        expect(rowOf(await engineSettings({ config: store, record: { project: "orchard" } }))?.value).toBe("off");
        expect(rowOf(await engineSettings({ config: store, project: "orchard" }))).toBeUndefined();
        await expect(setEngineSetting({ config: store, key, value: "off", project: "orchard" })).rejects.toThrow(
            "one value for every meeting"
        );
        expect(rowOf(await setEngineSetting({ config: store, key, clear: true }))?.from).toBe("default");
    });
});

describe("the open-window mark of a service with a directory of its own", () => {
    test("a job hands the directory to its run", async () => {
        const told: Array<string | undefined> = [];
        const { create, jobs, engine } = await rig({
            serviceDir: "/tmp/own-service",
            execute: async ({ serviceDir }) => {
                told.push(serviceDir);
                return RESULT;
            },
        });
        const { id: meeting } = await create("Planning");
        await jobs.request({ meeting, trigger: "recording-end" });

        await engine.wake();
        await engine.settled();

        expect(told).toEqual(["/tmp/own-service"]);
    });

    test("the run's own process gets the directory as an argument", async () => {
        const spawned: string[][] = [];
        const spawn = spyOn(Bun, "spawn").mockImplementation((...args: unknown[]) => {
            spawned.push(Array.isArray(args[0]) ? args[0].map(String) : []);
            throw new Error("not started in a test");
        });

        try {
            await expect(
                executeGuess({
                    meeting: "m1",
                    trigger: "recording-end",
                    serviceDir: "/tmp/own-service",
                    signal: new AbortController().signal,
                    tell: () => {},
                })
            ).rejects.toThrow("not started");
        } finally {
            spawn.mockRestore();
        }

        expect(spawned[0]?.slice(2)).toEqual(["m1", "recording-end", "/tmp/own-service"]);
    });
});

describe("what a job waits for", () => {
    test("a recording, then the battery, then the transcript, each with its reason in words", async () => {
        const { create, is, jobs, engine, runs, running, told } = await rig();
        const { id: meeting } = await create("Planning");
        Object.assign(is, { recording: true, battery: true, transcript: "none" });
        const { job } = await jobs.request({ meeting, trigger: "recording-end" });

        await engine.wake();
        expect(jobs.read(job.id)).toMatchObject({
            state: "waiting",
            waitsFor: { code: "recording", text: "It waits until the running recording ends." },
        });
        is.recording = false;
        await engine.wake();
        expect(jobs.read(job.id)?.waitsFor).toEqual({ code: "battery", text: "It waits until the Mac is on power." });
        is.battery = false;
        await engine.wake();
        await engine.wake();
        expect(jobs.read(job.id)?.waitsFor?.text).toBe("It waits for the transcript of the meeting.");
        expect(runs).toHaveLength(0);

        is.transcript = "ended";
        await engine.wake();
        await running(1);
        runs[0]!.finish();
        await engine.settled();
        expect(jobs.read(job.id)).toMatchObject({
            state: "done",
            result: COUNTED,
            calls: ["call-1"],
            progress: { done: 5, total: 5, step: "Finished" },
        });
        expect(jobs.read(job.id)?.waitsFor).toBeUndefined();
        expect(texts(jobs, job.id)).toEqual([
            "Asked for by the end of the recording.",
            "It waits until the running recording ends.",
            "It waits until the Mac is on power.",
            "It waits for the transcript of the meeting.",
            "The engine starts.",
            `Step 2 of 5: ${ENGINE_STEPS.sound}.`,
            "Done. New guesses: 3. New questions: 1. Mode: automatic.",
        ]);
        expect(told.map((each) => each.state)).toEqual(["waiting", "waiting", "waiting", "running", "running", "done"]);
    });

    test("onBattery: run does not wait, and a person's own start never waits for power", async () => {
        const { create, is, jobs, engine, runs, running, config } = await rig();
        is.battery = true;
        const first = await create("First");
        const second = await create("Second");
        await jobs.request({ meeting: first.id, trigger: "person" });
        await engine.wake();
        await running(1);
        runs[0]!.finish();
        await engine.settled();
        config.current = meetingsConfigSchema.parse({ global: { engine: { onBattery: "run" } } });
        await jobs.request({ meeting: second.id, trigger: "recording-end" });
        await engine.wake();
        await running(2);
        runs[1]!.finish();
        await engine.settled();
        expect(jobs.list().map((job) => job.state)).toEqual(["done", "done"]);
    });

    test("a transcript with lines and no end is taken after ten minutes; none at all ends the job after 48 hours", async () => {
        const { create, is, jobs, engine, runs, running, pass } = await rig();
        const grows = await create("Grows");
        is.transcript = "growing";
        await jobs.request({ meeting: grows.id, trigger: "recording-end" });
        await engine.wake();
        expect(jobs.activeFor(grows.id)?.waitsFor?.code).toBe("transcript");
        pass(10 * 60_000);
        await engine.wake();
        await running(1);
        runs[0]!.finish();
        await engine.settled();

        const never = await create("Never");
        is.transcript = "none";
        const { job } = await jobs.request({ meeting: never.id, trigger: "recording-end" });
        pass(TRANSCRIPT_WITHIN_MS);
        await engine.wake();
        expect(jobs.read(job.id)).toMatchObject({ state: "cancelled", error: expect.stringContaining("48 hours") });
    });

    test("a run by itself waits for the final lines of a draft; a run somebody asked for takes the draft", async () => {
        const { create, is, jobs, engine, runs, running, pass } = await rig();
        const itself = await create("By itself");
        is.transcript = "draft";
        await jobs.request({ meeting: itself.id, trigger: "recording-end" });
        pass(60 * 60_000);
        await engine.wake();
        expect(jobs.activeFor(itself.id)?.waitsFor?.code).toBe("transcript");
        is.transcript = "ended";
        await engine.wake();
        await running(1);
        runs[0]!.finish();
        await engine.settled();

        const asked = await create("Asked");
        is.transcript = "draft";
        await jobs.request({ meeting: asked.id, trigger: "person" });
        pass(10 * 60_000);
        await engine.wake();
        await running(2);
        runs[1]!.finish();
        await engine.settled();

        // A source that never finishes its text does not hold the run for ever.
        const never = await create("Never final");
        await jobs.request({ meeting: never.id, trigger: "recording-end" });
        pass(TRANSCRIPT_WITHIN_MS);
        await engine.wake();
        await running(3);
        runs[2]!.finish();
        await engine.settled();
        expect(jobs.list().map((job) => job.state)).toEqual(["done", "done", "done"]);
    });

    describe("a recording that no source wrote down", () => {
        const recorded = async (options: Partial<MeetingEngineJobsOptions> = {}) => {
            const all = await rig(options);
            all.is.transcript = "none";
            const { id } = await all.create("Planning");
            mkdirSync(all.store.folder(id), { recursive: true });
            appendAudioRow(all.store.folder(id), {
                file: "audio/mic.m4a",
                source: "mic",
                at: "2026-03-02T09:00:00Z",
                durationMs: 60_000,
                mutedSpans: [],
            });
            return { ...all, id };
        };

        test("waits half an hour for another source, and longer while one has a meeting of that time", async () => {
            const { id, is, jobs, engine, runs, running, pass } = await recorded();
            const { job } = await jobs.request({ meeting: id, trigger: "recording-end" });
            const waits = { state: "waiting", waitsFor: { code: "transcript" } };
            await engine.wake();
            expect(jobs.read(job.id)).toMatchObject(waits);
            is.unlinked = true;
            pass(OTHER_SOURCE_WITHIN_MS);
            await engine.wake();
            expect(jobs.read(job.id)).toMatchObject(waits);
            expect(engine.busy).toBe(false);
            is.unlinked = false;
            await engine.wake();
            await running(1);
            runs[0]!.finish();
            await engine.settled();
            expect(jobs.read(job.id)?.state).toBe("done");
        });

        test("a source's meeting of the same time counts until some record has it", async () => {
            const { store, create, id } = await recorded();
            await store.update(id, { command: "test", change: "end" }, (record) => {
                record.end = "2026-03-02T09:30:00Z";
            });
            const facts = (start: string, end?: string) =>
                engineJobFacts({
                    store,
                    config: async () => meetingsConfigSchema.parse({}),
                    sources: async () => ({
                        ...ownRecordingSource(store),
                        meetingsBetween: async () => [
                            {
                                sourceMeetingId: "abc",
                                title: "Call",
                                start,
                                ...(end ? { end } : {}),
                                hasTranscript: true,
                            },
                        ],
                    }),
                }).unlinkedMeeting(store.read(id)!);
            expect(await facts("2026-03-02T08:50:00Z", "2026-03-02T09:20:00Z")).toBe(true);
            expect(await facts("2026-03-02T09:10:00Z")).toBe(true);
            expect(await facts("2026-03-02T08:00:00Z", "2026-03-02T08:55:00Z")).toBe(false);
            expect(await facts("2026-03-02T08:00:00Z")).toBe(false);

            const other = await create("Other");
            await store.update(other.id, { command: "test", change: "link" }, (record) => {
                record.sources = { wisprflow: { meetingId: "abc" } };
            });
            expect(await facts("2026-03-02T08:50:00Z", "2026-03-02T09:20:00Z")).toBe(false);
        });

        test("a setting that was turned off while the recording was written down stops the guesses", async () => {
            const { id, store } = await recorded();
            let suggested = 0;
            const result = await runGuess({
                store,
                meeting: id,
                signal: new AbortController().signal,
                tell: () => {},
                own: async () => {
                    await new MeetingsConfigStore().update((raw) => {
                        raw.global = { engine: { afterRecording: "off" } };
                    });
                    return { lines: true, notes: [] };
                },
                suggest: async () => {
                    suggested++;
                    throw new Error("no run may start");
                },
            });
            expect(result).toMatchObject({ guesses: 0, questions: 0 });
            expect(suggested).toBe(0);
        });

        test("a person's start does not wait for another source", async () => {
            const { id, jobs, engine, runs, running } = await recorded();
            await jobs.request({ meeting: id, trigger: "person" });
            await engine.wake();
            await running(1);
            runs[0]!.finish();
            await engine.settled();
        });

        test("off waits for a transcript as before, and guesses that are off do not stop the words", async () => {
            const { id, jobs, engine, runs, running, pass, config } = await recorded();
            const off = { sources: { recorder: { words: { afterRecording: "off" } } } };
            config.current = meetingsConfigSchema.parse(off);
            const { job } = await jobs.request({ meeting: id, trigger: "recording-end" });
            pass(OTHER_SOURCE_WITHIN_MS);
            await engine.wake();
            expect(jobs.read(job.id)).toMatchObject({ state: "waiting", waitsFor: { code: "transcript" } });

            config.current = meetingsConfigSchema.parse({ global: { engine: { afterRecording: "off" } } });
            await engine.wake();
            await running(1);
            runs[0]!.finish();
            await engine.settled();
        });

        test("the run makes the words first, says so, and ends there when the guesses are off", async () => {
            const { id, store } = await recorded();
            await new MeetingsConfigStore().update((raw) => {
                raw.global = { engine: { afterRecording: "off" } };
            });
            const told: GuessEvent[] = [];
            const suggest = mock(async () => {
                throw new Error("no guesses were asked for");
            });
            const result = await runGuess({
                store,
                meeting: id,
                trigger: "recording-end",
                signal: new AbortController().signal,
                tell: (event) => told.push(event),
                suggest,
                own: async ({ onProgress }) => {
                    onProgress(30, 60);
                    return { lines: true, notes: ["The lines come from our own recording."] };
                },
            });
            expect(result).toMatchObject({ guesses: 0, notes: ["The lines come from our own recording."] });
            expect(told).toEqual([
                { kind: "words", done: 30, total: 60 },
                { kind: "note", text: "The lines come from our own recording." },
            ]);
            expect(suggest).not.toHaveBeenCalled();
        });
    });

    test("turning the setting off, or deleting the meeting, ends a waiting job", async () => {
        const { create, is, jobs, engine, config } = await rig();
        const { id: meeting } = await create("Planning");
        is.recording = true;
        const automatic = await jobs.request({ meeting, trigger: "recording-end" });
        const gone = await jobs.request({ meeting: "2026-03-02-gone", trigger: "person" });
        config.current = meetingsConfigSchema.parse({ global: { engine: { afterRecording: "off" } } });
        await engine.wake();
        expect(jobs.read(automatic.job.id)?.state).toBe("cancelled");
        expect(jobs.read(gone.job.id)).toMatchObject({ state: "cancelled", error: "The meeting no longer exists." });
    });

    test("a waiting job holds the service for its first half hour only", async () => {
        const { create, is, jobs, engine, pass } = await rig();
        is.transcript = "none";
        await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        await engine.wake();
        expect([engine.holds, engine.busy]).toEqual([true, false]);
        pass(HOLD_WAITING_MS);
        expect(engine.holds).toBe(false);
    });
});

describe("the queue", () => {
    test("one job runs at a time, oldest first, and the next one says it waits", async () => {
        const { create, jobs, engine, runs, running, pass } = await rig();
        const first = await jobs.request({ meeting: (await create("First")).id, trigger: "recording-end" });
        pass(1000);
        const second = await jobs.request({ meeting: (await create("Second")).id, trigger: "recording-end" });
        await engine.wake();
        await running(1);
        expect(jobs.read(second.job.id)).toMatchObject({ state: "queued", waitsFor: { code: "other-job" } });
        runs[0]!.finish();
        await running(2);
        expect(jobs.read(first.job.id)?.state).toBe("done");
        expect(runs[1]!.meeting).toBe(second.job.meeting);
        runs[1]!.finish();
        await engine.settled();
        expect(jobs.read(second.job.id)?.state).toBe("done");
    });

    test("meetings started for later run only on power, after every other job, and a new request takes one out", async () => {
        const { create, is, jobs, engine, runs, running, pass } = await rig();
        is.battery = true;
        const start = async (title: string, onPower: boolean) => {
            pass(1000);
            return (await jobs.request({ meeting: (await create(title)).id, trigger: "person", onPower })).job;
        };
        const first = await start("First", true);
        const second = await start("Second", true);
        const third = await start("Third", true);
        await engine.wake();
        const waitsFor = (id: string) => jobs.read(id)?.waitsFor?.code;
        expect([first, second, third].map(({ id }) => waitsFor(id))).toEqual(["battery", "other-job", "other-job"]);
        expect(runs).toHaveLength(0);
        // Somebody waits for these two now, so neither needs power.
        const now = await start("Now", false);
        await jobs.request({ meeting: third.meeting, trigger: "person" });
        await engine.wake();
        await running(1);
        expect(runs[0]!.meeting).toBe(third.meeting);
        runs[0]!.finish();
        await running(2);
        expect(runs[1]!.meeting).toBe(now.meeting);
        is.battery = false;
        runs[1]!.finish();
        await running(3);
        expect(runs[2]!.meeting).toBe(first.meeting);
        runs[2]!.finish();
        await running(4);
        expect(runs[3]!.meeting).toBe(second.meeting);
        runs[3]!.finish();
        await engine.settled();
    });

    test("a meeting without a transcript gives its turn to the next of many, and keeps its place", async () => {
        const { create, is, jobs, engine, runs, running, pass } = await rig();
        const start = async (title: string) => {
            pass(1000);
            return (await jobs.request({ meeting: (await create(title)).id, trigger: "agent", onPower: true })).job;
        };
        const silent = await start("Silent");
        const [second, third] = [await start("Second"), await start("Third")];
        is.silent = silent.meeting;
        await engine.wake();
        await running(1);
        const waitsFor = (id: string) => jobs.read(id)?.waitsFor?.code;
        expect(runs[0]!.meeting).toBe(second.meeting);
        expect([silent, third].map(({ id }) => waitsFor(id))).toEqual(["transcript", "other-job"]);
        is.silent = undefined;
        runs[0]!.finish();
        await running(2);
        expect(runs[1]!.meeting).toBe(silent.meeting);
        runs[1]!.finish();
        await running(3);
        runs[2]!.finish();
        await engine.settled();
        expect(jobs.read(third.id)?.state).toBe("done");
    });

    test("one of many starts makes a run after answers a full one on power, and leaves a run after a recording as it is", async () => {
        const { create, jobs } = await rig();
        const joined = async (title: string, trigger: EngineJobTrigger) => {
            const meeting = (await create(title)).id;
            await jobs.request({ meeting, trigger });
            const { job } = await jobs.request({ meeting, trigger: "person", onPower: true });
            return [job.trigger, job.onPower];
        };
        expect(await joined("Answers", "answers")).toEqual(["person", true]);
        expect(await joined("Recording", "recording-end")).toEqual(["recording-end", undefined]);
        expect(await joined("Person", "person")).toEqual(["person", undefined]);
    });

    test("work of voice learning in the shared lane holds the engine back", async () => {
        const lane = new SerialLane();
        const { create, jobs, engine, runs, running } = await rig({ lane });
        const learning = Promise.withResolvers<void>();
        void lane.run(() => learning.promise);
        const { job } = await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        await engine.wake();
        expect(jobs.read(job.id)).toMatchObject({ state: "queued", waitsFor: { code: "other-job" } });
        expect(runs).toHaveLength(0);
        learning.resolve();
        await running(1);
        runs[0]!.finish();
        await engine.settled();
    });

    test("a job waits while a command writes the same meeting, and starts when the command ends", async () => {
        const { store, create, jobs, engine, runs, running } = await rig();
        const { id: meeting } = await create("Planning");
        const writes = Promise.withResolvers<void>();
        const began = Promise.withResolvers<void>();
        const command = withoutEngineJob(store, meeting, async () => {
            began.resolve();
            await writes.promise;
            return "written";
        });
        await began.promise;
        const { job } = await jobs.request({ meeting, trigger: "recording-end" });
        const other = await jobs.request({ meeting: (await create("Other")).id, trigger: "recording-end" });
        await engine.wake();
        // Another meeting's job is free to run.
        await running(1);
        expect(runs[0]!.meeting).toBe(other.job.meeting);
        expect(jobs.read(job.id)).toMatchObject({ state: "queued", waitsFor: { code: "other-job" } });
        // The start itself refuses too: a command can begin after the look and before the start.
        expect(await jobs.start(job.id, { line: "The engine starts." })).toBe("held-off");
        expect(jobs.read(job.id)?.state).toBe("queued");
        runs[0]!.finish();
        await engine.settled();
        expect(runs).toHaveLength(1);

        writes.resolve();
        expect(await command).toBe("written");
        await engine.wake();
        await running(2);
        expect(runs[1]!.meeting).toBe(meeting);
        await expect(withoutEngineJob(store, meeting, async () => "written")).rejects.toThrow(JobRunningError);
        runs[1]!.finish();
        await engine.settled();
    });

    test("a command that failed or whose process died holds no job back", async () => {
        const { store, create, jobs } = await rig();
        const { id: meeting } = await create("Planning");
        const failed = withoutEngineJob(store, meeting, async () => {
            throw new Error("The command failed.");
        });
        await expect(failed).rejects.toThrow("The command failed.");
        expect(jobs.heldOff(meeting)).toBe(false);
        await jobs.holdOff(meeting);
        expect(jobs.heldOff(meeting)).toBe(true);
        expect(new EngineJobStore({ alive: () => false }).heldOff(meeting)).toBe(false);
    });

    test("without a folder watch the queue is looked at by the clock, also while it is empty", async () => {
        const delays = async (subscribe: () => Promise<{ unsubscribe: () => Promise<void> }>) => {
            const { engine } = await rig({ watch: { subscribe } });
            const timers = spyOn(globalThis, "setTimeout");
            try {
                await engine.start();
                return timers.mock.calls.map(([, ms]) => ms).filter((ms) => ms === 60_000);
            } finally {
                timers.mockRestore();
                engine.stop();
            }
        };
        expect(await delays(async () => ({ unsubscribe: async () => {} }))).toEqual([]);
        expect(
            await delays(async () => {
                throw new Error("no watcher here");
            })
        ).not.toEqual([]);
    });

    test("a start that cannot be saved is tried again by the clock, not at once", async () => {
        const lane = new SerialLane();
        const { create, jobs, engine, runs, running } = await rig({
            lane,
            watch: { subscribe: async () => ({ unsubscribe: async () => {} }) },
        });
        await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        const start = spyOn(jobs, "start").mockRejectedValueOnce(new Error("The disk is full."));
        try {
            await engine.wake();
            await lane.idle();
            await Bun.sleep(30);
            expect(start).toHaveBeenCalledTimes(1);
            expect(engine.busy).toBe(false);
            await engine.wake();
            await running(1);
            runs[0]!.finish();
            await engine.settled();
        } finally {
            start.mockRestore();
            engine.stop();
        }
    });

    test("a second request joins the active job, and a person's request makes it theirs", async () => {
        const { create, jobs } = await rig();
        const { id: meeting } = await create("Planning");
        const first = await jobs.request({ meeting, trigger: "recording-end" });
        const again = await jobs.request({ meeting, trigger: "person" });
        expect(again).toMatchObject({ joined: true, job: { id: first.job.id, trigger: "person" } });
        const third = await jobs.request({ meeting, trigger: "recording-end" });
        expect(third.job.trigger).toBe("person");
        expect(jobs.list()).toHaveLength(1);
    });

    test("a recording that starts during a run stops the run, and the job runs again after it", async () => {
        const { create, is, jobs, engine, runs, running } = await rig();
        const { job } = await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        await engine.wake();
        await running(1);
        is.recording = true;
        await engine.wake();
        await engine.settled();
        expect(runs[0]!.stopped).toBe(true);
        expect(jobs.read(job.id)).toMatchObject({
            state: "waiting",
            waitsFor: { code: "recording" },
            progress: { done: 0 },
        });
        expect(jobs.read(job.id)?.startedAt).toBeUndefined();
        is.recording = false;
        await engine.wake();
        await running(2);
        runs[1]!.finish();
        await engine.settled();
        expect(jobs.read(job.id)?.state).toBe("done");
    });

    test("a cancel from another process stops the run and stays cancelled", async () => {
        const { create, jobs, engine, runs, running } = await rig();
        const { job } = await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        await engine.wake();
        await running(1);
        await new EngineJobStore().cancel(job.id, "Cancelled by a person.");
        await engine.wake();
        await engine.settled();
        expect(runs[0]!.stopped).toBe(true);
        expect(jobs.read(job.id)).toMatchObject({ state: "cancelled", error: "Cancelled by a person." });
    });

    test("a failure is visible, never changes again, and the meeting can be started again", async () => {
        const { create, jobs, engine, runs, running } = await rig();
        const { id: meeting } = await create("Planning");
        const { job } = await jobs.request({ meeting, trigger: "recording-end" });
        await engine.wake();
        await running(1);
        runs[0]!.fail("The sound file does not open.");
        await engine.settled();
        expect(jobs.read(job.id)).toMatchObject({ state: "failed", error: "The sound file does not open." });
        expect(await jobs.change(job.id, { set: { state: "done" } })).toBeUndefined();
        const next = await jobs.request({ meeting, trigger: "person" });
        expect(next.joined).toBe(false);
        expect(next.job.id).not.toBe(job.id);
    });
});

describe("the daemon's check for a job that outlived the service", () => {
    test("starts the service only when the reason to wait is over, and looks less often at an old job", async () => {
        const { store, create, is, facts, clock, jobs, pass } = await rig();
        let launches = 0;
        let looks = 0;
        const wake = createEngineWaker({
            jobs,
            store,
            facts: {
                ...facts,
                recording: async () => {
                    looks++;
                    return facts.recording();
                },
            },
            now: clock,
            launch: async () => {
                launches++;
                return { status: "failed", reason: "a test starts no service" };
            },
        });
        expect(await wake()).toBe("nothing");
        expect(looks).toBe(0);

        const { job } = await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        Object.assign(is, { battery: true });
        expect(await wake()).toBe("waits");
        pass(60_000);
        expect(await wake()).toBe("waits");
        expect({ looks, launches }).toEqual({ looks: 2, launches: 0 });

        // Two hours later the check reads the facts once in ten minutes.
        pass(2 * 60 * 60_000);
        await wake();
        pass(60_000);
        await wake();
        expect(looks).toBe(3);

        Object.assign(is, { battery: false });
        pass(10 * 60_000);
        await wake();
        expect(launches).toBe(1);
        expect(texts(jobs, job.id)).toHaveLength(1);

        // A run that is alive already has its service.
        await jobs.change(job.id, { set: { state: "running" } });
        pass(10 * 60_000);
        expect(await wake()).toBe("nothing");
    });
});

describe("a restart", () => {
    test("starts a cut-off run again by itself, once, and a second death of the service ends it", async () => {
        const is = { alive: true };
        const jobs = new EngineJobStore({ alive: () => is.alive });
        const { create, engine, runs, running } = await rig({ jobs });
        const { job } = await jobs.request({ meeting: (await create("Cut off")).id, trigger: "recording-end" });
        await jobs.change(job.id, { set: { state: "running", startedAt: "2026-03-02T10:00:00Z" } });
        const path = jobs.path(job.id);
        const before = readFileSync(path, "utf8");

        // The Mac restarts. A reader sees at once that the job waits, and writes nothing.
        is.alive = false;
        expect(jobs.read(job.id)).toMatchObject({ state: "waiting", cutOff: 1, progress: { done: 0 } });
        expect(jobs.read(job.id)?.startedAt).toBeUndefined();
        expect(texts(jobs, job.id).at(-1)).toBe(CUT_OFF_ONCE_TEXT);
        expect(readFileSync(path, "utf8")).toBe(before);

        await engine.start();
        is.alive = true;
        await running(1);
        expect(runs[0]!.meeting).toBe(job.meeting);
        expect(jobs.read(job.id)).toMatchObject({ state: "running", cutOff: 1 });
        engine.stop();
        await engine.settled();

        // The next service finds it dead again: perhaps the run itself kills the service.
        is.alive = false;
        const next = await rig({ jobs });
        await next.engine.start();
        await next.engine.settled();
        expect(next.runs).toHaveLength(0);
        expect(jobs.read(job.id)).toMatchObject({ state: "failed", cutOff: 2, error: CUT_OFF_TEXT });
        expect(texts(jobs, job.id).at(-1)).toBe(CUT_OFF_TEXT);
    });

    test("continues a waiting job and leaves a job that was cut off twice as failed", async () => {
        const dead = { alive: () => false };
        const jobs = new EngineJobStore(dead);
        const { create, engine, runs, running } = await rig({ jobs });
        const cut = await jobs.request({ meeting: (await create("Cut off")).id, trigger: "recording-end" });
        await jobs.change(cut.job.id, { set: { state: "running", cutOff: 1 } });
        const waits = await jobs.request({ meeting: (await create("Waits")).id, trigger: "recording-end" });
        const path = jobs.path(cut.job.id);
        const before = readFileSync(path, "utf8");

        // A reader sees the truth at once and writes nothing.
        expect(jobs.read(cut.job.id)).toMatchObject({ state: "failed", error: CUT_OFF_TEXT });
        expect(readFileSync(path, "utf8")).toBe(before);

        const started = engine.start();
        await started;
        expect(readFileSync(path, "utf8")).toContain('"state": "failed"');
        expect(texts(jobs, cut.job.id).at(-1)).toBe(CUT_OFF_TEXT);
        await running(1);
        expect(runs[0]!.meeting).toBe(waits.job.meeting);
        runs[0]!.finish();
        await engine.settled();
    });

    test("a stop of the service leaves the row to the reader, who sees that the process is gone", async () => {
        const { create, jobs, engine, runs, running } = await rig();
        const { job } = await jobs.request({ meeting: (await create("Planning")).id, trigger: "recording-end" });
        await engine.wake();
        await running(1);
        engine.stop();
        await engine.settled();
        expect(runs[0]!.stopped).toBe(true);
        expect(jobs.read(job.id)?.state).toBe("running");
        expect(new EngineJobStore({ alive: () => false }).read(job.id)).toMatchObject({ state: "waiting", cutOff: 1 });
    });

    test("a file of another shape is left out and the rest still reads", async () => {
        const jobs = new EngineJobStore();
        const { job } = await jobs.request({ meeting: "m1", trigger: "person" });
        writeFileSync(join(jobs.dir, "gbroken.json"), "{ not json");
        expect(jobs.list().map((each) => each.id)).toEqual([job.id]);
        expect(jobs.resolve(job.id.slice(0, 4))?.id).toBe(job.id);
        expect(jobs.resolve("m1")?.id).toBe(job.id);
    });

    test("old finished jobs go, active ones stay", async () => {
        let at = START;
        const jobs = new EngineJobStore({
            keep: 2,
            now: () => {
                at += 1000;
                return new Date(at);
            },
        });
        const waiting = await jobs.request({ meeting: "waits", trigger: "person" });

        for (const meeting of ["m1", "m2", "m3"]) {
            const { job } = await jobs.request({ meeting, trigger: "person" });
            await jobs.cancel(job.id, "Cancelled.");
        }

        await jobs.request({ meeting: "last", trigger: "person" });
        expect(jobs.list({ active: false }).map((job) => job.meeting)).toEqual(["m3", "m2"]);
        expect(jobs.read(waiting.job.id)?.state).toBe("waiting");
        expect(readdirSync(jobs.dir).filter((name) => name.endsWith(".json"))).toHaveLength(4);
    });
});

describe("the end of a recording", () => {
    test("adds one job, launches nothing in a scratch home, and obeys off for the project", async () => {
        const { create, store } = await rig();
        const open = await create("Open");
        const config = new MeetingsConfigStore();
        const job = await requestAfterRecording(store, open.id);
        expect(job).toMatchObject({ meeting: open.id, trigger: "recording-end", state: "waiting" });

        await config.update((raw) => {
            raw.projects = { quiet: { engine: { afterRecording: "off" } } };
        });
        const quiet = await create("Quiet", "quiet");
        expect(await requestAfterRecording(store, quiet.id)).toBeUndefined();
        expect(new EngineJobStore().list().map((each) => each.meeting)).toEqual([open.id]);
    });

    test("a project the meeting got later runs an ended engine job once more, and leaves a waiting one alone", async () => {
        const { create, store } = await rig();
        const { id } = await create("Planning", "shop");
        const jobs = new EngineJobStore();
        // The engine never worked on it: a yes to the project starts nothing.
        expect(await requestAfterProject(store, id)).toBeUndefined();
        const { job } = await jobs.request({ meeting: id, trigger: "recording-end" });
        expect(await requestAfterProject(store, id)).toBeUndefined();
        await jobs.change(job.id, { set: { state: "done" } });
        const again = await requestAfterProject(store, id);
        expect(again).toMatchObject({ meeting: id, project: "shop", trigger: "project-set", state: "waiting" });
        expect(jobs.list({ meeting: id })).toHaveLength(2);

        await jobs.change(again!.id, { set: { state: "done" } });
        await new MeetingsConfigStore().update((raw) => {
            raw.projects = { shop: { engine: { afterRecording: "off" } } };
        });
        expect(await requestAfterProject(store, id)).toBeUndefined();
    });

    test("a project set by hand runs the engine once more too, and the same project again does not", async () => {
        const { create, store } = await rig();
        const record = await create("Planning");
        const jobs = new EngineJobStore();
        const config = new MeetingsConfigStore();
        await config.update((raw) => {
            raw.projects = { shop: {} };
        });
        const { job } = await jobs.request({ meeting: record.id, trigger: "recording-end" });
        await jobs.change(job.id, { set: { state: "done" } });

        const set = (from: typeof record, change: { project?: string; title?: string }) =>
            setMeetingFields({ store, config, record: from, change, quiet: true });
        const { record: titled } = await set(record, { title: "Plan" });
        expect(jobs.list({ meeting: record.id })).toHaveLength(1);
        const { record: updated } = await set(titled, { project: "shop" });
        const again = jobs.list({ meeting: record.id, active: true });
        expect(again).toMatchObject([{ project: "shop", trigger: "project-set", state: "waiting" }]);

        await jobs.change(again[0].id, { set: { state: "done" } });
        await set(updated, { project: "shop" });
        expect(jobs.list({ meeting: record.id })).toHaveLength(2);
    });

    test("never throws, so a recording ends whatever the queue does", async () => {
        const { create, store } = await rig();
        const { id } = await create("Planning");
        const jobs = new EngineJobStore();
        jobs.request = () => Promise.reject(new Error("disk full"));
        expect(await requestAfterRecording(store, id, { jobs })).toBeUndefined();
        expect(await requestAfterRecording(store, "no-such-meeting")).toBeUndefined();
        expect(existsSync(jobs.dir)).toBe(false);
    });
});

describe("after answers", () => {
    const at = new Date(START).toISOString();
    const open = { status: "suggested", rules: [], suggestedAt: at };
    const people = ["Alice Example", "Bob Example"];
    const range = (id: string, sec: number, toSec = sec) => ({
        ...open,
        id,
        kind: "speaker-range",
        label: "Room",
        fromSec: sec,
        toSec,
        speaker: "Bob Example",
        confidence: 0.45,
    });
    const question = (id: string, sec: number, decides: string[]) => ({
        ...open,
        id,
        kind: "question",
        about: "speaker",
        fromSec: sec,
        toSec: sec + 4,
        question: "Who is speaking here?",
        choices: people,
        decides,
    });
    /** Six questions about one line each, one about a word, a loose guess, and a question about two lines. */
    const items = [
        ...[1, 2, 3, 4, 5, 6].flatMap((n) => [range(`i${n}`, n * 10), question(`i${n + 10}`, n * 10, [`i${n}`])]),
        { ...open, id: "i20", kind: "term", heard: "klym port", proposed: "klym-port", atSec: 5 },
        {
            ...question("i21", 5, ["i20"]),
            about: "term",
            group: "words",
            heard: "klym port",
            choices: ["klym-port"],
        },
        range("i30", 90),
        range("i31", 100, 104),
        question("i32", 100, ["i31"]),
    ];

    /** Decides through the handlers in this process, as a command without a service does, on the rig's clock. */
    async function answering() {
        const base = await rig();
        const { id: meeting } = await base.store.create(
            {
                title: "Planning",
                start: "2026-03-02T09:00:00Z",
                createdBy: "new",
                items: items.map((item) => meetingItemSchema.parse(item)),
            },
            { command: "new", change: "fixture" }
        );
        const deps = { store: () => base.store, now: base.clock, ledger: () => {} };
        const decide = async (action: DecisionAction, role: "listen" | "window" | "agent" = "listen") => {
            const client = new InProcessMeetingsClient({ hello: { role, protocol: 1 }, deps });
            const { entry } = await client.call("decision.apply", { meeting, action });
            client.close();
            return entry;
        };
        const undo = async (token: string) => {
            const client = new InProcessMeetingsClient({ hello: { role: "window", protocol: 1 }, deps });
            await client.call("decision.revert", { meeting, token });
            client.close();
        };
        const answer = (n: number, name = "Alice Example") =>
            decide({ kind: "answer", question: `i${n + 10}`, answer: name, lookAlikes: "leave" });
        const active = () => base.jobs.list({ meeting, active: true });
        return { ...base, meeting, decide, undo, answer, active };
    }

    test("five answers are one job, and a service that starts later runs it a minute after the last one", async () => {
        const { answer, active, meeting, jobs, engine, runs, running, pass, clock } = await answering();

        for (const n of [1, 2, 3, 4, 5]) {
            pass(20_000);
            expect((await answer(n))?.actor.kind).toBe("listen");
        }

        const quietUntil = new Date(clock().getTime() + QUIET_AFTER_ANSWER_MS).toISOString();
        expect(jobs.list()).toMatchObject([{ trigger: "answers", state: "waiting", quietUntil }]);
        // The answers can teach a voice too, so the other meetings hear of them.
        const last = clock().toISOString();
        expect(new VoiceRounds().open()).toMatchObject({ last, meetings: { [meeting]: last } });
        const { id } = active()[0]!;
        expect(texts(jobs, id)).toEqual(["Asked for by the new answers about who speaks."]);
        await engine.start();
        expect(jobs.read(id)?.waitsFor?.code).toBe("answers");
        expect(jobLine(jobs.read(id)!)).toStartWith("The engine will guess again with the new answers.");
        pass(QUIET_AFTER_ANSWER_MS - 1);
        await engine.wake();
        expect(runs).toHaveLength(0);
        pass(1);
        await engine.wake();
        await running(1);
        expect(runs[0]).toMatchObject({ trigger: "answers" });
        runs[0]!.finish();
        await engine.settled();
        expect(jobs.list().map((job) => job.state)).toEqual(["done"]);
    });

    test("a word, a skip, a comment, an agent and the setting off ask for nothing", async () => {
        const { decide, answer, undo, jobs } = await answering();
        expect(await decide({ kind: "answer", question: "i21", answer: "klym-port" })).toBeDefined();
        const skip = await decide({ kind: "skip", question: "i11" });
        await undo(skip!.token);
        expect(await decide({ kind: "answer", question: "i11", answer: "", comment: "too quiet" })).toBeDefined();
        expect(await decide({ kind: "confirm", items: ["i30"] }, "agent")).toMatchObject({ actor: { kind: "agent" } });
        expect(new VoiceRounds().open()).toBeUndefined();
        await new MeetingsConfigStore().update((raw) => {
            raw.global = { engine: { afterAnswers: "off" } };
        });
        expect(await answer(2)).toBeDefined();
        expect(jobs.list()).toEqual([]);
    });

    test("every statement about a speaker asks for a run, and so does its Undo", async () => {
        const { decide, undo, active, jobs, store, meeting } = await answering();
        const asks = async (act: () => Promise<unknown>) => {
            await act();
            const [job] = active();
            expect(job).toMatchObject({ trigger: "answers" });
            await jobs.cancel(job!.id, "Cancelled.");
        };
        const actions: DecisionAction[] = [
            { kind: "answer", question: "i11", answer: "Alice Example" },
            { kind: "answer", question: "i12", answer: "none of these" },
            { kind: "assign", person: "Alice Example", stretches: [{ label: "Room", fromSec: 40, toSec: 40 }] },
            { kind: "confirm", items: ["i30"] },
            { kind: "reject", items: ["i6"] },
            { kind: "respell", item: "i5", text: "Alice Example" },
        ];

        for (const action of actions) {
            const made: string[] = [];
            await asks(async () => made.push((await decide(action, "window"))!.token));
            await asks(() => undo(made[0]!));
        }

        const transcript = [100, 104].map((startSec) => ({ speaker: "Room", startSec, text: "one voice each" }));
        const journal = new DecisionJournal({ store, split: { transcript: async () => transcript } });
        const actor = { kind: "window" } as const;
        const { entry: split } = await journal.apply({ meeting, actor, action: { kind: "split", question: "i32" } });
        const { entry: joined } = await journal.revert({ meeting, actor, token: split!.token });
        expect([split, joined].map((entry) => saysWhoSpeaks(entry!))).toEqual([true, true]);
    });

    test("the last open question and the end of a round start the run at once", async () => {
        const { answer, decide, active, meeting, jobs, engine, running, runs } = await answering();
        await answer(1);
        // The round ends on the real clock, the rest of this test on the rig's.
        await jobs.change(active()[0]!.id, { set: { quietUntil: new Date(Date.now() + 60_000).toISOString() } });
        await endAnswerWait(meeting);
        expect(Date.parse(active()[0]!.quietUntil!)).toBeLessThanOrEqual(Date.now());
        await jobs.cancel(active()[0]!.id, "Cancelled.");
        await decide({ kind: "skip", question: "i21" });
        await decide({ kind: "skip", question: "i32" });

        for (const n of [2, 3, 4, 5]) {
            await answer(n);
        }

        await engine.wake();
        expect(runs).toHaveLength(0);
        await answer(6);
        await engine.wake();
        await running(1);
        runs[0]!.finish();
        await engine.settled();
    });

    test("a new answer during the run puts the same job back in the queue", async () => {
        const { answer, jobs, engine, runs, running, pass } = await answering();
        await answer(1);
        pass(QUIET_AFTER_ANSWER_MS);
        await engine.wake();
        await running(1);
        pass(1_000);
        await answer(2);
        await engine.wake();
        await engine.settled();
        expect(runs[0]!.stopped).toBe(true);
        expect(jobs.list()).toMatchObject([{ state: "waiting", waitsFor: { code: "answers" } }]);
        pass(QUIET_AFTER_ANSWER_MS);
        await engine.wake();
        await running(2);
        runs[1]!.finish();
        await engine.settled();
        expect(jobs.list().map((job) => job.state)).toEqual(["done"]);
    });

    test("a run that somebody asked for is not stopped, and one run follows for the answers it met", async () => {
        const { answer, meeting, jobs, engine, runs, running, pass, active } = await answering();
        await jobs.request({ meeting, trigger: "person" });
        await engine.wake();
        await running(1);
        await answer(1);
        await answer(2);
        await engine.wake();
        expect(runs[0]!.stopped).toBe(false);
        expect(jobs.list()).toHaveLength(1);
        runs[0]!.finish();
        await engine.settled();
        expect(active()).toMatchObject([{ trigger: "answers" }]);
        pass(QUIET_AFTER_ANSWER_MS);
        await engine.wake();
        await running(2);
        runs[1]!.finish();
        await engine.settled();
        expect(jobs.list().map((job) => job.state)).toEqual(["done", "done"]);
    });

    test("a project or a person makes the waiting job a full run, and a full run stays one", async () => {
        const { answer, store, meeting, jobs, engine, runs, running, active } = await answering();
        const { job: before } = await jobs.request({ meeting, trigger: "recording-end" });
        await jobs.cancel(before.id, "Cancelled.");
        await answer(1);
        await requestAfterProject(store, meeting);
        expect(active()).toMatchObject([{ trigger: "project-set" }]);
        await answer(2);
        expect(active()).toMatchObject([{ trigger: "project-set" }]);
        // A person's own start waits for no answer.
        await jobs.request({ meeting, trigger: "person" });
        await engine.wake();
        await running(1);
        expect(runs[0]!.trigger).toBe("person");
        runs[0]!.finish();
        await engine.settled();
    });

    test("it waits for power, and off ends the job that waits", async () => {
        const { answer, is, jobs, engine, pass, config, active } = await answering();
        is.battery = true;
        await answer(1);
        pass(QUIET_AFTER_ANSWER_MS);
        await engine.wake();
        expect(active()[0]?.waitsFor?.code).toBe("battery");
        config.current = meetingsConfigSchema.parse({ global: { engine: { afterAnswers: "off" } } });
        await engine.wake();
        expect(jobs.list()).toMatchObject([
            { state: "cancelled", error: "The run after your answers was turned off in the settings." },
        ]);
    });

    test("the last window that closes ends the waits, except where a round still runs", async () => {
        const { answer, meeting, store, jobs, active } = await answering();
        const engine = (await rig({ jobs })).engine;
        const later = new Date(Date.now() + 60_000).toISOString();
        const log = join(store.folder(meeting), ANSWER_LOG_FILE);
        await answer(1);
        await jobs.change(active()[0]!.id, { set: { quietUntil: later } });
        const alive = spyOn(await import("../answer-log"), "roundRunning").mockReturnValue(true);

        try {
            appendAnswerEvent(log, { event: "round-start", at, pid: process.pid, open: 6 });
            await engine.endAnswerWaits();
            expect(active()[0]?.quietUntil).toBe(later);
            alive.mockReturnValue(false);
            await engine.endAnswerWaits();
            expect(active()[0]?.quietUntil).not.toBe(later);
        } finally {
            alive.mockRestore();
            engine.stop();
        }
    });
});

describe("a changed voice", () => {
    const REASON = "The voice of Alice Example got better in another meeting.";

    /** A queue whose look at the other meetings answers what the test says. */
    async function changing(meetings: () => string[] | Promise<string[]> = () => []) {
        const looks: number[] = [];
        const usable: UsableRow[] = [{ id: "vs_1", owner: { name: "Alice Example" } }];
        const base = await rig({
            plan: async () => {
                looks.push(base.clock().getTime());
                return {
                    meetings: (await meetings()).map((meeting) => ({ meeting, reason: REASON })),
                    changed: [],
                    left: {},
                    usable,
                };
            },
        });
        const rounds = new VoiceRounds();
        const note = (meeting?: string) => noteVoiceChange({ at: base.clock().toISOString(), rounds, meeting });
        const wake = async () => {
            await base.engine.wake();
            await base.engine.settled();
        };
        return { ...base, looks, usable, rounds, note, wake };
    }

    test("the engine looks once, ten minutes after the last change in any meeting, and saves what it saw", async () => {
        const { note, wake, pass, looks, rounds, usable, clock, engine } = await changing();
        await note("one");
        const since = clock().toISOString();
        pass(QUIET_ROUND_MS - 1_000);
        await note("two");
        const last = clock().toISOString();
        expect(rounds.open()).toEqual({ since, last, revision: 2, meetings: { one: since, two: last } });
        pass(QUIET_ROUND_MS - 1);
        await wake();
        expect(looks).toEqual([]);
        expect(engine.holds).toBe(true);
        pass(1);
        await wake();
        await wake();
        expect(looks).toHaveLength(1);
        expect(rounds.read()).toEqual({ version: 1, usable });
    });

    test("the look waits for a recording and for power, and a change during it keeps the round open", async () => {
        const { note, wake, pass, looks, is, rounds } = await changing(async () => {
            await rounds.note({ meeting: "late", at: "2026-03-02T12:00:00.000Z" });
            return [];
        });
        await note("one");
        pass(QUIET_ROUND_MS);
        Object.assign(is, { recording: true });
        await wake();
        Object.assign(is, { recording: false, battery: true });
        await wake();
        expect(looks).toEqual([]);
        Object.assign(is, { battery: false });
        await wake();
        expect(looks).toHaveLength(1);
        expect(rounds.open()?.last).toBe("2026-03-02T12:00:00.000Z");
    });

    test("a look that fails ends the round and keeps the samples of the last one", async () => {
        const { rounds, note, usable, clock, pass } = await changing();
        await note();
        await rounds.close(rounds.open()!, usable);
        await note();
        const { engine } = await rig({
            now: clock,
            plan: async () => {
                throw new Error("the library changed");
            },
        });
        pass(QUIET_ROUND_MS);
        await engine.wake();
        await engine.settled();
        expect(rounds.read()).toEqual({ version: 1, usable });
    });

    test("a change that carries the time of the last one keeps the round open and is looked at", async () => {
        let late = true;
        const { note, wake, pass, looks, rounds } = await changing(async () => {
            if (late) {
                late = false;
                await rounds.note({ meeting: "two", at: rounds.open()!.last });
            }

            return [];
        });
        await note("one");
        pass(QUIET_ROUND_MS);
        await wake();
        expect(looks).toHaveLength(2);
        expect(rounds.open()).toBeUndefined();
    });

    test("a meeting that lost its guesses and got no job is taken over by the next round", async () => {
        class Full extends EngineJobStore {
            override async request(input: Parameters<EngineJobStore["request"]>[0]) {
                if (input.meeting === "b") {
                    throw new Error("the disk is full");
                }

                return super.request(input);
            }
        }

        const { rounds, note, clock, pass } = await changing();
        await rounds.note({ meeting: "one", at: clock().toISOString(), emptied: ["a", "b"] });
        const { engine } = await rig({
            now: clock,
            jobs: new Full({ now: clock }),
            plan: async () => ({
                meetings: ["a", "b"].map((meeting) => ({ meeting, reason: REASON })),
                changed: [],
                left: {},
                usable: [],
            }),
        });
        pass(QUIET_ROUND_MS);
        await engine.wake();
        await engine.settled();
        expect(rounds.read()).toEqual({ version: 1, emptied: ["b"] });
        await note("two");
        expect(rounds.open()?.emptied).toEqual(["b"]);
        expect(rounds.read().emptied).toBeUndefined();
    });

    test("a round that cannot be closed is looked at once, not in a circle", async () => {
        const { note, clock, pass } = await changing();
        await note();
        let looks = 0;
        class Stuck extends VoiceRounds {
            override async close() {}
        }

        const { engine } = await rig({
            now: clock,
            rounds: new Stuck(),
            plan: async () => {
                looks++;
                return { meetings: [], changed: [], left: {}, usable: [] };
            },
        });
        pass(QUIET_ROUND_MS);

        for (let i = 0; i < 3; i++) {
            await engine.wake();
            await engine.settled();
        }

        expect(looks).toBe(1);
        engine.stop();
    });

    test("a round that could not be saved as ended is closed once the storage works, without a second look", async () => {
        const { note, clock, pass } = await changing();
        await note();
        let looks = 0;
        let full = true;
        class Full extends VoiceRounds {
            override async close(...args: Parameters<VoiceRounds["close"]>) {
                if (full) {
                    throw new Error("the disk is full");
                }

                await super.close(...args);
            }
        }

        const rounds = new Full();
        const { engine } = await rig({
            now: clock,
            rounds,
            plan: async () => {
                looks++;
                return { meetings: [], changed: [], left: {}, usable: [] };
            },
        });
        pass(QUIET_ROUND_MS);
        await engine.wake();
        await engine.settled();
        expect(rounds.open()).toBeDefined();
        full = false;
        await engine.wake();
        await engine.settled();
        expect(rounds.open()).toBeUndefined();
        expect(looks).toBe(1);
        engine.stop();
    });

    test("a meeting whose lines did not read is kept for the next round", async () => {
        const { rounds, note, clock, pass } = await changing();
        await note("one");
        const { engine } = await rig({
            now: clock,
            plan: async () => ({ meetings: [], changed: [], left: {}, usable: [], unread: ["a"] }),
        });
        pass(QUIET_ROUND_MS);
        await engine.wake();
        await engine.settled();
        expect(rounds.read()).toEqual({ version: 1, usable: [], unread: ["a"] });
        await note("two");
        expect(rounds.open()?.unread).toEqual(["a"]);
        // A look that fails has read nothing, so the list stays.
        await rounds.close(rounds.open()!);
        expect(rounds.read().unread).toEqual(["a"]);
    });

    test("each meeting it names gets a job that says why, behind every other job", async () => {
        const named: string[] = [];
        const { create, note, wake, pass, jobs, engine, runs, running } = await changing(() => named);
        named.push((await create("Retro")).id);
        await note("one");
        pass(QUIET_ROUND_MS);
        await engine.wake();
        await running(1);
        const [job] = jobs.list();
        expect(job).toMatchObject({ meeting: named[0], trigger: "voices", reason: REASON });
        expect(texts(jobs, job!.id)[0]).toBe(REASON);
        expect(jobLine({ ...job!, state: "waiting" })).toStartWith(`${REASON} The engine will guess again here.`);

        // Somebody waits for this one, so the run stops and comes after it.
        const { id: asked } = await create("Planning");
        await jobs.request({ meeting: asked, trigger: "answers" });
        await engine.wake();
        await running(2);
        expect(runs.map(({ meeting, stopped }) => [meeting, stopped])).toEqual([
            [named[0]!, true],
            [asked, false],
        ]);
        expect(jobs.read(job!.id)).toMatchObject({ state: "queued", waitsFor: { code: "other-job" }, reason: REASON });
        runs[1]!.finish();
        await running(3);
        expect(runs[2]!.meeting).toBe(named[0]!);
        runs[2]!.finish();
        await wake();
        expect(jobs.list().map(({ state }) => state)).toEqual(["done", "done"]);
    });

    test("a waiting run stays behind a job that came later, and waits while voices still change", async () => {
        const { create, note, wake, pass, jobs, engine, runs, running, is } = await changing();
        const { id: other } = await create("Retro");
        await jobs.request({ meeting: other, trigger: "voices", reason: REASON });
        await note("one");
        await wake();
        expect(jobs.activeFor(other)?.waitsFor).toEqual({
            code: "voices",
            text: "It waits until nobody has answered or corrected a voice for ten minutes.",
        });
        Object.assign(is, { recording: true });
        pass(QUIET_ROUND_MS);
        const { id: later } = await create("Planning");
        await jobs.request({ meeting: later, trigger: "recording-end" });
        Object.assign(is, { recording: false });
        await engine.wake();
        await running(1);
        expect(runs[0]!.meeting).toBe(later);
        runs[0]!.finish();
        await running(2);
        expect(runs[1]!.meeting).toBe(other);
        runs[1]!.finish();
        await wake();
    });

    test("an answer in the meeting takes the job over, and the run starts again with it", async () => {
        const { create, jobs, engine, runs, running, clock } = await changing();
        const { id: meeting } = await create("Retro");
        const { job } = await jobs.request({ meeting, trigger: "voices", reason: REASON });
        await engine.wake();
        await running(1);
        await jobs.request({ meeting, trigger: "voices", reason: "again" });
        expect(jobs.read(job.id)).toMatchObject({ trigger: "voices", reason: "again" });
        await jobs.request({ meeting, trigger: "answers", quietUntil: clock().toISOString() });
        await jobs.request({ meeting, trigger: "voices", reason: REASON });
        const taken = jobs.read(job.id);
        expect([taken?.trigger, taken?.reason]).toEqual(["answers", undefined]);
        await engine.wake();
        await running(2);
        expect(runs.map(({ trigger, stopped }) => [trigger, stopped])).toEqual([
            ["voices", true],
            ["answers", false],
        ]);
        runs[1]!.finish();
        await engine.settled();
    });

    test("off for every project notes nothing, and off for one ends the job that waits there", async () => {
        const { create, note, jobs, config, rounds, wake, is } = await changing();
        const saved = new MeetingsConfigStore();
        await saved.update((raw) => {
            raw.global = { engine: { otherMeetings: "off" } };
        });
        await note("one");
        expect(rounds.open()).toBeUndefined();
        await saved.update((raw) => {
            raw.projects = { work: { engine: { otherMeetings: "guess" } } };
        });
        await note("one");
        expect(rounds.open()).toBeDefined();
        const { id: meeting } = await create("Retro");
        await jobs.request({ meeting, trigger: "voices", reason: REASON });
        Object.assign(is, { recording: true });
        config.current = await saved.read();
        await wake();
        expect(jobs.list()).toMatchObject([
            { state: "cancelled", error: "The run after a changed voice was turned off in the settings." },
        ]);
    });

    test("the daemon starts the service for a round that outlived it, once the round is quiet", async () => {
        const { note, jobs, store, facts, clock, pass, is } = await changing();
        let launches = 0;
        const wake = createEngineWaker({
            jobs,
            store,
            facts,
            now: clock,
            launch: async () => {
                launches++;
                return { status: "failed", reason: "a test starts no service" };
            },
        });
        expect(await wake()).toBe("nothing");
        await note("one");
        expect(await wake()).toBe("waits");
        pass(QUIET_ROUND_MS);
        Object.assign(is, { battery: true });
        await wake();
        expect(launches).toBe(0);
        Object.assign(is, { battery: false });
        await wake();
        expect(launches).toBe(1);
    });

    describe("which meetings run", () => {
        const now = "2026-03-02T10:00:00.000Z";
        const round = { since: now, last: now, meetings: { taught: now } };
        const ALICE = [1, 0, 0, 0];
        const BETWEEN = [0.8, 0.6, 0, 0];
        const voice = (vector: number[], seconds = 60) => [
            {
                encoder: "enc",
                voices: [{ group: "0", vector, seconds }],
                turns: [{ group: "0", fromSec: 0, toSec: 60 }],
            },
        ];
        /** Five lines that the kept voice says. Bob is a guess on the first one, and the others have no name. */
        const source = async () => ({
            participants: [],
            transcript: [0, 10, 20, 30, 40].map((startSec) => ({ speaker: "Room", startSec, text: "Fine." })),
        });
        const guessed = {
            id: "i1",
            kind: "speaker-range",
            status: "suggested",
            rules: ["voice-embedding"],
            suggestedAt: now,
            label: "Room",
            fromSec: 0,
            toSec: 4,
            speaker: "Bob Example",
        };

        /** Bob has a saved voice that lies near Alice's, and `teach` gives Alice her own one. */
        async function library() {
            const store = new MeetingStore();
            const create = async (title: string, more: Record<string, unknown> = {}) => {
                const { people: given, items = [guessed], ...rest } = more;
                const people = z.array(z.string()).parse(given ?? ["Alice Example", "Bob Example"]);
                const { id } = await store.create(
                    {
                        title,
                        start: "2026-03-02T09:00:00Z",
                        createdBy: "new",
                        project: "work",
                        participants: people.map((name) => ({ name, from: ["fixture"] })),
                        ...(people.length > 0 ? { seats: { room: [], remote: people.map((name) => ({ name })) } } : {}),
                        items: z.array(meetingItemSchema).parse(items),
                        ...rest,
                    },
                    { command: "new", change: "fixture" }
                );
                return id;
            };
            const taught = await create("Kickoff");
            let sec = 0;
            const save = (name: string, embedding: number[], confirmedAt: string) => {
                sec += 10;
                const print = {
                    meeting: taught,
                    sourceSha: "a".repeat(64),
                    seat: "call" as const,
                    track: "system" as const,
                    fromSec: sec,
                    toSec: sec + 5,
                    embedding,
                    confirmedAt,
                };
                const added = insertVoiceSample({
                    project: "work",
                    owner: { name },
                    model: "campplus:enc",
                    print,
                    source: sourceForVoicePrint(print, taught, `line-${sec}`),
                    origin: "enrol",
                    acquiredBy: "manual",
                });
                return added.status === "added" ? added.id : undefined;
            };
            save("Bob Example", BETWEEN, "2026-03-01T10:00:00.000Z");
            const config = (engine: object = {}) =>
                meetingsConfigSchema.parse({
                    meetings: { voices: { guessFrom: "enrolments" } },
                    projects: { work: {}, quiet: { engine } },
                });
            return { store, create, teach: (vector = ALICE) => save("Alice Example", vector, now), config, taught };
        }

        test("only one whose kept voice gets another name, and the plan counts why each other one stays", async () => {
            const { store, create, teach, config, taught } = await library();
            teach();
            const runs = await create("Retro");
            const open = await create("Call with nobody listed", { people: [], items: [] });
            const free = await create("No project", { project: undefined, seats: undefined });
            const answers = (count: number, by: string) =>
                [...Array(count).keys()].map((n) => ({
                    ...guessed,
                    id: `i${n + 2}`,
                    status: "confirmed",
                    speaker: "Alice Example",
                    decision: { token: "t", previous: { status: "suggested" }, actor: { kind: by } },
                }));
            const guesses = (count: number, more: object) =>
                [...Array(count).keys()].map((n) => ({
                    ...guessed,
                    id: `i${n + 1}`,
                    fromSec: 10 * n,
                    toSec: 10 * n,
                    ...more,
                }));
            const alice = { speaker: "Alice Example", confidence: 0.6 };
            const mostly = await create("Two lines read Alice", { items: guesses(2, alice) });
            const few = await create("Two answers", { items: [guessed, ...answers(2, "window")] });
            const unreadable = await create("The source is gone");
            const sourceKnows = await create("Its source names Cyril", { project: undefined, people: [], items: [] });
            const unknown = await create("Decided by nobody known", { items: [guessed, ...answers(3, "unknown")] });
            const heard = new Map([
                [taught, voice(ALICE)],
                [runs, voice(ALICE)],
                [open, voice(ALICE)],
                [free, voice(ALICE)],
                [few, voice(ALICE)],
                [mostly, voice(ALICE)],
                [await create("Three lines read Alice", { items: guesses(3, alice) }), voice(ALICE)],
                [await create("An agent named three", { items: guesses(3, { rules: ["agent"] }) }), voice(ALICE)],
                [unreadable, voice(ALICE)],
                [sourceKnows, voice(ALICE)],
                [unknown, voice(ALICE)],
                [await create("Three answers", { items: [guessed, ...answers(3, "window")] }), voice(ALICE)],
                [await create("Nobody has a seat", { seats: undefined }), voice(ALICE)],
                [await create("Short", { people: [], items: [] }), voice(ALICE, 29)],
                [await create("Short with a list"), voice(ALICE, 29)],
                [await create("Somebody else speaks"), voice([0, 0, 1, 0])],
                [await create("Other people", { people: ["Cyril Example", "Dana Example"], items: [] }), voice(ALICE)],
                [await create("Decided", { items: [{ ...guessed, status: "confirmed", toSec: 40 }] }), voice(ALICE)],
                [await create("Copy", { voiceRootMeeting: runs }), voice(ALICE)],
                [await create("Quiet project", { project: "quiet" }), voice(ALICE)],
            ]);
            await create("Never heard");
            const plan = await planVoiceRound({
                store,
                config: config({ otherMeetings: "off" }),
                round: { ...round, meetings: { [taught]: now } },
                heard: async ({ id }) => heard.get(id) ?? [],
                source: async ({ id }) => {
                    if (id === unreadable) {
                        throw new Error("no transcript");
                    }

                    return id === sourceKnows
                        ? { ...(await source()), participants: [{ name: "Cyril Example" }] }
                        : source();
                },
            });
            expect(new Map(plan.meetings.map(({ meeting, reason }) => [meeting, reason]))).toEqual(
                new Map([runs, open, free, few, unknown, mostly].map((meeting) => [meeting, REASON]))
            );
            expect(plan.changed).toEqual([{ before: 0, after: 1 }]);
            expect(plan.left).toEqual({
                off: 1,
                "answered-last": 1,
                copy: 1,
                "nobody-compared": 1,
                "nobody-changed-here": 2,
                "all-decided": 1,
                "voices-not-saved": 1,
                "same-names": 3,
                "shown-already": 3,
                "lines-not-read": 1,
            });
            expect(plan.usable.map(({ owner }) => owner.name)).toEqual(["Bob Example", "Alice Example"]);
        });

        test("a meeting whose lines did not read runs in a later round, once they read", async () => {
            const { store, create, teach, config, taught } = await library();
            teach();
            const meeting = await create("Retro");
            let readable = false;
            const plan = (more: { unread?: string[]; known?: UsableRow[] }) =>
                planVoiceRound({
                    store,
                    config: config(),
                    round: { ...round, meetings: { [taught]: now }, ...(more.unread ? { unread: more.unread } : {}) },
                    ...(more.known ? { known: more.known } : {}),
                    heard: async ({ id }) => (id === meeting ? voice(ALICE) : []),
                    source: async () => {
                        if (!readable) {
                            throw new Error("no transcript");
                        }

                        return source();
                    },
                });
            const first = await plan({});
            expect(first).toMatchObject({ meetings: [], unread: [meeting] });
            // The next round knows every sample, so only the list brings the meeting back.
            const known = first.usable;
            expect((await plan({ unread: [meeting], known })).unread).toEqual([meeting]);
            readable = true;
            const later = await plan({ unread: [meeting], known });
            expect(later.meetings.map((one) => one.meeting)).toEqual([meeting]);
            expect(later.unread).toBeUndefined();
        });

        test("a sample that only its own side may use reaches the kept voice of that side", async () => {
            const { store, create, config, taught } = await library();
            const meeting = await create("Retro");
            const print = {
                meeting: taught,
                sourceSha: "a".repeat(64),
                seat: "call" as const,
                track: "system" as const,
                fromSec: 100,
                toSec: 105,
                embedding: ALICE,
                confirmedAt: now,
            };
            const plan = (seat: "mic" | "call", known: UsableRow[]) =>
                planVoiceRound({
                    store,
                    config: config(),
                    round: { ...round, meetings: {} },
                    known,
                    heard: async ({ id }) => (id === meeting ? voice(ALICE).map((one) => ({ ...one, seat })) : []),
                    source,
                });
            // Before the sample only Bob's saved voice is near.
            const before = (await plan("call", [])).usable;
            insertVoiceSample({
                project: "work",
                owner: { name: "Alice Example" },
                model: "campplus:enc",
                print,
                source: { ...sourceForVoicePrint(print, taught, "line"), lineKey: '["fact-v1","g"]' },
                origin: "enrol",
                acquiredBy: "manual",
            });

            const runs = async (seat: "mic" | "call") => (await plan(seat, before)).meetings.map((one) => one.meeting);
            expect(await runs("call")).toEqual([meeting]);
            expect(await runs("mic")).toEqual([]);
        });

        test("a sample that is refused takes the name back, one more of a known voice changes nothing", async () => {
            const { store, create, teach, config } = await library();
            const bad = teach();
            const meeting = await create("Retro");
            const look = (known: UsableRow[]) =>
                planVoiceRound({
                    store,
                    config: config(),
                    round: { ...round, meetings: {} },
                    known,
                    heard: async ({ id }) => (id === meeting ? voice(ALICE) : []),
                    source,
                });
            const first = await look([]);
            teach([0.99, 0.1, 0, 0]);
            const more = await look(first.usable);
            expect(more).toMatchObject({ meetings: [], changed: [{ before: 1, after: 2 }], left: { "same-names": 1 } });
            for (const { id } of more.usable.filter((row) => row.owner.name === "Alice Example")) {
                correctVoiceSample({ kind: "reject", id, reason: "wrong-person" });
            }

            expect(bad).toBeDefined();
            expect((await look(more.usable)).meetings).toEqual([
                { meeting, reason: "The voice of Alice Example was corrected in another meeting." },
            ]);
        });

        test("what the lines read now decides: a lost name only where it stands, a plain name only over a percentage", async () => {
            const { store, create, teach, config } = await library();
            const people = ["Alice Example", "Dana Example"];
            const reads = (speaker: string, confidence: number) =>
                create(`${speaker} ${confidence}`, {
                    people,
                    items: [0, 10, 20].map((sec, n) => ({
                        ...guessed,
                        id: `i${n + 1}`,
                        fromSec: sec,
                        toSec: sec,
                        speaker,
                        confidence,
                    })),
                });
            const alice = await reads("Alice Example", 0.6);
            const plain = await reads("Alice Example", 0.95);
            const dana = await reads("Dana Example", 0.6);
            const look = async (known: UsableRow[]) => {
                const plan = await planVoiceRound({
                    store,
                    config: config(),
                    round: { ...round, meetings: {} },
                    known,
                    heard: async ({ id }) => ([alice, plain, dana].includes(id) ? voice(ALICE) : []),
                    source,
                });
                return { usable: plan.usable, runs: plan.meetings.map((row) => row.meeting).sort() };
            };
            const far = teach([0.5, 0, 0.87, 0]);
            const { usable } = await look([]);
            const near = teach();
            // Alice is sure now: her percentage becomes a plain name, and the lines that read Dana can become hers. The
            // meeting that shows her plain name already gains nothing.
            expect((await look(usable)).runs).toEqual([alice, dana].sort());
            const both = (await look(usable)).usable;
            for (const id of [far, near]) {
                correctVoiceSample({ kind: "reject", id: id!, reason: "wrong-person" });
            }

            expect((await look(both)).runs).toEqual([alice, plain].sort());
        });

        test("a sample of the owner starts no run where the source or the microphone names the owner already", async () => {
            const { store, create, teach, config } = await library();
            const owner = { participants: [{ name: "Alice Example", from: ["fixture"], self: true }] };
            const free = { people: [], items: [], ...owner };
            // The source writes the owner's name on the owner's lines.
            const labelled = await create("Labelled", free);
            // Two voices of the microphone are near the owner's samples, and only the nearest one can be the owner's.
            const two = await create("Two voices", {
                ...free,
                items: [0, 10, 20, 30, 40].map((sec, n) => ({
                    ...guessed,
                    id: `i${n + 1}`,
                    fromSec: sec,
                    toSec: sec,
                    speaker: "Alice Example",
                    confidence: 0.95,
                    rules: ["voice-embedding", "E1"],
                })),
            });
            const unknown = await create("Nobody knows yet", free);
            // Far from the saved voice of Bob.
            const own = [0, 0, 1, 0];
            const [kept] = voice(own);
            const near = {
                ...kept!,
                voices: [...kept!.voices, { group: "1", vector: [0, 0.31, 0.95, 0], seconds: 60 }],
                turns: [...kept!.turns, { group: "1", fromSec: 100, toSec: 160 }],
            };
            const heard = new Map([
                [labelled, [kept!]],
                [two, [near]],
                [unknown, [kept!]],
            ]);
            const look = async (known: UsableRow[]) => {
                const plan = await planVoiceRound({
                    store,
                    config: config(),
                    round: { ...round, meetings: {} },
                    known,
                    heard: async ({ id }) => heard.get(id) ?? [],
                    source: async ({ id }) => {
                        const speaker = id === labelled ? "Alice Example" : "Room";
                        const lines = [0, 10, 20, 30, 40, 100, 110, 120, 130];
                        return {
                            participants: [],
                            transcript: lines
                                .slice(0, id === two ? 9 : 5)
                                .map((startSec) => ({ speaker, startSec, text: "Fine." })),
                        };
                    },
                });
                return { usable: plan.usable, runs: plan.meetings.map((row) => row.meeting) };
            };
            const sample = teach(own);
            const { usable, runs } = await look([]);
            expect(runs).toEqual([unknown]);
            // The names of the source and of the microphone also outlive the sample.
            correctVoiceSample({ kind: "reject", id: sample!, reason: "wrong-person" });
            expect((await look(usable)).runs).toEqual([]);
        });

        test("a meeting that lost its guesses to a correction runs, also when no name would change", async () => {
            const { store, create, config } = await library();
            const lines = [{ ...guessed, status: "confirmed", speaker: "Cyril Example" }];
            const meeting = await create("Retro", { people: ["Cyril Example", "Dana Example"], items: lines });
            const look = (emptied: string[]) =>
                planVoiceRound({
                    store,
                    config: config(),
                    round: { ...round, meetings: { [meeting]: now }, emptied },
                    known: [],
                    heard: async ({ id }) => (id === meeting ? voice([0, 0, 1, 0]) : []),
                    source,
                });
            expect((await look([])).meetings).toEqual([]);
            expect((await look([meeting])).meetings).toEqual([{ meeting, reason: reasonText([]) }]);
            expect(reasonText([])).toBe("The correction of a voice sample left guesses open in this meeting.");
        });

        test("a decided or refused stretch leaves the other lines open, so the meeting runs", async () => {
            const { store, create, teach, config } = await library();
            teach();
            const part = await create("One line decided", { items: [{ ...guessed, status: "confirmed" }] });
            const refused = await create("Its only guess was refused", { items: [{ ...guessed, status: "rejected" }] });
            const plan = await planVoiceRound({
                store,
                config: config(),
                round,
                heard: async ({ id }) => (id === part || id === refused ? voice(ALICE) : []),
                source,
            });
            expect(plan.meetings.map(({ meeting }) => meeting).toSorted()).toEqual([part, refused].toSorted());
        });

        test("a changed person whom only the source of the lines lists is still looked at", async () => {
            const { store, create, teach, config } = await library();
            teach();
            const meeting = await create("Retro", {
                project: undefined,
                seats: undefined,
                people: ["Cyril Example", "Dana Example"],
                items: [],
            });
            const plan = await planVoiceRound({
                store,
                config: config(),
                round,
                heard: async ({ id }) => (id === meeting ? voice(ALICE) : []),
                source: async () => ({ ...(await source()), participants: [{ name: "Alice Example" }] }),
            });
            expect(plan.meetings.map((row) => row.meeting)).toEqual([meeting]);
        });

        test("a sample that supports no guess starts nothing, and a lost one asks where its name is shown", async () => {
            const { store, create, teach } = await library();
            teach();
            const meeting = await create("Retro");
            const plain = meetingsConfigSchema.parse({});
            const look = (known: UsableRow[]) =>
                planVoiceRound({ store, config: plain, round, known, heard: async () => voice(ALICE), source });
            // An enrolment supports guesses only where the owner admits it.
            expect(await look([])).toEqual({ meetings: [], changed: [], left: {}, usable: [] });
            const gone: UsableRow[] = [{ id: "vs_gone", owner: { name: "Bob Example" } }];
            expect((await look(gone)).meetings.map((row) => row.meeting)).toContain(meeting);
        });

        test("a meeting that was answered last knew every sample, unless another one changed after it", () => {
            const times = { early: "2026-03-02T10:00:00.000Z", late: "2026-03-02T10:05:00.000Z" };
            const both = { ...round, meetings: times };
            expect([changedAfter(both, "early"), changedAfter(both, "late"), changedAfter(both, "never")]).toEqual([
                true,
                false,
                true,
            ]);
        });

        test("the reason names up to three people", () => {
            const person = (name: string, before: SampleId[], after: SampleId[]): ChangedVoice => ({
                owner: { name },
                before: new Set(before),
                after: new Set(after),
                lostSound: false,
            });
            const [a, b, c, d] = ["Alice", "Bob", "Cyril", "Dana"].map((name) => person(name, [], ["vs_1"]));
            expect(reasonText([a!, b!, c!])).toBe("The voices of Alice, Bob and Cyril got better in another meeting.");
            expect(reasonText([a!, b!, c!, d!])).toBe(
                "The voices of Alice, Bob and 2 more people got better in another meeting."
            );
            expect(reasonText([a!, person("Bob", ["vs_2"], [])])).toBe(
                "The voices of Alice and Bob were corrected in another meeting."
            );
        });
    });
});

describe("one run", () => {
    type Suggest = (options: RunSuggestOptions) => ReturnType<typeof runSuggest>;
    const answer = ({ mode, command = "suggest" }: RunSuggestOptions): Awaited<ReturnType<typeof runSuggest>> => ({
        fresh: [],
        retired: [],
        warnings: ["The word check is off."],
        mode: { mode: mode ?? MODE_DEFAULTS[command], from: mode ? "flag" : "default", command },
    });

    async function guess(
        suggest: Suggest,
        project?: string,
        given: { trigger?: EngineJobTrigger; kept?: boolean } = {}
    ) {
        const { create, store } = await rig();
        const { id } = await create("Planning", project);

        if (given.kept) {
            await Bun.write(KeptDetections.of(store.folder(id)).file, "{}");
        }

        const heard: string[] = [];
        const result = await runGuess({
            store,
            meeting: id,
            signal: new AbortController().signal,
            tell: (event) => event.kind === "note" && heard.push(event.text),
            suggest,
            ...(given.trigger ? { trigger: given.trigger } : {}),
        }).catch((error: Error) => error);
        return { result, heard, meeting: id };
    }

    test("uses automatic when nothing is saved, asks nobody, and says what the meeting lacks", async () => {
        const seen: RunSuggestOptions[] = [];
        const { result, heard } = await guess(async (options) => {
            seen.push(options);
            return answer(options);
        });
        expect(seen[0]).toMatchObject({ command: "finish", rules: ["speakers", "evidence", "terms"] });
        // Without a mode each attempt reads the one that is saved then.
        expect(seen[0]?.mode).toBeUndefined();
        expect(seen[0]?.actor).toBeUndefined();
        const note = "The meeting has no project, so its terms come from the global dictionary alone.";
        const voices = "No voice was compared with a saved voice.";
        const notes = [note, voices];
        expect(result).toEqual({ guesses: 0, questions: 0, mode: "automatic", words: "off", calls: [], notes });
        expect(heard).toEqual([note, "The word check is off.", voices]);
        expect(missingNotes({ project: "work" })).toEqual([
            "No people are seated, so the names come from who may be in the call.",
        ]);
    });

    test("words that are there already start no run by itself where the guesses after a recording are off", async () => {
        const { create, store } = await rig();
        await new MeetingsConfigStore().update((raw) => {
            raw.global = { engine: { afterRecording: "off" } };
        });
        const { id } = await create("Planning");
        let suggested = 0;
        const result = await runGuess({
            store,
            meeting: id,
            signal: new AbortController().signal,
            tell: () => undefined,
            own: async () => ({ lines: true, notes: [] }),
            suggest: async (options) => {
                suggested += 1;
                return answer(options);
            },
        });
        expect(suggested).toBe(0);
        expect(result).toMatchObject({ guesses: 0, words: "off" });
    });

    test("after answers it reads only the kept voices and the rules about speakers", async () => {
        const seen: RunSuggestOptions[] = [];
        const suggest: Suggest = async (options) => {
            seen.push(options);
            return { ...answer(options), held: 2 };
        };
        const { result } = await guess(suggest, undefined, { trigger: "answers", kept: true });
        expect(seen).toMatchObject([{ rules: ["speakers", "evidence"], keptVoicesOnly: true }]);
        expect(seen[0]?.questionsInUse?.()).toBe(false);
        expect(result).toMatchObject({ notes: [heldNote(2), "No voice was compared with a saved voice."] });

        await guess(suggest, undefined, { trigger: "person" });
        expect(seen[1]?.keptVoicesOnly).toBeUndefined();
        expect(seen[1]?.questionsInUse).toBeUndefined();
    });

    test("for a changed voice it does as little as after answers", async () => {
        const seen: RunSuggestOptions[] = [];
        await guess(
            async (options) => {
                seen.push(options);
                return answer(options);
            },
            undefined,
            { trigger: "voices", kept: true }
        );
        expect(seen).toMatchObject([{ rules: ["speakers", "evidence"], keptVoicesOnly: true }]);
        expect(seen[0]?.questionsInUse?.()).toBe(false);
    });

    test("after answers a recording without kept voices ends done, hears nothing and says why", async () => {
        let runs = 0;
        const never = await guess(
            async (options) => {
                runs++;
                return answer(options);
            },
            undefined,
            { trigger: "answers" }
        );
        expect(runs).toBe(0);
        const notes = [notKeptNote(never.meeting)];
        expect(never.result).toEqual({ guesses: 0, questions: 0, mode: "automatic", words: "off", calls: [], notes });

        // Kept once, for another number of people than the meeting has now.
        const other = await guess(
            async (options) => ({ ...answer(options), unheard: [{ side: "mic", reason: NOT_HEARD }] }),
            undefined,
            { trigger: "answers", kept: true }
        );
        expect(other.result).toMatchObject({ notes: [notKeptNote(other.meeting)] });
    });

    test("a detector that was stopped is a note of the result, once for each side", async () => {
        const { result } = await guess(async (options) => ({
            ...answer(options),
            warnings: [notCompared("mic detector returned deadline")],
            unheard: [
                { side: "mic", reason: "deadline" },
                { side: "mic", reason: "deadline" },
            ],
        }));
        expect((result as { notes: string[] }).notes[0]).toBe(
            "The voices at the microphone were not heard (it took too long), so the names there come without the sound."
        );
        expect((result as { notes: string[] }).notes).toHaveLength(3);

        const { OWNER_NOT_ALONE } = await import("../engine/evidence/SharedMicrophone");
        const beside = await guess(async (options) => ({
            ...answer(options),
            warnings: [OWNER_NOT_ALONE, "Only the log says this."],
        }));
        const { notes } = beside.result as { notes: string[] };
        expect(notes).toContain(OWNER_NOT_ALONE);
        expect(notes).not.toContain("Only the log says this.");
        expect(unheardNotes([{ reason: "missing local speech models" }])).toEqual([
            "The voices in the recording were not heard (missing local speech models), so the names there come without the sound.",
        ]);
        expect(unheardNotes([])).toEqual([]);
    });

    test("a recording whose voices were not compared says so first in the result, not only in the log", async () => {
        const text = notCompared("unknown physical channel layout");
        const { result, heard } = await guess(async (options) => ({
            ...answer(options),
            warnings: ["The word check is off.", text],
            unheard: [],
        }));
        expect(heard).toContain(text);
        expect((result as { notes: string[] }).notes).toEqual([
            text,
            "The meeting has no project, so its terms come from the global dictionary alone.",
            "No voice was compared with a saved voice.",
        ]);
    });

    test("listens once more when a time limit stopped the sound, and counts what both runs left open", async () => {
        const range = (id: string, status: "suggested" | "rejected") =>
            meetingItemSchema.parse({
                id,
                kind: "speaker-range",
                label: "Speaker 1",
                fromSec: 0,
                toSec: 0,
                speaker: "Alice Example",
                status,
                rules: [],
                suggestedAt: new Date(START).toISOString(),
            });
        let runs = 0;
        const { result, heard } = await guess(async (options) => {
            const { store, record } = options;
            runs++;
            const items = runs === 1 ? [range("i1", "suggested")] : [range("i1", "rejected"), range("i2", "suggested")];
            await store.update(record.id, { command: "fixture", change: "guesses" }, (saved) => {
                saved.items = items;
            });
            return {
                ...answer(options),
                fresh: items.slice(-1),
                words: { witness: "model", calls: [`call-${runs}`] },
                unheard: runs === 1 ? [{ side: "call", reason: "deadline" }] : [],
            };
        });
        expect(runs).toBe(2);
        expect(heard).toContain("The sound took too long on a busy Mac. The engine listens once more.");
        expect(result).toMatchObject({ guesses: 1, questions: 0, calls: ["call-1", "call-2"] });
        expect((result as { notes: string[] }).notes.join(" ")).not.toContain("were not heard");
    });

    test("says whose saved voices it compared, and how many people that gave", async () => {
        const { result } = await guess(async (options) => ({
            ...answer(options),
            voices: { saved: "everybody", people: 2, numbers: 1 },
        }));
        expect(result).toMatchObject({
            notes: [
                "The meeting has no project, so its terms come from the global dictionary alone.",
                "Nothing says who was in the call, so each voice was compared with every saved voice. " +
                    "2 people have a guess, and 1 voice keeps a number.",
            ],
        });
        expect(voiceNote({}, { saved: "listed", people: 1, numbers: 2 })).toBe(
            "The voices were compared with the saved voices of the people seen in the call. " +
                "1 person has a guess, and 2 voices keep a number."
        );
        expect(voiceNote({ project: "work" }, { people: 2, numbers: 0 })).toBeUndefined();
    });

    test("says which witness read the words, and names its model calls", async () => {
        const { result } = await guess(async (options) => ({
            ...answer(options),
            words: { witness: "model", calls: ["call-1"] },
        }));
        expect(result).toMatchObject({ words: "model", calls: ["call-1"] });
    });

    test("an edit during the run wins: one more try, then it fails and says it wrote nothing", async () => {
        let calls = 0;
        const once = await guess(async (options) => {
            if (++calls === 1) {
                throw new StaleSuggestionError("changed");
            }

            return answer(options);
        });
        expect(calls).toBe(2);
        expect(once.result).toMatchObject({ mode: "automatic" });

        calls = 0;
        const twice = await guess(async () => {
            calls++;
            throw new StaleSuggestionError("changed");
        });
        expect(calls).toBe(2);
        expect(twice.result).toMatchObject({
            message: "The meeting changed again while the engine worked, so it wrote nothing.",
        });
    });
});

test("the line of a dependent command says the step and how to follow it", async () => {
    const jobs = new EngineJobStore();
    const { job } = await jobs.request({ meeting: "m1", trigger: "person" });
    const running = await jobs.change(job.id, {
        set: { state: "running", progress: { done: 3, total: 5, step: ENGINE_STEPS.match } },
    });
    expect(jobLine(running!)).toBe(
        `The engine still works on this meeting. Step 4 of 5: Matching the voices to the people. Follow it: tools meetings jobs follow ${job.id}`
    );
});

describe("the gate before a dependent command", () => {
    const launched = { status: "failed", reason: "no service in a test" } as const;

    /** The wiring of the real table over stub commands, so only the gate is under test. */
    async function run(argv: string[], meeting: string, during?: () => void) {
        const program = new Command().exitOverride();
        const ran: unknown[] = [];
        const stub = (command: Command) =>
            command
                .argument("<meeting>")
                .option("--json")
                .action(() => {
                    ran.push(withJob({ meeting }));
                    during?.();
                });
        stub(program.command("show"));
        stub(program.command("suggest"));
        const items = stub(program.command("items"));
        stub(items.command("add"));
        gateCommands(program, ["show", "suggest", "items"], async () => launched);
        const raw = spyOn(ui, "raw").mockImplementation(() => {});
        const info = spyOn(ui, "info").mockImplementation(() => {});

        try {
            const error = await program.parseAsync(argv, { from: "user" }).then(
                () => undefined,
                (caught: unknown) => caught
            );
            return { ran, error, info: info.mock.calls.flat(), raw: raw.mock.calls.flat() };
        } finally {
            raw.mockRestore();
            info.mockRestore();
        }
    }

    async function runningJob() {
        const { create, jobs } = await rig();
        const { id: meeting } = await create("Planning");
        const { job } = await jobs.request({ meeting, trigger: "recording-end" });
        const running = await jobs.change(job.id, { set: { state: "running" } });
        return { jobs, meeting, job: running! };
    }

    test("no job: a command runs as before and says nothing", async () => {
        const { create } = await rig();
        const { id } = await create("Planning");
        expect(await run(["show", id], id)).toEqual({ ran: [{ meeting: id }], error: undefined, info: [], raw: [] });
    });

    test("a reader prints one line and carries the job; a list keeps its shape and tells the job on stderr", async () => {
        const { meeting, job } = await runningJob();
        const shown = await run(["show", meeting, "--json"], meeting);
        expect(shown).toMatchObject({ ran: [{ meeting, job: { id: job.id } }], info: [jobLine(job)] });
        const listed = await run(["items", meeting, "--json"], meeting);
        expect(SafeJSON.parse(String(listed.raw[0]), { strict: true })).toMatchObject({ job: { id: job.id } });
        expect(listed.info).toEqual([]);
        // A subcommand without a row of its own is not gated by its parent.
        expect((await run(["items", "add", meeting], meeting)).info).toEqual([]);
    });

    test("a writer refuses with job-running while the job runs, and only then", async () => {
        const { jobs, meeting, job } = await runningJob();
        const refused = await run(["suggest", meeting], meeting);
        expect(refused.ran).toEqual([]);
        expect(refused.error).toMatchObject({ code: "job-running", message: expect.stringContaining(job.id) });
        const call = () => withoutEngineJob(new MeetingStore(), meeting, async () => "written");
        await expect(call()).rejects.toThrow(JobRunningError);
        await jobs.change(job.id, { set: { state: "waiting", waitsFor: undefined } });
        expect(await run(["suggest", meeting], meeting)).toMatchObject({ ran: [{ meeting }], error: undefined });
        expect(await call()).toBe("written");
    });

    test("a writer keeps the engine off its meeting until it ends, and a reader does not", async () => {
        const { create, jobs } = await rig();
        const { id: meeting } = await create("Planning");
        const held: boolean[] = [];
        const look = () => held.push(jobs.heldOff(meeting));
        await run(["show", meeting], meeting, look);
        await run(["suggest", meeting], meeting, look);
        look();
        expect(held).toEqual([false, true, false]);
    });

    test("--wait runs the command after the job's end", async () => {
        const { jobs, meeting, job } = await runningJob();
        const waits = run(["suggest", meeting, "--wait"], meeting);
        await jobs.change(job.id, { set: { state: "done", result: COUNTED, endedAt: new Date(START).toISOString() } });
        const { ran, error, info } = await waits;
        expect({ ran, error }).toEqual({ ran: [{ meeting }], error: undefined });
        expect(info.at(-1)).toBe("Done: 3 new guesses and 1 new question.");
    });

    test("every row of the table names a command that exists", async () => {
        const program = new Command();

        for (const tree of MEETINGS_REGISTRARS.filter((each) => gatedPaths(each.names).length > 0)) {
            (await tree.load())(program);
        }

        for (const path of Object.keys(JOB_GATES)) {
            let command: Command | undefined = program;

            for (const name of path.split(" ")) {
                command = command?.commands.find((each) => each.name() === name);
            }

            expect([path, command?.options.some((option) => option.long === "--wait")]).toEqual([path, true]);
        }
    });
});

test("only a provider is asked for a running recording, so a job starts no look at the call apps", async () => {
    const { store } = await rig();
    const asked: string[] = [];
    const facts = engineJobFacts({
        store,
        config: async () => meetingsConfigSchema.parse({ sources: { recorder: { autoRecord: { enabled: true } } } }),
        sources: async (id) => {
            asked.push(id);
            throw new Error("not read in this test");
        },
    });
    expect(await facts.recording()).toBe(false);
    expect(asked).toEqual(["wisprflow"]);
});
