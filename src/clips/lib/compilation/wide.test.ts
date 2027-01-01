import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import {
    type EditProject,
    projectPathFor,
    readProject,
    textNoteSchema,
    wholeProject,
    writeProject,
} from "@genesiscz/utils/recording-editor/project";
import { UPRIGHT_ONLY } from "../clip-format";
import { EFFECTS } from "../director";
import { punchIn } from "../effects/punch-in";
import { explain } from "../explain";
import type { Box, Fact } from "../facts";
import { OWNERS_LOOK } from "../look";
import { factsPathFor } from "../paths";
import { looksOf, textBox } from "../place-text";
import { inItsShape, previewLook } from "../preview";
import { readProposals } from "../proposals";
import { partsOf } from "../scenes/arrange";
import { changeScenes } from "../scenes/change";
import { scenesFor } from "../scenes/for-format";
import { layoutRow, layoutsFor } from "../scenes/layouts";
import { shownLayouts, shownScenes } from "../scenes/shown";
import { sceneSpans } from "../scenes/spans";
import { LEAST_SEC } from "../scenes/wide-input";
import { planWide } from "../scenes/wide-plan";
import { setStage } from "../stage";
import { CASES } from "../test-cases";
import { contextWith, factsWith, HEAD, heads, SOURCE, WEBCAM } from "../test-facts";
import { laugh, motion, scene, WIDE, wideClip, words } from "./__fixtures__/wide-clip";
import { faceNow, faceState } from "./face-now";
import { inFace, stepFace } from "./face-steps";

const canvas = WIDE.full;
const banner: Box = { x: 0, y: 0.91, width: 1, height: 0.09 };

function planOf(facts: Fact[], more: Partial<Parameters<typeof planWide>[0]> = {}) {
    const file = factsWith(facts);
    const scenes = sceneSpans({ facts: file, frame: { source: SOURCE, canvas, best: null } });
    const kept = [{ fromSec: 0, toSec: 30 }];
    return planWide({ facts: file, source: SOURCE, canvas, scenes, kept, may: () => true, ...more });
}
const shape = (spans: ReturnType<typeof planOf>) =>
    spans.map(({ layout, fromSec, toSec }) => [layout, Math.round(fromSec), Math.round(toSec)]);

describe("the plan of a wide picture", () => {
    test("shows the game without the window and the frames, and only his face while a menu stands there", () => {
        const plan = planOf([
            scene(0, 14, { ended: "scene-changed" }),
            scene(14, 30),
            { kind: "still", fromSec: 0, toSec: 30, box: banner },
            ...heads(0, 30, () => HEAD),
            ...motion(0, 14, "20"),
            ...motion(14, 30, "00"),
        ]);
        expect(shape(plan)).toEqual([
            ["game-corner", 0, 14],
            ["face-fills", 14, 30],
        ]);
        const [game, face] = partsOf(plan[0]);
        expect(game.source.x + game.source.width).toBeLessThanOrEqual(WEBCAM.x);
        expect(game.source.y + game.source.height).toBeLessThanOrEqual(banner.y);
        expect(face.canvas.width).toBeCloseTo(0.29);
        // Who plays stands to the right of the middle now, so the window goes to the other side.
        expect(face.canvas.x).toBeLessThan(0.1);
        expect(partsOf(plan[1])).toHaveLength(1);
    });

    test("his face gets large where he laughs, from the end of a sentence to the end of another one", () => {
        const facts = [scene(0, 30), ...heads(0, 30, () => HEAD), ...motion(0, 30, "20"), ...words, laugh(10, 16)];
        const plan = planOf(facts);
        expect(plan.map(({ layout }) => layout)).toEqual(["game-corner", "face-beside", "game-corner"]);
        expect(plan[1].fromSec).toBeCloseTo(10.2);
        expect(plan[1].toSec).toBeCloseTo(15.88);
        const [game, face] = partsOf(plan[1]);
        // His window stands on the right of the stream, so he does too.
        expect([game.part, face.part]).toEqual(["game", "camera"]);
        expect(game.canvas.width + face.canvas.width).toBeCloseTo(1);
        // The game stands at the same place before and after.
        expect(partsOf(plan[0])).toEqual(partsOf(plan[2]));
        expect(shape(planOf(facts, { wishes: { faces: false, corner: 0.3 } }))).toEqual([["game-corner", 0, 30]]);
    });

    test("never shows a chair: while he is away the picture stays on the game", () => {
        const plan = planOf([
            scene(0, 30),
            ...heads(0, 10, () => HEAD),
            ...heads(20, 30, () => HEAD),
            ...motion(0, 10, "20"),
            ...motion(10, 30, "00"),
            laugh(10, 20),
        ]);
        expect(shape(plan)).toEqual([
            ["game-corner", 0, 20],
            ["face-fills", 20, 30],
        ]);
    });

    test("two people in one camera are never cut to one, and both show in a quiet moment", () => {
        const other: Box = { ...HEAD, x: 0.92 };
        const both = heads(0, 30, () => ({ ...HEAD, x: 0.76 })).concat(heads(0, 30, () => other));
        const game = [scene(0, 30), ...both, ...words, laugh(10, 16)];
        const loud = planOf([...game, ...motion(0, 30, "20")]);
        expect(loud.map(({ layout }) => layout)).toEqual(["game-corner"]);
        const quiet = planOf([...game, ...motion(0, 10, "20"), ...motion(10, 16, "05"), ...motion(16, 30, "20")]);
        expect(quiet.map(({ layout }) => layout)).toEqual(["game-corner", "face-fills", "game-corner"]);
    });

    test("who stands in front of the game without a window shows once", () => {
        const low: Box = { x: 0.7, y: 0.66, width: 0.26, height: 0.34 };
        const head: Box = { x: 0.8, y: 0.72, width: 0.05, height: 0.1 };
        const plan = planOf([
            scene(0, 30, { camera: low, cutOut: true }),
            ...heads(0, 30, () => head),
            ...motion(0, 30, "20"),
            ...words,
            laugh(10, 16),
        ]);
        expect(plan.map(({ layout }) => layout)).toEqual(["as-streamed", "face-beside", "as-streamed"]);
        const [game] = partsOf(plan[1]);
        expect(game.source.x + game.source.width).toBeLessThanOrEqual(head.x + 0.01);
    });

    test("a board of the game is whole beside his face, and a banner goes out where it takes nothing with it", () => {
        const text = (words: string, y: number, x = 0.28): Fact => ({
            ...{ kind: "screen-text", atSec: 10, toSec: 16, readings: 7, text: words },
            box: { x, y, width: 0.17, height: 0.04 },
        });
        const low: Box = { x: 0.7, y: 0.66, width: 0.26, height: 0.34 };
        const head: Box = { x: 0.8, y: 0.72, width: 0.05, height: 0.1 };
        const board = [
            text("Target", 0.1),
            text("Your recording", 0.36),
            text("My take", 0.78),
            text("Next", 0.8, 0.5),
        ];
        const [, beside] = planOf([
            scene(0, 30, { camera: low, cutOut: true }),
            ...heads(0, 30, () => head),
            ...motion(0, 30, "20"),
            ...words,
            ...board,
        ]);
        expect(beside.layout).toBe("face-beside");
        const [{ source: game }] = partsOf(beside);
        // The words say where it begins. It stands in the middle, so it ends as far to the right.
        expect(game.x).toBeLessThanOrEqual(0.26);
        expect(game.x + game.width).toBeGreaterThanOrEqual(0.72);

        const talk = (y: number) => [
            scene(0, 30, { camera: { x: 0, y: 0, width: 1, height: 1 } }),
            { kind: "still", fromSec: 0, toSec: 30, box: banner } as const,
            ...heads(0, 30, () => ({ x: 0.4, y, width: 0.15, height: 0.3 })),
        ];
        const [clean] = planOf(talk(0.3));
        expect(clean.layout).toBe("as-streamed");
        const [{ source }] = partsOf(clean);
        expect(source.y + source.height).toBeLessThanOrEqual(banner.y);
        expect(partsOf(planOf(talk(0.65))[0])).toEqual([]);
    });

    test("a guess is no window, and what was drawn for an upright picture is none either", () => {
        const guess: Box = { x: 0.49, y: 0, width: 0.5, height: 0.72 };
        expect(shape(planOf([scene(0, 30, { camera: guess, sure: 0.23 }), ...heads(0, 30, () => HEAD)]))).toEqual([
            ["as-streamed", 0, 30],
        ]);
        const half: Box = { x: 0, y: 0.15, width: 0.47, height: 0.74 };
        const home = {
            choices: [{ fromSec: 0, toSec: 30, layout: "two-people" as const, boxes: { camera: half, game: half } }],
            changes: [],
        };
        const full = factsWith([scene(0, 30, { camera: { x: 0, y: 0, width: 1, height: 1 } })]);
        expect(scenesFor("16x9", home, full).scenes.choices).toEqual([]);
        const small = scenesFor("16x9", home, factsWith([scene(0, 30)]));
        expect(small.scenes.choices).toEqual([{ fromSec: 0, toSec: 30, boxes: { camera: half } }]);
        expect(small.likes).toEqual([{ fromSec: 0, toSec: 30, layout: "face-fills" }]);
    });

    test("every effect for all shapes finds a place in the free part of a wide picture", () => {
        const { x, y, width, height } = WIDE.safe;
        const wrong = Object.entries(CASES).flatMap(([id, { facts, context, look, effect: own }]) => {
            const effect = own ?? EFFECTS.find((item) => item.id === id);

            if (effect?.formats !== "all") {
                return [];
            }

            const stage = setStage({
                facts: { ...factsWith(facts), movie: "/movies/none.mp4" },
                context: contextWith({ ...context, canvas, format: WIDE.id }),
                look: { ...OWNERS_LOOK, ...look },
                off: new Set(),
            });
            return stage.found(effect).flatMap(({ ops }) => {
                const looks = looksOf(ops);
                return ops.flatMap((op) => {
                    const box =
                        op.op === "text" && !op.behind
                            ? textBox(op, { x: op.x ?? 0.5, y: op.y ?? 0.5 }, canvas, looks)
                            : null;
                    const isIn =
                        !box ||
                        (box.x >= x - 0.01 &&
                            box.y >= y - 0.01 &&
                            box.x + box.width <= x + width + 0.01 &&
                            box.y + box.height <= y + height + 0.01);
                    return isIn ? [] : [id];
                });
            });
        });
        expect(wrong).toEqual([]);
    });

    test("no layout plays for less than four seconds, wherever the clip is cut", () => {
        const facts = [
            scene(0, 7, { ended: "scene-changed" }),
            scene(7, 9, { ended: "scene-changed" }),
            scene(9, 30),
            ...heads(0, 30, () => HEAD),
            ...[...motion(0, 7, "20"), ...motion(7, 9, "00"), ...motion(9, 22, "20"), ...motion(22, 30, "00")],
            ...words,
            laugh(10, 16),
        ];

        for (const cut of [0, 1, 2.5, 5, 8, 12]) {
            const kept = [
                { fromSec: cut, toSec: 12 + cut / 2 },
                { fromSec: 14 + cut / 2, toSec: 30 },
            ];
            const played = planOf(facts, { kept }).map(({ fromSec, toSec }) =>
                kept.reduce(
                    (sum, part) => sum + Math.max(0, Math.min(part.toSec, toSec) - Math.max(part.fromSec, fromSec)),
                    0
                )
            );
            expect(Math.min(...played)).toBeGreaterThanOrEqual(LEAST_SEC - 0.01);
        }
    });
});

describe("a clip in a wide video", () => {
    const { id, path, clip, now, layers, acceptZoom } = wideClip();

    test("gets no upright layout and keeps its captions and its zoom on the picture", async () => {
        const upright = readProject(projectPathFor(clip().movie));
        const { edit, kind, directed } = await faceNow(clip(), WIDE);
        expect(kind).toBe("derived");
        expect(edit.frame).toMatchObject({ aspect: "16:9" });
        expect(directed?.file.proposals.map(({ effect }) => effect)).toEqual(["wide-layout"]);
        expect(layers(edit)).toEqual(["Game", "Face", "Game", "Face", "Game", "Face"]);
        // The stream lies under the layers, so a layer that ends a pixel early shows a line of it.
        for (const { name, crop, width } of edit.layers?.media.filter((layer) => layer.name === "Game") ?? []) {
            const { width: wide, height: tall } = crop ?? { width: 1, height: 1 };
            const height = (width * canvas.width * tall * SOURCE.height) / (wide * SOURCE.width);
            expect([name, height >= canvas.height]).toEqual(["Game", true]);
        }

        expect(edit.zooms.map(({ id: zoom }) => zoom)).toEqual(["z1"]);
        expect(edit.texts?.map(({ text }) => text)).toEqual(upright.texts?.map(({ text }) => text));
        expect(edit.texts?.length).toBeGreaterThan(0);
        expect(edit.clips).toEqual(upright.clips);
        expect(layers(upright)).toEqual(["Game", "Face"]);
        // The same clip is the same edit again, or every build would render it.
        expect((await faceNow({ ...clip() }, WIDE)).edit).toEqual(edit);
    });

    test("a layout that somebody chose for a stretch stays in this shape, and the clip never gets it", async () => {
        const before = readProposals(clip().movie);
        const [stretch] = shownScenes(await faceState(clip(), WIDE));
        const { layouts } = shownLayouts(await faceState(clip(), WIDE), stretch.id);
        expect(layouts.map(({ id: layout }) => layout)).toEqual(layoutsFor(WIDE.id).map(({ id: layout }) => layout));
        const choose = (layout: "face-fills" | "split") =>
            inFace(clip(), WIDE, (movie) => changeScenes({ movie, streamer: null }, { span: stretch.id, layout }));
        await expect(choose("split")).rejects.toThrow("another shape");
        await choose("face-fills");
        expect(layers(await now())).toEqual(["Face"]);
        expect(readProposals(clip().movie)).toEqual(before);
        expect(readProposals(path())?.scenes?.choices).toMatchObject([{ layout: "face-fills" }]);

        // It follows the clip still: what is cut there is cut here.
        const movie = projectPathFor(clip().movie);
        const edit = readProject(movie);
        writeProject(movie, { ...edit, clips: [{ id: "p", fromUs: 5e6, toUs: 25e6, speed: 1 }] });
        expect((await now()).clips).toHaveLength(1);
        expect((await now()).clips[0].fromUs).toBe(5e6);
        writeProject(movie, edit);

        await stepFace(clip(), WIDE, -1);
        expect(layers(await now())).toHaveLength(6);
        await stepFace(clip(), WIDE, 1);
        expect(layers(await now())).toEqual(["Face"]);
        await stepFace(clip(), WIDE, -1);
        await expect(stepFace(clip(), WIDE, -1)).rejects.toThrow("nothing to take back");
    });

    test("what somebody changed on the picture in the editor is never written over", async () => {
        await inFace(clip(), WIDE, async () => undefined);
        const edit = readProject(path());
        const mine = textNoteSchema.parse({ id: "mine", text: "Mine", startUs: 0, endUs: 2e6 });
        const media = edit.layers?.media.slice(0, 1) ?? [];
        writeProject(path(), {
            ...edit,
            texts: [...(edit.texts ?? []), mine],
            layers: { ...edit.layers, media } as never,
        });
        const { edit: next, kind } = await faceNow(clip(), WIDE);
        expect(kind).toBe("by-hand");
        expect(layers(next)).toEqual(["Game"]);
        expect(next.texts?.at(-1)?.id).toBe("mine");
        // Somebody wrote the file from outside, so no Undo leads back, and nothing is lost.
        await expect(stepFace(clip(), WIDE, -1)).rejects.toThrow("nothing to take back");
        expect(readProject(path()).texts?.at(-1)?.id).toBe("mine");
        rmSync(dirname(path()), { recursive: true, force: true });
    });

    test("an effect of the clip stands at the same moment in this shape, and one that is made for another shape says so", async () => {
        const zoom = await acceptZoom();
        const { directed } = await faceNow(clip(), WIDE);
        const here = directed?.file.proposals.find(({ effect }) => effect === punchIn.id);
        expect(here).toMatchObject({ state: "accepted", momentSec: zoom.momentSec });
        const closer = directed?.canvas.layers?.media.find(({ name }) => name === "Closer to the face");
        // It comes closer inside the part that shows him, and no more over the whole width as in the upright clip.
        expect(closer?.id).toStartWith("here-layer-");
        expect(closer?.width).toBeLessThan(0.6);
        expect(directed?.left).toEqual([]);
    });

    test("the preview has the shape of the export: a wide video stays wide, and a clip without a shape is upright", async () => {
        const { frame: _frame, ...bare } = wholeProject({ video: "movie.mp4", durationUs: 30e6, ...SOURCE });
        const shaped = (aspect: "16:9" | "1:1"): EditProject => ({
            ...bare,
            frame: {
                aspect,
                fit: "cover",
                background: { kind: "none", colors: [] },
                padding: 0,
                cornerRadius: 0,
                shadow: false,
            },
        });
        const drawn = async (edit: EditProject) => previewLook(await inItsShape(edit));
        expect(await drawn(shaped("16:9"))).toEqual({ width: 640, height: 360, fps: 30 });
        expect(await drawn(shaped("1:1"))).toEqual({ width: 480, height: 480, fps: 30 });
        expect(await drawn(bare)).toEqual({ width: 360, height: 640, fps: 30 });
    });

    test("every layout says for which shape it is made, and the effect that draws it says the same", () => {
        expect(layoutsFor("16x9").every(({ id: layout }) => layoutRow(layout).formats.includes("16x9"))).toBe(true);
        expect(layoutsFor("9x16").some(({ id: layout }) => layout === "face-beside")).toBe(false);
        const upright = EFFECTS.filter(({ formats }) => formats === UPRIGHT_ONLY).map(({ id: effect }) => effect);
        expect(upright).toContain("face-over-game");
        expect(upright).not.toContain("punch-in");
        const input = { facts: factsWith([]), context: contextWith() };
        expect(explain(input).map(({ effect }) => effect)).not.toContain("wide-layout");
        expect(explain(input, "wide-layout")[0].why).toBe("It is made for another shape of the picture.");
        expect(factsPathFor(clip().movie)).toContain(id);
    });
});
