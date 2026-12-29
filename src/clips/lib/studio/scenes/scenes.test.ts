import { beforeAll, describe, expect, test } from "bun:test";
import { checkVideo } from "../check";
import { CAPTION_BAND } from "../drawing";
import { drawingNamed } from "../drawings";
import { newCanvas, readyToPaint } from "../paint/canvas";
import { SCIENCE } from "../science";
import { type ShotPlan, shotKey } from "../shots";
import { sentence, videoWith } from "../test-video";
import { ACTOR_IDS, ACTORS } from "./actors";
import { liesOver, viewerFaults } from "./check";
import { type Clock, guessedClock } from "./clock";
import { type SceneValues, sceneValues } from "./data";
import { EXAMPLES, PLAIN_SCENES } from "./guide";
import { mendScene } from "./mend";
import { PLACE_IDS, PLACES } from "./places";
import { Played } from "./played";
import { paintStage } from "./theatre";

const SIZE = { width: 1080, height: 1920 };
const CLOCK: Clock = { seconds: 3, words: Array.from({ length: 9 }, (_, word) => word / 3) };
const sceneOf = (values: Record<string, unknown>): SceneValues => sceneValues.parse(values);
const drop = { id: "d", is: "drop", at: "middle" };

beforeAll(async () => void (await readyToPaint()));

function drawn(values: Record<string, unknown>, at: number, words = CLOCK.words) {
    const canvas = newCanvas(SIZE.width, SIZE.height);
    const frame = {
        at,
        seconds: CLOCK.seconds,
        ...SIZE,
        colors: SCIENCE.look.colors,
        language: "en",
        picture: () => {
            throw new Error("no picture");
        },
        sources: ["one.test"],
        words,
    };
    drawingNamed("scene").draw(canvas.getContext("2d"), frame, values);
    return canvas;
}
const hashOf = (...asked: Parameters<typeof drawn>) => Bun.hash(drawn(...asked).data()).toString(16);

describe("a place", () => {
    test("fills the whole picture, however near, far, high or low the camera is", () => {
        const holes: string[] = [];

        for (const id of PLACE_IDS) {
            const place = PLACES[id];
            const { outside } = new Played(sceneOf({ place: id }), CLOCK, SIZE);
            const { top, bottom } = place.reach;

            for (const view of [
                { x: 540, y: 960, zoom: 1 },
                { x: 40, y: top, zoom: 1 },
                { x: 1040, y: bottom, zoom: 1 },
                { x: 540, y: bottom + 960 - 960 / 0.72, zoom: 0.72 },
                { x: 700, y: 900, zoom: 1.6 },
            ]) {
                const canvas = newCanvas(SIZE.width, SIZE.height);
                const time = place.times.at(-1) ?? "day";
                paintStage(canvas.getContext("2d"), {
                    stage: outside.stage,
                    view,
                    at: 1,
                    time,
                    size: SIZE,
                    isCloudy: false,
                });
                const pixels = canvas.data();

                for (let pixel = 3; pixel < pixels.length; pixel += 4 * 997) {
                    if (pixels[pixel] !== 255) {
                        holes.push(
                            `${id} ${view.x}/${view.y.toFixed(0)}/${view.zoom} at row ${Math.floor(pixel / 4 / SIZE.width)}`
                        );
                        break;
                    }
                }
            }
        }

        expect(holes).toEqual([]);
    });

    test("moves by itself, and is the same picture at the same time", () => {
        for (const place of PLACE_IDS) {
            expect(hashOf({ place }, 0.5), place).not.toBe(hashOf({ place }, 1));
            expect(hashOf({ place }, 1), place).toBe(hashOf({ place }, 1));
        }
    });

    test("no spot puts a face behind the captions, unless its name says that it is for another camera", () => {
        const behind = PLACE_IDS.flatMap((id) =>
            Object.entries(PLACES[id].spots).flatMap(([name, { says }]) => {
                const { stage, viewAt } = new Played(
                    sceneOf({ place: id, actors: [{ ...drop, at: name }] }),
                    CLOCK,
                    SIZE
                ).outside;
                const face = stage.look(1, viewAt(1), SIZE)[0]?.face;
                const isHidden = face && face.bottom > CAPTION_BAND.from + 20 && face.top < CAPTION_BAND.to - 36;
                return isHidden && !/captions|camera|below the picture/.test(says) ? [`${id}/${name}`] : [];
            })
        );
        expect(behind).toEqual([]);
    });

    test("no spot has the name of an actor, because a writer names his actors so", () => {
        const all = PLACE_IDS.flatMap((id) => Object.keys(PLACES[id].spots));
        expect(all.filter((name) => ACTOR_IDS.some((actor) => actor === name))).toEqual([]);
    });
});

describe("an actor", () => {
    const pose = {
        at: 1,
        seed: 1,
        time: "day",
        mood: "happy",
        look: { x: 0, y: 0 },
        shut: false,
        arms: "rest",
        facing: 1,
        walked: null,
        melt: 0,
        shine: 0,
        strain: 0,
        color: "own",
        amount: null,
        grown: 1,
        scale: 1,
    } as const;

    test("is drawn where his body says, and his face is on it", () => {
        for (const id of ACTOR_IDS) {
            const { body, face } = ACTORS[id];

            if (id === "ray" || id === "level") {
                continue;
            }

            const canvas = newCanvas(1600, 1600);
            const context = canvas.getContext("2d");
            context.translate(800, 800);
            ACTORS[id].paint(context, pose);
            const pixels = canvas.data();
            const isPainted = (x: number, y: number) =>
                (pixels[(Math.round(y + 800) * 1600 + Math.round(x + 800)) * 4 + 3] ?? 0) > 250;
            const rows = Array.from({ length: 1600 }, (_, row) => row - 800).filter((y) =>
                Array.from({ length: 160 }, (_, step) => step * 10 - 800).some((x) => isPainted(x, y))
            );
            expect(Math.abs((rows[0] ?? 0) - body.top), `${id} top`).toBeLessThan(40);
            expect(Math.abs((rows.at(-1) ?? 0) - body.bottom), `${id} foot`).toBeLessThan(40);

            if (face) {
                expect(isPainted((face.left + face.right) / 2, (face.top + face.bottom) / 2), `${id} face`).toBe(true);
            }
        }
    });

    const at = (values: Record<string, unknown>, id: string, when: number) => {
        const { stage } = new Played(sceneOf(values), CLOCK, SIZE).outside;
        const member = stage.members.find(({ role }) => role.id === id);

        if (!member) {
            throw new Error(`No ${id}`);
        }

        const state = stage.stateOf(member, when);
        return { state, body: stage.bodyOf(member, state) };
    };

    test("is carried on the back of another one, along the bends of the river, until he goes himself", () => {
        const values = {
            place: "mountains",
            actors: [
                {
                    id: "water",
                    is: "drop",
                    at: "river-top",
                    acts: [
                        { do: "carry", to: "grain", at: 0 },
                        { do: "go", to: "river-low", at: 0.5, for: 2 },
                    ],
                },
                { id: "grain", is: "salt", at: "bank-right", size: 0.6 },
            ],
        };
        const [carrier, grain] = [at(values, "water", 1.4).body, at(values, "grain", 1.4).body];
        expect(Math.abs(carrier.x - grain.x)).toBeLessThan(1);
        expect(grain.y).toBeLessThan(carrier.top + 20);
        // A straight way from 600 to 670 never comes to the left bend of the river.
        const left = Math.min(...[0.8, 1, 1.2, 1.4, 1.6, 1.8].map((when) => at(values, "water", when).body.x));
        expect(left).toBeLessThan(480);
        const [salt] = values.actors.slice(1);
        const leaving = {
            ...values,
            actors: [values.actors[0], { ...salt, acts: [{ do: "fall", to: "bank-left", at: 1.5, for: 0.5 }] }],
        };
        expect(at(leaving, "grain", 2.4).state.spot).toBe("bank-left");
    });

    test("does his act on the word that says it, and only such a word makes the shot anew", () => {
        const values = { place: "sky", actors: [{ ...drop, acts: [{ do: "go", to: "high", at: { word: 3 } }] }] };
        const later = CLOCK.words.map((start, word) => (word === 3 ? start + 0.5 : start));
        expect(hashOf(values, 1.2)).not.toBe(hashOf(values, 1.2, later));
        const plan: ShotPlan = {
            see: { from: "drawing", drawing: "scene", values: values as never },
            frames: 90,
            colors: [],
            language: "en",
            found: [],
            made: null,
            sources: [],
            words: CLOCK.words,
        };
        const other = CLOCK.words.map((start, word) => (word === 5 ? start + 0.5 : start));
        expect(shotKey({ ...plan, words: other })).toBe(shotKey(plan));
        expect(shotKey({ ...plan, words: later })).not.toBe(shotKey(plan));
    });
});

describe("a scene as data", () => {
    const refused = (values: Record<string, unknown>) =>
        (sceneValues.safeParse(values).error?.issues ?? []).map(({ message }) => message).join("\n");

    test("a name that nobody has is refused with the names that are there", () => {
        expect(refused({ place: "sea", actors: [{ ...drop, at: "roof" }] })).toContain("Spots: sky-left, sky");
        expect(refused({ place: "sky", actors: [{ ...drop, acts: [{ do: "go" }] }] })).toContain('"go" needs a "to"');
        expect(refused({ place: "sky", actors: [{ ...drop, acts: [{ do: "carry", to: "x" }] }] })).toContain(
            "no actor"
        );
        expect(refused({ place: "sky", actors: [drop, drop] })).toContain("is taken");
        expect(refused({ place: "sky", labels: [{ text: "a", on: "nobody" }] })).toContain("no spot of this place");
        expect(refused({ place: "sky", camera: { move: "push" } })).toContain('needs a "to"');
        expect(refused({ place: "sky", camera: { move: "enter", to: "middle" } })).toContain("go together");
        expect(refused({ place: "sky", actors: [{ ...drop, amount: 3 }] })).toContain("shows no amount");
        expect(refused({ place: "sky", board: { drawing: "counter", values: { size: 1 } } })).not.toBe("");
    });

    test("every number that a viewer reads in it goes into the proof", () => {
        const says = drawingNamed("scene").says(
            {
                place: "street",
                actors: [{ id: "t", is: "tower", at: "street", amount: 40 }],
                labels: [{ text: "166 m", on: "t" }],
                board: { drawing: "counter", values: { to: 3.5, digits: 1, unit: "%" } },
            },
            "en"
        );
        expect(says).toEqual(expect.arrayContaining(["166 m", "40"]));
        expect(says.join(" ")).toContain("3.5");
    });

    test("a plain drawing stands in it without its ground, and names the sources", () => {
        const scene = drawingNamed("scene");
        const values = { place: "sea", board: { drawing: "source-line", values: { title: "Look", label: "Sources" } } };
        const corner = (canvas: ReturnType<typeof drawn>) => [...canvas.data().subarray(0, 4)];
        expect(corner(drawn(values, 1))).toEqual(corner(drawn({ place: "sea" }, 1)));
        expect(hashOf(values, 1)).not.toBe(hashOf({ place: "sea" }, 1));
        expect(scene.namesSources(values)).toBe(true);
        expect(scene.namesSources({ place: "sea" })).toBe(false);
    });
});

describe("what a viewer would not like", () => {
    const faults = (values: Record<string, unknown>, clock = CLOCK) => viewerFaults(sceneOf(values), clock).join("\n");
    const push = { camera: { move: "push", to: "middle" } };

    test("a face behind the captions, behind somebody else, under a label or cut by the edge", () => {
        expect(
            faults({
                place: "mountains",
                ...push,
                camera: { move: "push", to: "peak" },
                actors: [{ ...drop, at: "river-mouth" }],
            })
        ).not.toContain("captions");
        expect(
            faults({
                place: "underground",
                actors: [{ ...drop, at: "ground-water" }],
            })
        ).toContain("behind the captions");
        const other = { id: "r", is: "rock", at: "middle", size: 1.4 };
        expect(faults({ place: "sky", ...push, actors: [drop, other] })).toContain(
            '"r" stands in front of the face of "d"'
        );
        // Three large ones leave no free place for a label.
        const three = ["high", "middle", "low"].map((at) => ({ ...drop, id: `${at}-one`, at, size: 2.6 }));
        const label = { text: "a very long label", on: "middle", big: true };
        expect(faults({ place: "sky", ...push, actors: three, labels: [label] })).toContain("covers the face");
        expect(
            faults({
                place: "sky",
                ...push,
                camera: { move: "push", to: "low-left" },
                actors: [{ ...drop, at: "high-right", size: 3 }],
            })
        ).toContain("cut by the edge");
    });

    test("a small label under a large one is found, whichever stands first", () => {
        const large = { left: 0, right: 1000, top: 0, bottom: 200 };
        const small = { left: 950, right: 1050, top: 50, bottom: 150 };
        expect([liesOver(large, small), liesOver(small, large)]).toEqual([true, true]);
    });

    test("a label that flashes, four at once, an act after the end, and a picture in which nothing happens", () => {
        const label = (text: string, on: string, at = 0.1) => ({ text, on, at });
        expect(faults({ place: "sky", ...push, labels: [label("late", "high", 2.4)] })).toContain("stands for 0.6 s");
        const four = ["high-left", "high-right", "low-left", "low-right"].map((on, index) => label(`w${index}`, on));
        expect(faults({ place: "sky", ...push, labels: four })).toContain("4 labels at once");
        expect(faults({ place: "sky", ...push, actors: [{ ...drop, acts: [{ do: "wave", at: 2.9 }] }] })).toContain(
            "the shot ends at 3.0 s"
        );
        expect(faults({ place: "sky", actors: [drop] })).toContain("Nothing happens from 0.0 to 3.0 s");
        expect(faults({ place: "sky", ...push, actors: [drop] })).toBe("");
        expect(faults({ place: "in-air", actors: [{ id: "l", is: "ray", at: "in-left" }] })).toContain(
            'without the act "shine"'
        );
    });

    test("the examples for the writer and the plain scenes have no fault", () => {
        for (const { say, values } of EXAMPLES) {
            const seconds = say.split(" ").length / 2.7;
            expect(faults(values, guessedClock({ say, seconds, from: 0 })), say).toBe("");
        }

        for (const { place, values } of PLAIN_SCENES) {
            expect(faults(values, { seconds: 2.2, words: [] }), place).toBe("");
        }
    });

    test("the check of a video says it too, whoever composed the scene", () => {
        const see = { from: "drawing" as const, drawing: "scene", values: { place: "sky" } };
        const say = "The salt stays in the sea for a long time.";
        const { notes } = checkVideo(videoWith([sentence("s1", say, { shots: [{ id: "a", fromWord: 0, see }] })]), []);
        expect(notes.join("\n")).toContain("s1/a: Nothing happens from 0.0");
    });

    test("a scene with a fault is mended, and what the actors do stays", () => {
        const acts = [{ do: "wave", at: 0.3 }];
        const labels = [{ text: "late", on: "middle", at: 2.5 }];
        const values = sceneOf({ place: "sky", ...push, actors: [{ ...drop, acts }], labels });
        const better = mendScene(values, CLOCK);
        expect(viewerFaults(better, CLOCK)).toEqual([]);
        expect(better.labels).toEqual([]);
        expect(better.actors.map((actor) => actor.acts)).toEqual(values.actors.map((actor) => actor.acts));
    });
});
