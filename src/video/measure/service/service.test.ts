import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { loadNotes, saveAnalysis, saveReadings } from "../store";
import { madeInterview } from "../test-interview";
import { viewSchema } from "../view";
import { READOUT_PROTOCOL, type Run } from "./protocol";
import { Runs } from "./runs";
import { type ReadoutService, type ReadoutServiceOptions, startReadoutService } from "./service";
import { madeView } from "./test-view";

const dir = makeTempDir("readout-");
const open: ReadoutService[] = [];
afterEach(() => {
    for (const service of open.splice(0)) {
        service.stop("test");
    }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fixture = join(import.meta.dir, "__fixtures__", "view.json");

test("the answer that the window's tests read is the one that this code makes", () => {
    const saved = viewSchema.parse(SafeJSON.parse(readFileSync(fixture, "utf8"), { strict: true }));
    const { run: _, ...made } = madeView();
    // Write it again: bun src/video/measure/service/__fixtures__/write.ts
    expect(saved).toEqual(viewSchema.parse(SafeJSON.parse(SafeJSON.stringify(made), { strict: true })));
});

describe("the view", () => {
    const view = madeView();

    test("has a lane for the sound and for each voice, with the usual on its scale", () => {
        expect(view.lanes.map(({ id }) => id)).toEqual([
            "sound.level/sound",
            "voice.pitch/speaker:A",
            "voice.pitch/speaker:B",
        ]);
        const guest = view.lanes[2];
        expect(guest.title).toBe("Pitch, Guest");
        expect(guest.usual?.says).toBe("usual 121 Hz");
        expect(guest.low).toBeLessThan(guest.usual?.value ?? 0);
        // Where the other one speaks there is a hole and no zero.
        expect(guest.values[0]).toBeNull();
        expect(Math.max(...guest.values.map((value) => value ?? 0))).toBeGreaterThan(150);
    });

    test("names each value once, and the moments and the clues point to it", () => {
        const ids = new Set(view.rows.map(({ id }) => id));
        expect(ids.size).toBe(view.rows.length);
        const named = [...view.moments, ...view.clues].flatMap(({ rows }) => rows);
        expect(named.length).toBeGreaterThan(0);
        expect(named.filter((id) => !ids.has(id))).toEqual([]);
        expect(view.moments).toHaveLength(8);
        expect(view.clues.find(({ id }) => id === "pitch")?.judge.description).toContain("Only one answer");
    });
});

/** Waits for the event that the test asks for; the test's own time limit ends it otherwise. */
async function connected(name: string, options: Pick<ReadoutServiceOptions, "subscribe"> = {}) {
    const start = await startReadoutService({ dir: join(dir, name), idleMs: 0, ...options });

    if (start.status !== "started") {
        throw new Error("another service runs in the folder of this test");
    }

    open.push(start.service);
    const heard: Array<{ event: string; params: unknown }> = [];
    let wake = (): void => undefined;
    const client = await RpcSocketClient.connect({
        socket: start.service.entry.socket,
        logScope: "readout-service",
        label: "readout service",
    });
    client.onNotification(({ method: event, params }) => {
        heard.push({ event, params });
        wake();
    });
    await client.call("subscribe", { events: ["run", "changed"] });
    const until = async (found: (event: string, params: unknown) => boolean): Promise<void> => {
        while (!heard.some(({ event, params }) => found(event, params))) {
            await new Promise<void>((done) => {
                wake = done;
            });
        }
    };
    return { client, until, heard };
}

test("an answered question stays where it was, with its answer, so that it can be changed", () => {
    const { moments } = madeView();
    const asked = moments.map(({ questions }) => questions.map(({ id }) => id));
    expect(new Set(asked.map((ids) => ids.join())).size).toBe(1);
    expect(moments[0].questions.every(({ answer }) => answer === "yes")).toBe(true);
    expect(moments[0].open).toEqual([]);
});

describe("the service", () => {
    const { analysis, file } = madeInterview();
    const movie = join(dir, "interview.mp4");
    writeFileSync(movie, "not a video");
    saveAnalysis({ ...analysis, movie: { ...analysis.movie, path: movie } });
    saveReadings(analysis.id, file);

    test("greets its own protocol only, answers a view, and refuses in one sentence", async () => {
        const { client } = await connected("view");
        await expect(client.call("hello", { protocol: 99 })).rejects.toThrow("speaks protocol");
        expect(await client.call("hello", { protocol: READOUT_PROTOCOL })).toMatchObject({
            protocol: READOUT_PROTOCOL,
        });
        const view = viewSchema.parse(await client.call("view", { analysis: analysis.id }));
        expect(view.isMeasured).toBe(true);
        expect(view.movie.state).toBe("changed");
        const part = { analysis: analysis.id, from: 84, to: 96 };
        // Nothing of this movie was read by a sensor, so there is no curve, also not in a part.
        expect(await client.call<unknown>("lanes", part)).toEqual({ fromSec: 84, toSec: 96, lanes: [] });
        await expect(client.call("view", { analysis: "nothing" })).rejects.toThrow("There is no analysis of nothing");
    });

    test("a word of a person goes through the command of the terminal, and every window hears it", async () => {
        const { client, until } = await connected("note");
        const reading = file.readings[0].id;
        await client.call("readout_note", { target: analysis.id, reading, text: "look again" });
        await until(
            (event, params) => event === "changed" && SafeJSON.stringify(params)?.includes(analysis.id) === true
        );
        expect(loadNotes(analysis.id).notes).toMatchObject([{ reading, text: "look again", by: { kind: "person" } }]);
    });

    test("a window hears that a command in a terminal removed a video", async () => {
        const gone = Promise.withResolvers<(name: string) => void>();
        const { until, heard } = await connected("removed", {
            subscribe: async (root, callback) => {
                gone.resolve((name) => callback(null, [{ type: "delete", path: join(root, name) }]));
                return { unsubscribe: async () => undefined };
            },
        });
        const remove = await gone.promise;
        remove("speeds.json");
        remove(analysis.id);
        await until((event) => event === "changed");
        expect(heard).toEqual([{ event: "changed", params: { analysis: analysis.id } }]);
    });
});

describe("the runs", () => {
    test("one piece of work for an analysis at a time, and a stop is no failure", async () => {
        const told: Run[] = [];
        const ended = Promise.withResolvers<void>();
        const runs = new Runs((run) => {
            told.push(run);

            if (run.state !== "running") {
                ended.resolve();
            }
        });
        const work = ({ signal, progress }: Parameters<Parameters<Runs["start"]>[2]>[0]) =>
            new Promise<void>((_, fail) => {
                progress({ message: "Reading the voice", done: 1, total: 4 });
                signal.addEventListener("abort", () => fail(signal.reason), { once: true });
            });
        runs.start("a", "run", work);
        expect(runs.start("a", "run", work)).toMatchObject({ message: "Reading the voice", share: 0.25 });
        expect(runs.isBusy).toBe(true);
        expect(runs.stop("a")).toBe(true);
        await ended.promise;
        expect(runs.of("a")).toMatchObject({ state: "stopped", message: "" });
        expect(runs.stop("a")).toBe(false);
        expect(told.map(({ state }) => state)).toEqual(["running", "running", "stopped"]);
    });

    test("a failure keeps its sentence", async () => {
        const ended = Promise.withResolvers<Run>();
        const runs = new Runs((run) => run.state === "failed" && ended.resolve(run));
        runs.start("a", "run", () => Promise.reject(new Error("The video is gone")));
        expect(await ended.promise).toMatchObject({ state: "failed", message: "The video is gone" });
        expect(runs.isBusy).toBe(false);
    });
});
