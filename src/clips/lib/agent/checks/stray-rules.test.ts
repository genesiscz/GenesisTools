import { describe, expect, it } from "bun:test";
import { applyOp, type EditProject, wholeProject } from "@genesiscz/utils/recording-editor/project";
import { proposalSchema } from "../../proposals";
import { keptText } from "../clock";
import { stretchFor } from "../layouts";
import { onAt, timeOf } from "../on-screen";
import { changeOf, drawnTexts, type Evidence, type Grey, SOURCE_LOOK } from "./evidence";
import { strayEnds, textAgain } from "./stray-rules";
import { textReadable } from "./text-rules";

type Point = (x: number, y: number) => number;
const { width, height } = SOURCE_LOOK;
const frames = (...pictures: Point[]): Grey[] =>
    pictures.map((picture, frame) => ({
        atSec: frame / 30,
        light: Uint8Array.from({ length: width * height }, (_, index) =>
            picture(index % width, Math.floor(index / width))
        ),
    }));
/** A street with houses, seen by a camera that has moved by so many points. */
const street =
    (moved: number): Point =>
    (x, y) =>
        (y > 50 ? 60 : 190) + 50 * Math.sin((x + moved) / 14);
/** A bright menu on the left and nothing on the right. */
const menu: Point = (x) => (x < 60 ? 230 : 15);
const ride = [0, 2, 4, 6, 8, 10, 12, 14].map(street);
const whole = (): EditProject =>
    wholeProject({ video: "/tmp/movie.mp4", durationUs: 20_000_000, width: 1920, height: 1080 });
const ends = (start: Grey[], end: Grey[]) => ({ start, end, stepSec: 1 / 30 });

/** 3 to 5 s once more at half speed, after 6 s: they play from 6 to 10 s of the result. */
const REPLAY = proposalSchema.parse({
    id: "instant-replay-60",
    effect: "instant-replay",
    atSec: 6,
    toSec: 10,
    size: "large",
    reason: "the crash",
    score: 0.8,
    state: "accepted",
    ops: [{ op: "speed", from: 3, to: 5, factor: 0.5, replayAt: 6 }],
});
const replayed = () => REPLAY.ops.reduce((project, op) => applyOp(project, op), whole());

describe("frames of another scene at the ends", () => {
    it("names them and cuts them off, also at the start", () => {
        const [end] = strayEnds({ project: whole(), ends: ends(frames(...ride), frames(...ride, menu, menu)) });
        expect(end).toMatchObject({ rule: "stray", weight: "fix" });
        expect(end.sees).toContain("The last 0.07 s");
        expect(end.repair?.ops).toEqual([{ op: "cut", from: 19.9, to: 20 }]);
        const [start] = strayEnds({ project: whole(), ends: ends(frames(menu, menu, ...ride), frames(...ride)) });
        expect(start.repair?.ops).toEqual([{ op: "cut", from: 0, to: 0.067 }]);
    });

    it("a camera that swings round, and a flash that goes back to the scene, are none", () => {
        const still = Array.from({ length: 8 }, () => street(0));
        const swing = frames(...[40, 32, 24, 16, 8].map(street), ...still);
        const flash = frames(...ride, menu, ...still);
        expect(changeOf(swing[0].light, swing[1].light)).toBeGreaterThan(15);
        expect(strayEnds({ project: whole(), ends: ends(swing, flash) })).toEqual([]);
        expect(strayEnds({ project: whole(), ends: ends([], []) })).toEqual([]);
    });
});

describe("seconds that come again", () => {
    it("the replay is named where it plays, and not at the second behind which it stands", () => {
        const project = replayed();
        const on = (plays: number) => onAt({ project, proposals: [REPLAY], plays });
        expect([on(4), on(7), on(9), on(12)]).toEqual([[], ["Instant replay"], ["Instant replay"], []]);
        expect(timeOf(REPLAY, project)).toBe("shows 3 to 5 s once more, at 6 to 10 s of the result");
        expect(onAt({ project, proposals: [], plays: 7 })).toEqual(["0.5x speed"]);
    });

    it("a text under a replay stands there twice, and ends before it when it can be read until then", () => {
        const at = (from: number, to: number) => {
            const project = applyOp(replayed(), { op: "text", from, to, text: "Just a ride" });
            return textAgain({ project, proposals: [REPLAY], texts: drawnTexts(project) });
        };
        expect(at(0, 2.5)).toEqual([]);
        expect(at(1, 4)[0]).toMatchObject({ rule: "text-again", repair: { ops: [{ op: "retime", to: 3 }] } });
        expect(at(2.5, 4)[0].advice).toContain("seconds that the replay does not show");
    });

    it("says a frame that stands still in words", () => {
        const project = applyOp(whole(), { op: "speed", from: 4, to: 4.02, factor: 0.02 });
        expect(keptText(project)).toBe("0 to 4 s, 4 s stands still for 1 s, 4.02 to 20 s");
    });
});

describe("a text that nobody wrote", () => {
    it("is to be repaired, and one with words of its own is not", () => {
        const rules = (text: string) => {
            const project = applyOp(whole(), { op: "text", from: 1, to: 5, text, size: 0.06, x: 0.5, y: 0.5 });
            return textReadable({ project, texts: drawnTexts(project), lines: [] } as unknown as Evidence).map(
                ({ rule }) => rule
            );
        };
        expect(rules("Name\nWho it is")).toContain("text-starter");
        expect(rules("Alice\nA guest")).not.toContain("text-starter");
    });

    it("is named also when it begins inside a cut and shows after it", () => {
        const op = { op: "text", from: 1.5, to: 5, text: "Name\nWho it is", size: 0.06, x: 0.5, y: 0.5 } as const;
        const project = applyOp(applyOp(whole(), op), { op: "cut", from: 1, to: 2 });
        const found = textReadable({ project, texts: drawnTexts(project), lines: [] } as unknown as Evidence);

        expect(found.map(({ rule }) => rule)).toContain("text-starter");
    });
});

describe("what a cut leaves of an effect", () => {
    it("counts a short piece between two seconds", () => {
        const project = {
            ...whole(),
            clips: [
                { id: "a", fromUs: 0, toUs: 3_000_000, speed: 1 },
                { id: "b", fromUs: 3_100_000, toUs: 3_300_000, speed: 1 },
                { id: "c", fromUs: 10_000_000, toUs: 20_000_000, speed: 1 },
            ],
        };
        const item = proposalSchema.parse({ ...REPLAY, id: "x", effect: "punch-in", atSec: 3.05, toSec: 3.4, ops: [] });
        expect(timeOf(item, project)).toBe("3.05 to 3.4 s");
        expect(timeOf({ ...item, atSec: 5, toSec: 9 }, project)).toBeNull();
    });
});

describe("the stretch at a second", () => {
    it("is the last one only at the very end, never for a second that no stretch has", () => {
        const stretches = [
            { fromSec: 0, toSec: 10 },
            { fromSec: 12, toSec: 20 },
        ];
        expect([stretchFor(stretches, 12), stretchFor(stretches, 20)]).toEqual([stretches[1], stretches[1]]);
        expect([stretchFor(stretches, 11), stretchFor(stretches, 40)]).toEqual([undefined, undefined]);
    });
});
