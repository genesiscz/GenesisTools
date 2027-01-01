import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { EFFECTS } from "./director";
import { EFFECT_GROUPS, whyOff, windowAbout } from "./effect-groups";
import { factsOf, readFacts, saveFacts } from "./facts";
import { readPostChoice, savePostChoice } from "./post-choice";
import { readStreamerMemory } from "./streamer-memory";
import { factsWith, HEAD, heads, WEBCAM } from "./test-facts";
import { answerWebcam, newWebcam, webcamSeen } from "./webcam";

const ELSEWHERE = { x: 0, y: 0.7, width: 0.25, height: 0.3 };

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";
let movie = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-webcam-"));
    movie = join(folder, "streamer-a.mp4");
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    saveFacts({
        ...factsWith([
            { kind: "webcam-box", fromSec: 0, toSec: 20, box: WEBCAM, score: 1 },
            ...heads(0, 20, () => HEAD),
        ]),
        movie,
        sensors: ["scene", "head", "text"].map((id) => ({ id, version: 1 })),
    });
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const question = () => {
    const facts = readFacts(movie);
    return facts ? newWebcam(facts, readStreamerMemory("streamer-a")) : null;
};

describe("the picture of his stream", () => {
    const clip = (id: string, startedAt: string, file = movie) => ({
        ...{ id, movie: file, durationSec: 20, createdAt: startedAt },
        source: { site: "twitch", url: null, fromSec: 0, toSec: 20, startedAt, chat: null },
    });
    const seen = (clips: Array<ReturnType<typeof clip>>) =>
        webcamSeen(clips as unknown as Parameters<typeof webcamSeen>[0], readStreamerMemory("streamer-a"));

    test("is a second of his newest clip at which his head is in the window", () => {
        writeFileSync(movie, "");
        saveFacts({
            ...factsWith([
                { kind: "webcam-box", fromSec: 0, toSec: 20, box: WEBCAM, score: 1 },
                ...heads(0, 4, () => HEAD),
            ]),
            movie,
            sensors: [{ id: "head", version: 1 }],
        });
        const found = seen([clip("a", "2026-12-27T20:00:00.000Z"), clip("b", "2026-12-20T20:00:00.000Z", "/gone.mp4")]);
        expect(found).toMatchObject({ clipId: "a", box: WEBCAM });
        expect(found?.atSec).toBeLessThanOrEqual(4);
        expect(seen([clip("b", "2026-12-20T20:00:00.000Z", "/gone.mp4")])).toBeNull();
    });

    test("has no window when nobody found one", () => {
        const other = join(folder, "other.mp4");
        writeFileSync(other, "");
        expect(seen([clip("c", "2026-12-28T20:00:00.000Z", other)])).toMatchObject({
            clipId: "c",
            atSec: 10,
            box: null,
        });
    });
});

describe("is this the webcam?", () => {
    test("is asked once: a yes answers it for this window and not for another place", () => {
        expect(question()?.box).toEqual(WEBCAM);
        expect(answerWebcam({ streamer: "streamer-a", box: WEBCAM, movie }).rescan).toBe(false);
        expect(question()).toBeNull();
        saveFacts({
            ...factsWith([{ kind: "webcam-box", fromSec: 0, toSec: 20, box: ELSEWHERE, score: 1 }]),
            movie,
        });
        expect(question()?.box).toEqual(ELSEWHERE);
    });

    test("asks about the window that stands there longest, not about a short wrong hit", () => {
        const facts = factsWith([
            { kind: "webcam-box", fromSec: 0, toSec: 2.2, box: ELSEWHERE, score: 1 },
            { kind: "webcam-box", fromSec: 8, toSec: 16, box: WEBCAM, score: 0.95 },
        ]);
        expect(newWebcam(facts, readStreamerMemory("streamer-a"))?.box).toEqual(WEBCAM);
    });

    test("the answer counts for the scenes of the clip too", () => {
        const scene = {
            kind: "scene" as const,
            fromSec: 0,
            toSec: 20,
            overlays: [],
            sure: 0.9,
            ended: "clip-ended" as const,
        };
        const camerasOf = () => factsOf(readFacts(movie) ?? factsWith([]), "scene").map((fact) => fact.camera);
        const rough = { ...WEBCAM, width: WEBCAM.width * 0.9 };
        const facts = factsWith([
            { kind: "webcam-box", fromSec: 0, toSec: 20, box: rough, score: 1 },
            { ...scene, camera: rough },
        ]);
        saveFacts({ ...facts, movie });
        answerWebcam({ streamer: "streamer-a", box: WEBCAM, movie });
        expect(camerasOf()).toEqual([WEBCAM]);
        answerWebcam({ streamer: "streamer-a", box: null, movie });
        expect(camerasOf()).toEqual([null]);
    });

    test("a no takes the window out of the clip and is remembered", () => {
        const found = readFacts(movie);
        answerWebcam({ streamer: "streamer-a", box: null, movie });
        const facts = readFacts(movie);
        expect(facts && factsOf(facts, "webcam-box")).toEqual([]);
        expect(readStreamerMemory("streamer-a").webcamBox).toBeNull();
        expect(found && newWebcam(found, readStreamerMemory("streamer-a"))).toBeNull();
        answerWebcam({ streamer: "streamer-a", box: null, movie: null });
        expect(found && newWebcam(found, readStreamerMemory("streamer-a"))?.box).toEqual(WEBCAM);
    });

    test("another place asks for a new look at the scenes, and only at them", () => {
        const { memory, rescan } = answerWebcam({ streamer: "streamer-a", box: ELSEWHERE, movie });
        expect(rescan).toBe(true);
        expect(memory.webcamBox).toEqual(ELSEWHERE);
        expect(memory.notWebcam).toEqual([WEBCAM]);
        expect(readFacts(movie)?.sensors.map((sensor) => sensor.id)).toEqual(["head", "text"]);
    });
});

test("a typed title stays when the hook changes, and an empty one gives the written title back", () => {
    savePostChoice(movie, { title: "Nobody saw it" });
    savePostChoice(movie, { hook: "Wait for it" });
    expect(readPostChoice(movie)).toMatchObject({ version: 1, title: "Nobody saw it", hook: "Wait for it" });
    expect(savePostChoice(movie, { title: " " }).title).toBeNull();
});

test("every effect names its group, and one that is off at first says why", () => {
    expect(EFFECTS.filter((effect) => !EFFECT_GROUPS.includes(effect.group)).map((effect) => effect.id)).toEqual([]);
    expect(EFFECTS.filter((effect) => windowAbout(effect).includes("tools ")).map((effect) => effect.id)).toEqual([]);
    expect(EFFECTS.filter((effect) => Boolean(effect.offAtFirst) !== Boolean(whyOff(effect)))).toEqual([]);
});
