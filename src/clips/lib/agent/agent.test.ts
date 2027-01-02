import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { missingLayers } from "@genesiscz/utils/recording-editor/layer-files";
import { applyOp, type EditProject, editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { toolGroup } from "../../mcp/genesis-tools";
import { clipSchema, saveClip } from "../clip";
import type { Fact } from "../facts";
import { proposalSchema } from "../proposals";
import { listSeries } from "../studio/store";
import { AREAS, clipsApi, clipsCalls } from "./api";
import { publishedByChannel } from "./areas/channels";
import { postCommand } from "./areas/publishing";
import { studioArea } from "./areas/studio";
import { findingsOf } from "./checks";
import { drawnTexts, type Evidence, type Grey, LOOK } from "./checks/evidence";
import { cropWithout } from "./checks/layout-repair";
import { stripAt } from "./checks/strip-rules";
import { textOverText } from "./checks/text-over-text";
import { contrastOf } from "./checks/text-rules";
import { musicSec } from "./checks/time-rules";
import { clipMethods, effectMethods } from "./clip-methods";
import { clipSecondAt, playedRange, playsAt, spread } from "./clock";
import { differenceOf } from "./diff";
import { seekOf } from "./frames";
import { clipHandle } from "./handle";
import { isWholeClip } from "./on-screen";
import { opsHelp, unknownOps } from "./ops-help";
import { patchPlan } from "./patch";
import { columnsFor, wrapped } from "./pictures";
import { barsOf, clipStretches, loudestSeconds, quietParts, saidBetween } from "./sound";
import { clipIdOf, secondIn } from "./start";
import { shownIn, viewsAt } from "./views";

const SECOND = 1_000_000;

const CLIP = clipSchema.parse({
    version: 1,
    id: "a-clip",
    title: "A long night",
    streamer: "streamer-a",
    language: "cs",
    movie: "/tmp/movie.mp4",
    durationSec: 20,
    source: { site: "file", url: null, fromSec: 0, toSec: 20, chat: null },
    candidateId: null,
    createdAt: "2026-01-02T10:00:00.000Z",
});
function edit(change: Partial<EditProject> = {}): EditProject {
    const source = { video: "/tmp/movie.mp4", durationUs: 20 * SECOND, width: 1920, height: 1080 };
    return {
        ...editProjectSchema.parse({
            source,
            clips: [{ id: "c1", fromUs: 0, toUs: 20 * SECOND, speed: 1 }],
            frame: { aspect: "9:16", fit: "cover", padding: 0 },
        }),
        ...change,
    };
}

const cutAtFive = () =>
    edit({
        clips: [
            { id: "c1", fromUs: 0, toUs: 5 * SECOND, speed: 1 },
            { id: "c2", fromUs: 8 * SECOND, toUs: 20 * SECOND, speed: 1 },
        ],
    });

/** The face above and the game below, as two parts of the movie itself. */
const stacked = () =>
    edit({
        layers: {
            order: [],
            media: [
                { name: "Game", y: 0.68, crop: { x: 0.2, y: 0, width: 0.4983, height: 0.9 } },
                { name: "Face", y: 0.18, crop: { x: 0.75, y: 0.1, width: 0.2, height: 0.2278 } },
            ].map((part) => ({
                ...part,
                id: part.name,
                kind: "video",
                file: "movie.mp4",
                source: "movie",
                startUs: 0,
                endUs: 20 * SECOND,
                x: 0.5,
                width: 1,
                opacity: 1,
                hidden: false,
                videoStartMs: 0,
                videoSound: false,
                loop: false,
            })),
        },
    });

const flat = (light: number, change = 0): Grey[] =>
    Array.from({ length: 80 }, (_, index) => ({
        atSec: index / LOOK.fps,
        light: new Uint8Array(LOOK.width * LOOK.height).fill(light + (index % 2) * change),
    }));

function evidence(change: Partial<Evidence> = {}): Evidence {
    const project = change.project ?? edit();
    return {
        clip: CLIP,
        project,
        proof: { movie: "/tmp/proof.mp4", part: { fromSec: 0, toSec: 20 }, project, renderSec: 0 },
        facts: null,
        proposals: [],
        pauses: [],
        lines: null,
        texts: drawnTexts(project),
        frames: flat(90, 4),
        sourceChange: Array.from({ length: 80 }, () => 4),
        ends: { start: [], end: [], stepSec: 1 / 30 },
        faces: [{ atSec: 0.5, box: { x: 0.3, y: 0.2, width: 0.4, height: 0.25 } }],
        levels: Array.from({ length: 80 }, () => -20),
        loudness: { lufs: -14, peakDb: -2 },
        exportEvens: false,
        lost: null,
        gone: [],
        ...change,
    };
}

const rules = (change: Partial<Evidence>) => findingsOf(evidence(change)).map((finding) => finding.rule);

it("a picture whose file was deleted is a finding that one press takes out", () => {
    const [layer] = missingLayers(
        applyOp(edit(), {
            op: "layerAdd",
            kind: "image",
            file: "/nowhere/logo.png",
            startUs: 3_000_000,
            endUs: 5_000_000,
        })
    );
    expect(findingsOf(evidence({ gone: [layer] })).find(({ rule }) => rule === "file-gone")).toMatchObject({
        playsSec: 3,
        sees: 'The file "logo.png" is not there, so the movie is made without it (it should be /nowhere/logo.png)',
        weight: "fix",
        repair: { ops: [{ op: "layerRemove", id: layer.id }] },
    });
});

it("a movie that lost parts is a finding at the second of the first one", () => {
    const what = "This file has a hole.";
    const lost = { say: what, what, holes: 1, missingSec: 2, atSec: 4, canLoad: true, whyNot: null };
    expect(rules({})).not.toContain("movie-lost");
    expect(findingsOf(evidence({ lost })).find(({ rule }) => rule === "movie-lost")).toMatchObject({
        playsSec: 4,
        sees: "This file has a hole.",
        weight: "fix",
    });
});

it("the cuts between two people that somebody chose are no restless picture", () => {
    const [shot] = stacked().layers?.media ?? [];
    const cutsEvery = (name: string) => {
        const media = Array.from({ length: 10 }, (_, index) => ({
            ...shot,
            id: `shot-${index}`,
            name: index % 2 === 0 ? name : `Other ${name.toLowerCase()}`,
            startUs: index * 2 * SECOND,
            endUs: (index + 1) * 2 * SECOND,
        }));
        const frames = Array.from({ length: 80 }, (_, index) => ({
            atSec: index / LOOK.fps,
            light: new Uint8Array(LOOK.width * LOOK.height).fill(Math.floor(index / LOOK.fps / 2) % 2 === 0 ? 60 : 140),
        }));
        return rules({ project: edit({ layers: { order: [], media } }), frames });
    };
    expect(cutsEvery("Insert")).toContain("restless");
    expect(cutsEvery("Person")).not.toContain("restless");
});

it("a cut with movement and no change of size is a jump, and a zoom at the cut answers it", () => {
    const pieces = edit().clips;
    const project = edit({
        clips: [
            { ...pieces[0], id: "one", fromUs: 0, toUs: 2 * SECOND },
            { ...pieces[0], id: "two", fromUs: 3 * SECOND, toUs: 5 * SECOND },
        ],
    });
    const frames = Array.from({ length: 16 }, (_, index) => ({
        atSec: index / LOOK.fps,
        light: new Uint8Array(LOOK.width * LOOK.height).fill(index < 8 ? 60 : 90),
    }));
    const found = findingsOf(evidence({ project, frames })).find(({ rule }) => rule === "jump-cut");

    expect(found?.repair?.ops).toEqual([expect.objectContaining({ op: "zoom", from: 3, to: 5, target: "canvas" })]);
    expect(rules({ project: edit(), frames })).not.toContain("jump-cut");
});

const facesAllAlong = Array.from({ length: 40 }, (_, index) => ({
    atSec: index / 2,
    box: { x: 0.3, y: 0.2, width: 0.4, height: 0.25 },
}));

const withText = (text: { y: number; size?: number; text?: string; style?: "plain" | "plate" }) => {
    const project = edit({
        texts: [
            {
                id: "t1",
                startUs: 2 * SECOND,
                endUs: 6 * SECOND,
                text: "look at this",
                x: 0.44,
                size: 0.06,
                style: "plate",
                ...text,
            },
        ],
    });
    return { project, texts: drawnTexts(project) };
};

describe("the two clocks", () => {
    it("a second of the clip keeps its number after a cut, and the result plays it earlier", () => {
        expect(playsAt(cutAtFive(), 10)).toBe(7);
        expect(clipSecondAt(cutAtFive(), 7)).toBe(10);
        expect(playsAt(cutAtFive(), 6)).toBeNull();
    });

    it("a range that is cut out says what plays instead", () => {
        expect(() => playedRange(cutAtFive(), { from: 5.5, to: 7 })).toThrow("The result keeps 0 to 5 s, 8 to 20 s");
        expect(playedRange(cutAtFive(), { from: 4, to: 9 }).toSec).toBeCloseTo(6);
    });

    it("spreads the pictures over the middle of equal pieces", () => {
        expect(spread({ fromSec: 0, toSec: 8 }, 4)).toEqual([1, 3, 5, 7]);
    });
});

it("a change is told in words, with the seconds where it shows", () => {
    const before = edit();
    const after = withText({ y: 0.2 }).project;
    expect(differenceOf(before, after)).toMatchObject({
        changes: ['new: text "look at this", 2 to 6 s'],
        where: { fromSec: 2, toSec: 6 },
        everywhere: false,
    });
    expect(differenceOf(before, before).changes).toEqual([]);
    expect(differenceOf(before, cutAtFive()).changes[0]).toContain(
        "0 to 5 s, 8 to 20 s (was 0 to 20 s), 17 s long (was 20 s)"
    );
});

it("reads the second out of a link to a recording", () => {
    expect(secondIn("https://www.youtube.com/watch?v=abc&t=4274s")).toBe(4274);
    expect(secondIn("https://www.twitch.tv/videos/1?t=1h11m14s")).toBe(4274);
    expect(secondIn("https://youtu.be/abc?t=90")).toBe(90);
    expect(secondIn("https://www.youtube.com/watch?v=abc")).toBeNull();
});

describe("the frame of a second", () => {
    it("is the same one for a time that rounding moved a little", () => {
        expect(seekOf(2.37 - 1.62)).toBe(seekOf(0.7499));
        expect(seekOf(0.7501)).toBe(seekOf(0.7499));
        expect(seekOf(0)).toBe(0);
        expect(seekOf(1)).toBeWithin(29 / 30, 1);
    });
});

describe("a look after a change draws only what changed", () => {
    const withoutTimes = (plan: ReturnType<typeof patchPlan>) =>
        plan?.map(({ from, fromSec, toSec }) => [from, Math.round(fromSec * 10) / 10, Math.round(toSec * 10) / 10]);

    it("a new text is drawn with room for its fades, and the rest comes from before", () => {
        expect(withoutTimes(patchPlan(edit(), withText({ y: 0.2 }).project))).toEqual([
            ["old", 0, 1.4],
            ["new", 1.4, 6.6],
            ["old", 6.6, 20],
        ]);
    });

    it("a cut needs no drawing at all, and a trim that goes back out draws what was not there", () => {
        expect(withoutTimes(patchPlan(edit(), cutAtFive()))).toEqual([
            ["old", 0, 5],
            ["old", 8, 20],
        ]);
        expect(withoutTimes(patchPlan(cutAtFive(), edit()))).toEqual([
            ["old", 0, 5],
            ["new", 5, 8],
            ["old", 5, 17],
        ]);
    });

    it("another speed is drawn, and a setting for the whole clip draws everything", () => {
        const slow = edit({
            clips: [
                { id: "c1", fromUs: 0, toUs: 5 * SECOND, speed: 1 },
                { id: "c2", fromUs: 5 * SECOND, toUs: 7 * SECOND, speed: 0.5 },
                { id: "c3", fromUs: 7 * SECOND, toUs: 20 * SECOND, speed: 1 },
            ],
        });
        expect(withoutTimes(patchPlan(edit(), slow))).toEqual([
            ["old", 0, 5],
            ["new", 5, 9],
            ["old", 7, 20],
        ]);
        expect(
            patchPlan(edit(), edit({ frame: { ...edit().frame, padding: 0.1 } as EditProject["frame"] }))
        ).toBeNull();
    });
});
describe("the editor's eye", () => {
    it("has nothing to say about a clip without a fault", () => {
        expect(rules({ faces: facesAllAlong, levels: Array.from({ length: 80 }, () => -20) })).toEqual([]);
    });

    it("a text on a face moves to the nearest free height", () => {
        const [finding] = findingsOf(evidence({ ...withText({ y: 0.38 }), faces: facesAllAlong }));
        expect(finding.rule).toBe("text-over-face");
        const op = finding.repair?.ops?.[0];
        expect(op?.op === "setText" && (op.y ?? 0)).toBeGreaterThan(0.45);
    });

    it("a text under the caption of an app, too small, or white on white is named", () => {
        expect(rules(withText({ y: 0.95 }))).toContain("text-outside");
        expect(rules(withText({ y: 0.6, size: 0.025 }))).toContain("text-small");
        expect(rules({ ...withText({ y: 0.6, style: "plain" }), frames: flat(235, 4) })).toContain("text-contrast");
        expect(contrastOf(255, 0)).toBeCloseTo(21);
    });

    it("finds a donation line that the crop cuts, and lets a line alone that is whole or gone", () => {
        const line = (x: number, text: string): Fact => ({
            kind: "screen-text",
            atSec: 1,
            toSec: 18,
            readings: 17,
            box: { x, y: 0.05, width: 0.2, height: 0.03 },
            text,
        });
        const facts = (fact: Fact) => ({
            version: 1 as const,
            movie: "m",
            durationSec: 20,
            sensors: [],
            facts: [fact],
        });
        const project = stacked();
        const seen = (x: number) =>
            findingsOf(evidence({ project, facts: facts(line(x, "Top donation: alice 300")) })).filter(
                ({ rule }) => rule === "text-cut"
            );
        expect(seen(0.1)[0].sees).toContain("50% of it shows");
        expect(seen(0.1)[0].repair?.ops?.[0].op).toBe("redact");
        expect(seen(0.3)).toEqual([]);
        expect(seen(0)).toEqual([]);
        // Two sightings get a blur each, and what stands between them stays sharp.
        const early = { ...line(0.1, "Top donation: alice 300"), toSec: 3 };
        const late = { ...early, atSec: 12, toSec: 14 };
        const apart = findingsOf(evidence({ project, facts: { ...facts(early), facts: [early, late] } })).find(
            ({ rule }) => rule === "text-cut"
        );
        const blurs = (apart?.repair?.ops ?? []).flatMap((op) => (op.op === "redact" ? [[op.from, op.to]] : []));
        expect(blurs).toHaveLength(2);
        expect(Number(blurs[0]?.[1])).toBeLessThan(6);
        expect(Number(blurs[1]?.[0])).toBeGreaterThan(10);
        // The viewer sees the line for as long as the result shows it: half as long at double speed.
        const fast = { ...project, clips: [{ id: "c1", fromUs: 0, toUs: 20 * SECOND, speed: 2 }] };
        const twice = [line(0.1, "Top donation: alice 300"), line(0.1, "Top donation: alice 300")];
        const sees = (more: Partial<Evidence>) =>
            findingsOf(evidence(more)).find(({ rule }) => rule === "text-cut")?.sees;
        expect(sees({ project, facts: { ...facts(twice[0]), facts: twice } })).toContain("for 18 s");
        expect(sees({ project: fast, facts: facts(twice[0]) })).toContain("for 9 s");
        const blurred = { id: "r1", startUs: 0, endUs: 20 * SECOND, x: 0.09, y: 0.04, width: 0.22, height: 0.05 };
        const hidden = editProjectSchema.parse({ ...project, redactions: [{ ...blurred, style: "blur" }] });
        expect(rules({ project: hidden, facts: facts(line(0.1, "Top donation: alice 300")) })).not.toContain(
            "text-cut"
        );
    });

    it("tells subtitles, which change, from a bar with a donation at the same height", () => {
        const low = (atSec: number, toSec: number, text: string): Fact => ({
            kind: "screen-text",
            atSec,
            toSec,
            readings: 3,
            box: { x: 0.1, y: text.includes("300") ? 0.85 : 0.8, width: 0.2, height: 0.03 },
            text,
        });
        const facts = {
            version: 1 as const,
            movie: "m",
            durationSec: 20,
            sensors: [],
            facts: [low(1, 18, "Top donation: alice 300"), low(2, 4, "wait for me"), low(5, 8, "I am coming")],
        };
        const found = findingsOf(evidence({ project: stacked(), facts })).filter(({ rule }) => rule === "text-cut");
        expect(found.map(({ sees }) => sees.split(":")[0]).sort()).toEqual([
            "A line of the stream is cut off at the side",
            "The subtitles in the picture are cut off at the side",
        ]);
    });

    it("names a black part, a dark one and a frozen one", () => {
        const frames = flat(90, 4).map((frame) =>
            frame.atSec >= 5 && frame.atSec < 7 ? { ...frame, light: new Uint8Array(frame.light.length) } : frame
        );
        expect(rules({ frames })).toContain("black");
        expect(rules({ frames: flat(12, 4) })).toContain("dark");
        expect(rules({ frames: flat(90) })).toContain("frozen");
    });

    it("a sound that is too quiet gets a repair, and a long silence is cut", () => {
        const found = findingsOf(
            evidence({
                loudness: { lufs: -24, peakDb: -9 },
                levels: Array.from({ length: 80 }, (_, index) => (index >= 40 && index < 60 ? -80 : -20)),
            })
        );
        const quiet = found.find(({ rule }) => rule === "too-quiet");
        expect(quiet?.repair).toEqual({
            say: "makes it as loud as it can be without distortion, about -18 LUFS",
            ops: [{ op: "volume", volume: 2 }],
        });
        const [peaks] = findingsOf(evidence({ loudness: { lufs: -21, peakDb: -4 } }));
        expect(peaks.repair).toEqual({
            say: "makes it as loud as it can be without distortion, about -18 LUFS",
            ops: [{ op: "volume", volume: 1.41 }],
        });
        expect(rules({ loudness: { lufs: -17.2, peakDb: -1 } })).not.toContain("too-quiet");
        expect(rules({ loudness: { lufs: -19.9, peakDb: -0.4 } })).not.toContain("too-quiet");
        const [loud] = findingsOf(evidence({ loudness: { lufs: -8, peakDb: 0 } }));
        expect(loud.repair).toEqual({ say: "brings it to -14 LUFS", ops: [{ op: "volume", volume: 0.5 }] });
        expect(found.find(({ rule }) => rule === "silence")?.repair?.ops).toEqual([
            { op: "cut", from: 10.25, to: 14.74 },
        ]);
    });

    it("the loudness that the export makes by itself is no finding, only what it cannot repair", () => {
        const heard = (lufs: number, peakDb: number, volume = 1) => {
            const project = edit();
            const audio = { ...project.audio, volume };
            return findingsOf(
                evidence({ project: { ...project, audio }, loudness: { lufs, peakDb }, exportEvens: true })
            );
        };
        expect([heard(-20.7, -0.2), heard(-9, 0)]).toEqual([[], []]);
        expect(heard(-31, -14)).toMatchObject([{ rule: "too-quiet", weight: "fix" }]);
        expect(heard(-16, 0, 2)[0].repair?.ops).toEqual([{ op: "volume", volume: 1 }]);
        expect(rules({ loudness: { lufs: -20.7, peakDb: -0.2 } })).toContain("too-quiet");
        const [quiet] = findingsOf(evidence({ loudness: { lufs: -20.7, peakDb: -0.2 } }));
        expect(quiet.repair).toBeUndefined();
    });

    it("names a long pause of the game while it plays, and not one that is cut away", () => {
        const pauses = [{ fromSec: 5.5, toSec: 7.5 }];
        const [paused] = findingsOf(evidence({ pauses }));
        expect(paused).toMatchObject({ rule: "game-paused", sees: "The game is on pause for 2.0 s, from 5.5 on" });
        expect(paused.advice).toContain('layout("camera-wide", { at: 6.5 })');
        expect(rules({ pauses, project: cutAtFive() })).not.toContain("game-paused");
    });

    it("says when nobody reacts, and when the clip goes on long after the last reaction", () => {
        const facts = (...list: Fact[]) => ({
            version: 1 as const,
            movie: "m",
            durationSec: 20,
            sensors: [],
            facts: list,
        });
        const laugh = (fromSec: number): Fact => ({
            kind: "sound",
            label: "laugh",
            fromSec,
            toSec: fromSec + 2,
            score: 0.9,
        });
        expect(rules({ facts: facts() })).toContain("no-peak");
        expect(rules({ facts: facts(laugh(4)) })).toContain("long-end");
        // A trim took the end of the laugh at 4 to 6 s; its start still plays.
        expect(rules({ facts: facts(laugh(4)), project: cutAtFive() })).not.toContain("no-peak");
        const good = rules({ facts: facts(laugh(4), laugh(16)) });
        expect(good).not.toContain("long-end");
        expect(good).not.toContain("no-peak");
    });

    it("passes on what the director warns about", () => {
        const warning = proposalSchema.parse({
            id: "cut-warning-19",
            effect: "cut-warning",
            atSec: 19,
            toSec: 20,
            size: "small",
            reason: "The clip ends inside a sentence",
            score: 1,
            ops: [],
            state: "proposed",
        });
        expect(findingsOf(evidence({ proposals: [warning] }))[0]).toMatchObject({ rule: "cut-warning", weight: "fix" });
    });
});

it("a strip of another window ends at a straight line; a picture without one has none", () => {
    const size = LOOK.width * LOOK.height;
    const cells = { left: 0, top: 100, right: LOOK.width, bottom: LOOK.height };
    const mean = new Float32Array(size).map((_, index) => (index % LOOK.width < 30 ? 40 : 90));
    expect(stripAt({ mean, spread: new Float32Array(size) }, cells, "left")).toBeCloseTo(30 / LOOK.width, 1);
    expect(stripAt({ mean, spread: new Float32Array(size) }, cells, "right")).toBe(0);
    // A bar that is blurred moves with its picture.
    expect(stripAt({ mean, spread: new Float32Array(size).fill(20) }, cells, "left")).toBeGreaterThan(0.1);
});

it("a crop moves off a strip when there is room, and else gets narrower in its own shape", () => {
    const crop = { x: 0.2, y: 0, width: 0.4, height: 0.8 };
    const moved = cropWithout(crop, "left", 0.1, []);
    expect([moved.x, moved.width].map((value) => Math.round(value * 1000) / 1000)).toEqual([0.246, 0.4]);
    const narrow = cropWithout(crop, "left", 0.1, [{ x: 0.62, y: 0.1, width: 0.2, height: 0.2 }]);
    expect(narrow.width / narrow.height).toBeCloseTo(crop.width / crop.height);
    expect(narrow.x + narrow.width).toBeCloseTo(0.6);
});
it("knows which parts of the stream the finished picture shows", () => {
    const views = viewsAt(stacked(), 3);
    expect(views.map((view) => view.name)).toEqual(["picture", "Game", "Face"]);
    expect(shownIn(views, { x: 0.8, y: 0.15, width: 0.1, height: 0.1 }).map(({ view }) => view.name)).toEqual(["Face"]);
});

it("a box whose middle is covered still shows above it", () => {
    const whole = { x: 0, y: 0, width: 1, height: 1 };
    const views = [
        { name: "picture", shows: whole, stands: whole },
        { name: "Band", shows: whole, stands: { x: 0, y: 0.48, width: 1, height: 0.52 } },
    ];
    const box = { x: 0.2, y: 0.4, width: 0.2, height: 0.2 };
    const [picture] = shownIn(views, box).filter(({ view }) => view.name === "picture");
    expect(picture).toMatchObject({ across: 1, down: expect.closeTo(0.4, 1) });
});

it("counts the publications of each channel as a look at each channel would", () => {
    const sent = ["a", "b", "a", "a"].map((channelId) => ({ channelId }));
    const counts = publishedByChannel(sent);

    for (const id of ["a", "b", "c"]) {
        expect(counts.get(id) ?? 0).toBe(sent.filter((item) => item.channelId === id).length);
    }
});

it("finds the loud seconds as a comparison of each with every louder one would", () => {
    const samples = Array.from({ length: 400 }, (_, index) => ({ sec: index / 4, db: ((index * 37) % 101) - 60 }));
    const slow = [...samples]
        .sort((a, b) => b.db - a.db)
        .filter(({ sec }, at, sorted) => !sorted.slice(0, at).some((other) => Math.abs(other.sec - sec) < 2))
        .slice(0, 3)
        .map(({ sec }) => sec);

    expect(loudestSeconds(samples)).toEqual(slow);
});

it("the help of the operations names only operations that the editor has", () => {
    expect(unknownOps()).toEqual([]);
    expect(opsHelp("text")).toContain("Example:");
    expect(() => opsHelp("tex")).toThrow("Near it: text");
});

it("the words of a row of the sound report are those of a full search, in the order they came", () => {
    const words = [5, 1, 9.5, 5, 0, 4.99, 12, 10].map((fromSec, at) => ({ fromSec, text: `w${at}` }));
    const between = saidBetween(words);

    for (const [from, to] of [
        [0, 5],
        [5, 10],
        [10, 15],
        [15, 20],
    ]) {
        const slow = words.filter((word) => word.fromSec >= from && word.fromSec < to).map(({ text }) => text);
        expect(between(from, to)).toEqual(slow);
    }
});

it("a strip has as many columns as stay readable, and long words end in dots", () => {
    expect([columnsFor(6), columnsFor(12), columnsFor(24)]).toEqual([6, 6, 8]);
    const pen = { measureText: (text: string) => ({ width: text.length * 10 }) };
    expect(wrapped(pen, "one two three four", 70, 2)).toEqual(["one two", "three …"]);
});

it("sound shows as bars, and only long silences are quiet parts", () => {
    expect(barsOf([-60, -25, 0])).toBe("▁▅█");
    expect(quietParts([-20, -80, -80, -80, -80, -80, -80, -80, -20, -80], 0.25)).toEqual([{ from: 0.25, to: 2 }]);
});

describe("a name that a method does not know", () => {
    const methods = [...AREAS.flatMap((area) => area.methods), ...clipMethods, ...effectMethods];

    it.each(methods.map((method) => [method.name, method] as const))("%s refuses it", (_name, method) => {
        const issues = method.params.safeParse({ dyr: true }).error?.issues ?? [];
        expect(issues.map((issue) => issue.code)).toContain("unrecognized_keys");
    });
});

describe("the doors for an agent", () => {
    const quiet = { show: async () => undefined, say: () => undefined };
    const readAt = (target: unknown, name: string) =>
        name.split(".").reduce<unknown>((value, key) => Reflect.get(Object(value), key), target);

    it("every described method has its function, and every function is described", () => {
        const calls = clipsCalls(quiet);
        expect(clipsApi.methods.filter(({ name }) => typeof readAt(calls, name) !== "function")).toEqual([]);

        for (const area of AREAS) {
            expect(Object.keys(area.calls(quiet)).sort()).toEqual(area.methods.map(({ name }) => name).sort());
        }

        saveClip(CLIP);
        const handle = clipHandle(CLIP.id, quiet);
        expect(clipMethods.filter(({ name }) => typeof readAt(handle, name) !== "function")).toEqual([]);
        const described = new Set(clipMethods.map(({ name }) => name.split(".")[0]));
        expect(Object.keys(handle).filter((name) => name !== "id" && !described.has(name))).toEqual([]);
        const effect = Object.keys(handle.effect("punch-in")).filter((name) => name !== "id");
        expect(effect.sort()).toEqual(effectMethods.map(({ name }) => name).sort());
    });

    it("the plan of the posts is by day, and a wrong day is refused", async () => {
        const { entries } = toolGroup();
        const plan = entries.clips_publishing.handler({ method: "plan", params: { from: "2026-12-28" } });
        expect(await plan).toBe('{"stopped":false,"days":[]}');
        await expect(
            entries.clips_publishing.handler({ method: "plan", params: { from: "tomorrow" } })
        ).rejects.toThrow("a day as 2026-12-28");
    });

    it("the numbers of clips that share words are the ones that pick them", () => {
        for (const id of ["x-first", "y-second", "z-third"]) {
            const title = id === "x-first" ? "Something else" : "The same words";
            saveClip({ ...CLIP, id, title });
        }

        let message = "";

        try {
            clipIdOf("same words");
        } catch (error) {
            message = error instanceof Error ? error.message : "";
        }

        const shown = [...message.matchAll(/^(\d+)\. .*: (\S+)$/gmu)];
        expect(shown.map(([, n]) => n)).toEqual(["1", "2"]);
        expect(shown.map(([, n, id]) => clipIdOf("same words", Number(n)) === id)).toEqual([true, true]);
    });

    it("a blank name picks no clip, also when there is only one that it could mean", () => {
        saveClip({ ...CLIP, id: "x-first", title: "Something else" });

        expect(() => clipIdOf("   ")).toThrow("Name the clip");
    });

    it("the command of a preview posts what was shown, with every choice in it", () => {
        const shown = {
            channel: "my-clips",
            platform: "youtube",
            caption: "It's gone",
            at: "2026-12-29 18:00",
        } as const;
        expect(postCommand("streamer-a-1", { ...shown, choices: { audience: "everyone" }, byHand: true })).toBe(
            `tools clips post streamer-a-1 --channel my-clips --to youtube --by manual --caption 'It'\\''s gone' --at '2026-12-29 18:00' --set youtube.audience=everyone`
        );
    });

    it("a video from a script says what is wrong, refuses an old script, and shows its shots before there is a voice", async () => {
        const { entries } = toolGroup();
        const studio = async (method: string, params: Record<string, unknown>) =>
            String(await entries.clips_studio.handler({ method, params }));
        const see = { from: "drawing", drawing: "counter", values: { to: 500, unit: "t" } };
        const shots = [{ id: "a", fromWord: 0, see }];
        const scenes = [
            { id: "s1", say: "It weighs 500 tonnes.", claims: [], shots },
            { id: "s2", say: "Look up.", claims: [], shots },
        ];
        const { id, revision } = SafeJSON.parse(await studio("new", { question: "Why?", options: { id: "why" } }));
        const change = { video: id, revision, change: { scenes } };
        const { faults, needs } = SafeJSON.parse(await studio("set", change));
        expect(faults).toEqual([expect.objectContaining({ scene: "s1", why: expect.stringContaining("500") })]);
        expect(needs).toEqual([
            expect.objectContaining({ scene: "s1", part: "voice", state: "write-as-spoken" }),
            expect.objectContaining({ scene: "s2", part: "voice", state: "to-make" }),
        ]);
        await expect(studio("set", change)).rejects.toThrow("at revision 2 now");
        const { path, shots: seen } = SafeJSON.parse(await studio("look", { video: id }));
        expect([existsSync(path), seen]).toEqual([true, ["s1/a", "s2/a"]]);
        expect(await studio("drawings", { id: "ruler" })).toContain("properties");
        // A yes, the limit and the answer to an unsure order belong to a person.
        const doors = studioArea.methods.map(({ name }) => name);
        expect(doors.filter((name) => ["yes", "verdict", "limit", "settle"].includes(name))).toEqual([]);
    });

    it("an agent does not change which licences a kind of video takes, or whether pictures are made for it", async () => {
        const { entries } = toolGroup();

        for (const rule of [{ madePictures: "allowed" }, { licences: ["own"] }]) {
            const change = { from: "science", title: "Loose", ...rule };
            await expect(entries.clips_studio.handler({ method: "series", params: { change } })).rejects.toThrow(
                "a rule that only the person sets"
            );
        }

        expect(listSeries().map(({ id }) => id)).not.toContain("loose");
    });

    it("the MCP group has the same methods, checks their parameters, and points to the right tool", async () => {
        const { entries } = toolGroup();
        expect(Object.keys(entries).sort()).toEqual(
            [
                ...[
                    "browse",
                    "change",
                    "channels",
                    "compilations",
                    "effect",
                    "list",
                    "look",
                    "moments",
                    "prepare",
                    "publishing",
                    "read",
                    "said",
                    "start",
                    "studio",
                    "work",
                ],
            ].map((name) => `clips_${name}`)
        );
        const call = (tool: string, args: Record<string, unknown>) => entries[tool].handler(args);
        const added = await call("clips_channels", {
            method: "add",
            params: {
                id: "my-clips",
                options: { name: "My clips", accounts: { tiktok: "https://www.tiktok.com/@my-clips" } },
            },
        });
        expect(added).toContain('"takes":"clips of anybody"');
        expect(await call("clips_channels", { method: "list" })).toContain("https://www.tiktok.com/@my-clips");
        await expect(call("clips_look", { clip: "a-clip", method: "trim" })).rejects.toThrow("in the other tool");
        await expect(call("clips_look", { clip: "a-clip", method: "still" })).rejects.toThrow("Expected still(at");
        await expect(call("clips_look", { clip: "nobody", method: "info" })).rejects.toThrow("A long night");
    });
});

describe("two texts over one text of the stream", () => {
    const line: Fact = {
        kind: "screen-text",
        atSec: 1,
        toSec: 18,
        readings: 17,
        box: { x: 0.1, y: 0.3, width: 0.8, height: 0.2 },
        text: "Top donation: alice 300",
    };
    const facts = { version: 1 as const, movie: "m", durationSec: 20, sensors: [], facts: [line] };
    const text = (id: string, y: number) => ({
        id,
        startUs: 2 * SECOND,
        endUs: 6 * SECOND,
        text: "look at this",
        x: 0.5,
        y,
        size: 0.06,
        style: "plate" as const,
    });

    it("moves each of them, not only the first", () => {
        const [first, second] = [text("t1", 0.4), text("t2", 0.48)];
        const both = edit({ texts: editProjectSchema.parse({ ...edit(), texts: [first, second] }).texts });
        const found = textOverText(evidence({ project: both, texts: drawnTexts(both), facts, faces: [] }));
        const ids = found.flatMap(({ repair }) => repair?.ops ?? []).map((op) => (op.op === "setText" ? op.id : ""));
        expect(ids.sort()).toEqual(["t1", "t2"]);
    });

    it("counts only the time in which both show", () => {
        const texts = editProjectSchema.parse({ ...edit(), texts: [text("t1", 0.4)] }).texts;
        const found = (fact: Fact, project = edit({ texts })) =>
            textOverText(
                evidence({ project, texts: drawnTexts(project), facts: { ...facts, facts: [fact] }, faces: [] })
            );
        const short = { ...line, atSec: 5, toSec: 5 };
        expect(found(short)[0]?.sees).toContain("for 1 s");
        // What the cut took away is not seen: the text shows from 2 to 6 s, the line only before 2.5 s of it.
        expect(found({ ...line, atSec: 1, toSec: 1.5 })).toEqual([]);
    });
});

describe("what counts is what plays", () => {
    it("names the seconds of each piece between two seconds of the result", () => {
        expect(clipStretches(cutAtFive(), 3, 7)).toEqual([
            { from: 3, to: 5 },
            { from: 8, to: 10 },
        ]);
        expect(clipStretches(edit(), 3, 7)).toEqual([{ from: 3, to: 7 }]);
    });

    it("takes a slowed part as long as it plays", () => {
        const slowed = edit({
            clips: [
                { id: "c1", fromUs: 0, toUs: 10 * SECOND, speed: 1 },
                { id: "c2", fromUs: 10 * SECOND, toUs: 12 * SECOND, speed: 0.1 },
            ],
        });
        expect(isWholeClip({ atSec: 0, toSec: 10 }, slowed)).toBe(false);
        expect(isWholeClip({ atSec: 2, toSec: 12 }, slowed)).toBe(true);
    });
});

describe("how long music plays", () => {
    it("counts a slowed part as long as it plays", () => {
        const music: Fact = { kind: "sound", fromSec: 0, toSec: 20, label: "music", score: 1 };
        const facts = { version: 1 as const, movie: "m", durationSec: 20, sensors: [], facts: [music] };
        const project = edit({ clips: [{ id: "c1", fromUs: 0, toUs: 10 * SECOND, speed: 0.5 }] });
        expect(musicSec({ facts, project })).toBe(20);
    });
});
