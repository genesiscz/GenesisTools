import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { saveCandidates } from "../candidates";
import { clipsDir } from "../paths";
import { JobStore } from "../service/job-store";
import { JobQueue } from "../service/jobs";
import { QUIET_MAC } from "../service/test-service";
import { transcribeByItself, transcribeHandlers } from "../service/transcribe-handlers";
import { setWholeStreamWords } from "../settings";
import { noTrack, recordingTranscriptPath } from "./recording-track";
import { type OpenSound, soundStart, transcribeRecording } from "./recording-transcribe";

const DURATION = 4000;

function fakeVod(id: string) {
    return { id, url: `https://www.twitch.tv/videos/${id.slice(7)}`, site: "twitch" };
}

/** A sound of 4000 seconds: three parts of half an hour. It notes where each load started. */
function fakeSound(loads: number[]): OpenSound {
    return async () => ({
        durationSec: DURATION,
        load: async ({ fromSec, dir }) => {
            loads.push(fromSec);
            const movie = join(dir, `sound-${fromSec}.m4a`);
            writeFileSync(movie, "sound");
            return { movie, fromSec };
        },
    });
}

/** Writes an invented transcript of the part, the same for every part but its text. */
const fakeTranscriber = async (args: string[]) => {
    const movie = args[1];
    const text = `Hello from ${basename(movie, ".m4a")}.`;
    const segments = [{ start: 1, end: 4, text }];
    writeFileSync(args[args.indexOf("--output") + 1], SafeJSON.stringify({ language: "en", segments }));
    return { success: true, stderr: "" };
};

const readTranscript = (vodId: string) =>
    SafeJSON.parse(readFileSync(recordingTranscriptPath(vodId), "utf8"), { strict: true }) as {
        language: string;
        segments: Array<{ start: number; end: number; text: string }>;
    };

describe("writing down a whole recording", () => {
    test("joins the three parts on one clock and throws the sound of each away", async () => {
        const vod = fakeVod("twitch-2000001");
        const loads: number[] = [];
        const thrown: string[] = [];
        await transcribeRecording({
            vod,
            open: fakeSound(loads),
            transcribe: fakeTranscriber,
            signal: new AbortController().signal,
            discard: (dir) => thrown.push(basename(dir)),
        });

        expect(loads).toEqual([0, 1800, 3600]);
        const { language, segments } = readTranscript(vod.id);
        expect(language).toBe("en");
        expect(segments.map((line) => [line.start, line.end])).toEqual([
            [1, 4],
            [1801, 1804],
            [3601, 3604],
        ]);
        expect(segments.map((line) => line.text)).toEqual([
            "Hello from sound-0.",
            "Hello from sound-1800.",
            "Hello from sound-3600.",
        ]);
        expect(thrown).toEqual(["sound-0", "sound-1800", "sound-3600", "heard"]);
    });

    test("a part whose start the site lost stands where its sound starts, also after a stop", async () => {
        const vod = fakeVod("twitch-2000006");
        const whole = fakeSound([]);
        const late: OpenSound = async (of, signal) => {
            const sound = await whole(of, signal);
            return {
                ...sound,
                load: async (part) => {
                    const loaded = await sound.load(part);
                    return { ...loaded, fromSec: part.fromSec === 1800 ? 1810 : part.fromSec };
                },
            };
        };
        const run = {
            vod,
            open: late,
            transcribe: fakeTranscriber,
            signal: new AbortController().signal,
            discard: () => undefined,
        };
        await transcribeRecording(run);
        const first = readTranscript(vod.id).segments.map((line) => line.start);
        // The second run reads the kept parts.
        await transcribeRecording(run);

        expect(first).toEqual([1, 1811, 3601]);
        expect(readTranscript(vod.id).segments.map((line) => line.start)).toEqual(first);
    });

    test("the start of a sound is behind the lost stretch at the asked start", () => {
        const lost = { kind: "lost" as const, fromSec: 1790, toSec: 1810 };
        expect(soundStart([lost], 1800)).toBe(1810);
        expect(soundStart([{ ...lost, fromSec: 1900, toSec: 1910 }], 1800)).toBe(1800);
        expect(soundStart([{ ...lost, kind: "muted" }], 1800)).toBe(1800);
        expect(soundStart(null, 1800)).toBe(1800);
    });

    test("goes on with part three after a stop behind part two", async () => {
        const vod = fakeVod("twitch-2000002");
        const loads: number[] = [];
        const stop = new AbortController();
        const first = transcribeRecording({
            vod,
            open: fakeSound(loads),
            transcribe: fakeTranscriber,
            signal: stop.signal,
            discard: () => undefined,
            progress: (_share, say) => {
                if (say === "Writing down part 3 of 3") {
                    stop.abort();
                }
            },
        });

        await expect(first).rejects.toThrow();
        expect(existsSync(recordingTranscriptPath(vod.id))).toBe(false);
        loads.length = 0;
        await transcribeRecording({
            vod,
            open: fakeSound(loads),
            transcribe: fakeTranscriber,
            signal: new AbortController().signal,
            discard: () => undefined,
        });

        expect(loads).toEqual([3600]);
        expect(readTranscript(vod.id).segments).toHaveLength(3);
    });

    test("a part that the transcriber refused leaves no transcript", async () => {
        const vod = fakeVod("twitch-2000003");
        const run = transcribeRecording({
            vod,
            open: fakeSound([]),
            transcribe: async () => ({ success: false, stderr: "No model is installed" }),
            signal: new AbortController().signal,
            discard: () => undefined,
        });

        await expect(run).rejects.toThrow("No model is installed");
        expect(existsSync(recordingTranscriptPath(vod.id))).toBe(false);
    });
});

/** A queue that is never opened starts nothing, so what it holds is what was asked for. */
function idleQueue(name: string) {
    const store = new JobStore(clipsDir(name));
    const jobs = new JobQueue({
        store,
        mac: async () => ({ ...QUIET_MAC, at: Date.now() }),
        siteOf: () => "twitch",
        onChange: () => undefined,
    });
    return { store, jobs };
}

function recording(id: string) {
    const vod = fakeVod(id);
    saveCandidates({
        version: 1,
        vod: {
            id,
            url: vod.url,
            site: "twitch",
            title: "A long night",
            streamer: "streamer-a",
            durationSec: 18000,
            chat: null,
        },
        foundAt: "2026-01-01T00:00:00.000Z",
        placesVersion: 1,
        candidates: [],
    });
    return id;
}

const noSound: OpenSound = async () => {
    throw new Error("a test loads no sound");
};

test("the sentence about a recording without words says what starts a transcription", () => {
    expect(noTrack({ durationSec: 3600 }).say).toContain("never starts by itself");
    expect(noTrack({ durationSec: 3600 }, { byItself: true }).say).toContain("starts it by itself");
});

describe("asking for the words of a stream", () => {
    const person = { kind: "person" as const, name: "you", session: null };
    const context = { signal: new AbortController().signal, by: () => person };
    const handlers = (jobs: JobQueue) =>
        transcribeHandlers({ jobs, changed: () => undefined, open: noSound, transcribe: fakeTranscriber });

    test("starts nothing without confirmed, and says how long it takes", () => {
        const id = recording("twitch-2000004");
        const { jobs, store } = idleQueue("jobs-confirm");
        const ask = handlers(jobs)["recording.transcribe"];

        const answer = ask({ vodId: id }, context);
        expect(answer).toMatchObject({ status: "confirm", soundSec: 18000 });
        expect(store.list()).toEqual([]);

        const started = ask({ vodId: id, confirmed: true }, context);
        expect(started.status).toBe("started");
        expect(store.list().map((saved) => [saved.job.kind, saved.yes?.to, saved.by.kind])).toEqual([
            ["recording.transcribe", "transcribe", "person"],
        ]);
    });

    test("asked again while the stopped one still ends, it is a new job", async () => {
        const id = recording("twitch-2000007");
        const { jobs, store } = idleQueue("jobs-again");
        const loading = Promise.withResolvers<void>();
        const end = Promise.withResolvers<never>();
        const stuck: OpenSound = async () => {
            loading.resolve();
            return end.promise;
        };
        const ask = transcribeHandlers({
            jobs,
            changed: () => undefined,
            open: stuck,
            transcribe: fakeTranscriber,
        })["recording.transcribe"];
        jobs.open();
        const first = ask({ vodId: id, confirmed: true }, context);
        await loading.promise;
        jobs.cancel(store.list()[0].job.id);
        const second = ask({ vodId: id, confirmed: true }, context);

        expect(second.job?.id).not.toBe(first.job?.id);
        jobs.cancel(second.job?.id ?? "");
        jobs.close();
        end.reject(new Error("the test ends"));
    });

    test("by itself the app adds one job for a recording, and only when the setting says so", async () => {
        const id = recording("twitch-2000005");
        const { jobs, store } = idleQueue("jobs-by-itself");
        handlers(jobs);

        expect(await transcribeByItself(jobs, id)).toBeNull();
        await setWholeStreamWords("by-itself");
        await transcribeByItself(jobs, id);
        await transcribeByItself(jobs, id);
        // One that he stopped is not asked for again by itself.
        jobs.cancel(store.list()[0].job.id);
        await transcribeByItself(jobs, id);

        expect(store.list().map((saved) => [saved.job.kind, saved.by.kind, saved.yes?.to])).toEqual([
            ["recording.transcribe", "app", "transcribe"],
        ]);
        await setWholeStreamWords("button");
    });
});
