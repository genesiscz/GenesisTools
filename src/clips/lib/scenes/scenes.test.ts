import { describe, expect, test } from "bun:test";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { gameCut, sharedArea } from "../crop";
import type { Box, Fact, FactOf } from "../facts";
import { gameIn, stillIn } from "../game-view";
import { meantAt } from "../heads";
import { motionBeside } from "../motion";
import type { ParamValues } from "../params";
import { factsWith, HEAD, heads, SOURCE, WEBCAM } from "../test-facts";
import { arrange, partsOf } from "./arrange";
import { bannersIn } from "./banners";
import { beatsOf } from "./beats";
import { cutOutPerson } from "./cut-out-person";
import { scenesIn, withoutGuesses } from "./find-scenes";
import { withOwn } from "./for-format";
import { blockedBy, LAYOUTS, type PartBoxes } from "./layouts";
import { panelsIn } from "./panels";
import { roomLikeness } from "./people";
import { type Picture, type Pictures, SIZE } from "./pictures";
import { type KnownScene, sceneSpans } from "./spans";
import type { View } from "./views";
import type { Face } from "./window-finder";

const FPS = 5;
/** The three places of one streamer's camera in real clips, and the video of a donation. */
const BELOW: Box = { x: 0.727, y: 0.7, width: 0.273, height: 0.3 };
const RIGHT: Box = { x: 0.79, y: 0.378, width: 0.21, height: 0.233 };
const FULL: Box = { x: 0, y: 0, width: 1, height: 1 };
const DONATION: Box = { x: 0.129, y: 0.033, width: 0.269, height: 0.27 };

const mixed = (...seeds: number[]) => {
    let value = 7;

    for (const seed of seeds) {
        value = (Math.imul(value ^ seed, 0x01_00_01_93) + 0x9e_37_79) >>> 0;
    }

    return (value ^ (value >>> 13)) % 256;
};
/** Shelves of things behind a person: large even patches that never move, and no line over the whole height. */
const room = (seed: number) => (across: number, down: number) => {
    const shelf = Math.floor(down * 7);
    return 40 + mixed(seed, shelf, Math.floor(across * 9 + shelf * 0.37)) * 0.7;
};

interface Camera {
    box: Box;
    seed: number;
    /** Where the head is, in shares of the camera. */
    lean?: number;
}

/** A picture of the stream: a game that changes all the time, and cameras over it, the last one on top. */
function pictureOf(index: number, cameras: readonly Camera[]): Picture {
    const picture = new Uint8Array(SIZE.width * SIZE.height);

    for (let y = 0; y < SIZE.height; y++) {
        for (let x = 0; x < SIZE.width; x++) {
            const [across, down] = [x / SIZE.width, y / SIZE.height];
            let value = 30 + mixed(index, x >> 4, y >> 4) * 0.4;

            for (const { box, seed, lean = 0 } of cameras) {
                const inX = (across - box.x) / box.width;
                const inY = (down - box.y) / box.height;

                if (inX < 0 || inX >= 1 || inY < 0 || inY >= 1) {
                    continue;
                }

                const isPerson = ((inX - 0.5 - lean) / 0.17) ** 2 + ((inY - 0.8) / 0.55) ** 2 < 1;
                value = isPerson ? 150 + (mixed(index, Math.floor(inX * 40)) % 24) : room(seed)(inX, inY);
            }

            picture[y * SIZE.width + x] = value;
        }
    }

    return picture;
}

const faceIn = ({ box, lean = 0 }: Camera, atSec: number): Face => ({
    atSec,
    box: {
        x: box.x + (0.4 + lean) * box.width,
        y: box.y + 0.28 * box.height,
        width: 0.2 * box.width,
        height: 0.4 * box.height,
    },
});

/** What the finder says about a clip whose cameras stand as `at` tells for each second. */
function look(durationSec: number, at: (sec: number) => Camera[], known: Box[] = []) {
    const seconds = Array.from({ length: durationSec * FPS }, (_, index) => index / FPS);
    const pictures: Pictures = {
        fromSec: 0,
        stepSec: 1 / FPS,
        list: seconds.map((sec, index) => pictureOf(index, at(sec))),
    };
    const faces = seconds.flatMap((sec) => at(sec).map((camera) => faceIn(camera, sec)));
    return scenesIn(pictures, { durationSec, faces, known }).rough.map(({ fromSec, toSec, view }) => ({
        fromSec,
        toSec,
        box: view?.box ?? null,
    }));
}

/** Stripes that do not move: the edges of a picture, a panel or a menu that somebody laid over the game. */
function withPanel(picture: Picture, box: Box): Picture {
    const panel = picture.slice();

    for (let y = Math.round(box.y * SIZE.height); y < (box.y + box.height) * SIZE.height; y++) {
        for (let x = Math.round(box.x * SIZE.width); x < (box.x + box.width) * SIZE.width; x++) {
            panel[y * SIZE.width + x] = (x >> 2) % 2 ? 220 : 60;
        }
    }

    return panel;
}

describe("a camera that is only a guess", () => {
    const view = (box: Box): View => ({
        kind: "window",
        box,
        room: { points: new Uint32Array(0), values: new Float32Array(0), still: 0 },
        sure: 0.8,
        own: 0.5,
        seconds: 20,
        usual: pictureOf(0, []),
    });
    const facesAt = (box: Box, fromSec: number, toSec: number) =>
        Array.from({ length: (toSec - fromSec) * 2 }, (_, index) => faceIn({ box, seed: 1 }, fromSec + index / 2));
    const wide: Box = { x: 0.29, y: 0.55, width: 0.71, height: 0.45 };
    const stretches = (sure: number) => [
        { fromSec: 0, toSec: 26, view: null, person: BELOW, sure: 0.8 },
        { fromSec: 26, toSec: 48, view: view(wide), sure },
    ];

    test("does not count while his head is where he stood before, and counts when it is sure or he is gone", () => {
        const stays = facesAt(BELOW, 0, 48);
        expect(withoutGuesses(stretches(0.41), stays)).toMatchObject([{ fromSec: 0, toSec: 48, person: BELOW }]);
        expect(withoutGuesses(stretches(0.7), stays)).toHaveLength(2);
        const left: Box = { x: 0.3, y: 0.6, width: 0.2, height: 0.3 };
        expect(withoutGuesses(stretches(0.41), [...facesAt(BELOW, 0, 26), ...facesAt(left, 26, 48)])).toHaveLength(2);
        expect(withoutGuesses(stretches(0.41), facesAt(BELOW, 0, 26))).toHaveLength(2);
    });
});

describe("the room behind two cameras", () => {
    const box: Box = { x: 0.2, y: 0.1, width: 0.5, height: 0.4 };
    const view = (usual: Picture, seen: Box = box): View => ({
        ...{ kind: "window", box: seen, usual, sure: 0.8, own: 0.5, seconds: 20 },
        room: { points: new Uint32Array(0), values: new Float32Array(0), still: 0 },
    });

    test("a smaller part of it is a part with the same shape, inside the camera box", () => {
        const picture = pictureOf(0, [{ box, seed: 1 }]);
        // Four fifths of the camera, around its middle.
        const part: Box = { x: 0.25, y: 0.14, width: 0.4, height: 0.32 };
        expect(roomLikeness(view(picture, part), view(picture))).toBeCloseTo(1, 5);
    });
});

describe("a picture that comes over the game", () => {
    const BANNER: Box = { x: 0.3, y: 0.35, width: 0.25, height: 0.3 };
    const found = (box: Box, isThere: (sec: number) => boolean, gameAt = (index: number) => index) => {
        const list = Array.from({ length: 20 * FPS }, (_, index) => {
            const picture = pictureOf(gameAt(index), [{ box: BELOW, seed: 1 }]);
            return isThere(index / FPS) ? withPanel(picture, box) : picture;
        });
        return bannersIn({ fromSec: 0, stepSec: 1 / FPS, list }, [BELOW]);
    };

    test("is found for the seconds in which it stands there", () => {
        const [banner, ...more] = found(BANNER, (sec) => sec >= 6 && sec < 14);
        expect(more).toEqual([]);
        expect(banner.box).toEqual(near(BANNER));
        expect(Math.abs(banner.fromSec - 6)).toBeLessThanOrEqual(1);
        expect(Math.abs(banner.toSec - 14)).toBeLessThanOrEqual(1);
    });

    test("is not a thing that is always there, a menu at the edge, or a panel while the game waits", () => {
        const comes = (sec: number) => sec >= 6 && sec < 14;
        expect(found(BANNER, () => true)).toEqual([]);
        expect(found({ ...BANNER, x: 0 }, comes)).toEqual([]);
        expect(found(BANNER, comes, (index) => (index >= 30 && index < 70 ? 30 : index))).toEqual([]);
    });
});

const near = (box: Box) => ({
    x: expect.closeTo(box.x, 1),
    y: expect.closeTo(box.y, 1),
    width: expect.closeTo(box.width, 1),
    height: expect.closeTo(box.height, 1),
});

describe("the scenes of a clip", () => {
    test("a camera that moves makes one change, and a person who only leans makes none", () => {
        const spans = look(16, (sec) => [{ box: sec < 9 ? BELOW : RIGHT, seed: 1, lean: sec % 6 < 3 ? -0.12 : 0.12 }]);
        expect(spans).toEqual([
            { fromSec: 0, toSec: 9, box: near(BELOW) },
            { fromSec: 9, toSec: 16, box: near(RIGHT) },
        ]);
    });

    test("the video of a donation on the full camera is no camera of the streamer", () => {
        const spans = look(20, (sec) => [
            { box: FULL, seed: 1, lean: 0.1 },
            ...(sec >= 6 && sec < 14 ? [{ box: DONATION, seed: 2 }] : []),
        ]);
        expect(spans).toEqual([{ fromSec: 0, toSec: 20, box: FULL }]);
    });

    test("less than two seconds elsewhere is no scene of its own", () => {
        const spans = look(14, (sec) => (sec >= 6 && sec < 7.4 ? [] : [{ box: BELOW, seed: 1 }]));
        expect(spans).toEqual([{ fromSec: 0, toSec: 14, box: near(BELOW) }]);
    });

    test("a clip that begins on the small camera for a second begins with it, and a blink at the start is nothing", () => {
        const from = (changeSec: number) =>
            look(14, (sec) => [{ box: sec >= changeSec && sec < 9 ? RIGHT : BELOW, seed: 1 }]).map(
                ({ fromSec, box }) => [Math.round(fromSec * 10) / 10, (box?.y ?? 0) > 0.5 ? "below" : "right"]
            );
        expect(from(1.4)).toEqual([
            [0, "below"],
            [1.4, "right"],
            [9, "below"],
        ]);
        expect(from(0.4)).toEqual([
            [0, "right"],
            [9, "below"],
        ]);
    });
});

const scene = (fromSec: number, toSec: number, camera: Box | null, ended: FactOf<"scene">["ended"]): Fact => ({
    kind: "scene",
    fromSec,
    toSec,
    camera,
    overlays: [],
    sure: 0.9,
    ended,
});
const MOVED = factsWith([scene(0, 12, WEBCAM, "camera-moved"), scene(12, 30, BELOW, "clip-ended")]);
const KNOWN: KnownScene = {
    id: "scene-1",
    title: "Camera top right",
    camera: WEBCAM,
    still: [],
    boxes: { camera: { ...WEBCAM, width: 0.2 } },
    layout: "half",
    values: {},
    clips: 3,
    seenAt: "2026-01-02T10:00:00.000Z",
};

describe("a streamer who stands cut out in front of the game", () => {
    const SPAN = { fromSec: 0, toSec: 20 };
    const facesAt = (at: (sec: number) => { x: number; y: number }): Face[] =>
        Array.from({ length: 100 }, (_, index) => ({
            atSec: index / FPS,
            box: { ...at(index / FPS), width: 0.05, height: 0.12 },
        }));

    test("he is found by the corner in which his face stays, and leaning changes nothing", () => {
        const box = cutOutPerson(
            facesAt((sec) => ({ x: 0.78 + Math.sin(sec) * 0.02, y: 0.78 })),
            SPAN
        );
        expect(box?.x).toBeGreaterThan(0.65);
        expect((box?.y ?? 0) + (box?.height ?? 0)).toBeCloseTo(1, 2);
    });

    test("a face of the game that walks about, or stands in the middle, is not him", () => {
        expect(
            cutOutPerson(
                facesAt((sec) => ({ x: 0.1 + sec * 0.04, y: 0.7 })),
                SPAN
            )
        ).toBeNull();
        expect(
            cutOutPerson(
                facesAt(() => ({ x: 0.48, y: 0.6 })),
                SPAN
            )
        ).toBeNull();
    });
});

describe("the place of the game", () => {
    const PERSON: Box = { x: 0.7, y: 0.7, width: 0.24, height: 0.3 };
    /** Lines of a board that opens at `fromSec`, from its title down to its buttons. */
    const board = (x: number, width: number, fromSec: number, everySec = 0.2, lastsSec = 8): Fact[] =>
        [0.06, 0.2, 0.45, 0.7, 0.82].map((y, index) => ({
            kind: "screen-text",
            atSec: fromSec + index * everySec,
            toSec: fromSec + index * everySec + lastsSec,
            box: { x, y, width, height: 0.04 },
            text: `line ${index}`,
        }));
    const gameOf = (facts: Fact[], windows: Box[] = [PERSON]) =>
        gameCut({
            aspect: 1080 / 1100,
            source: SOURCE,
            ...gameIn(factsWith(facts), { fromSec: 0, toSec: 30 }, windows, true),
        }).crop;

    test("a board that opens for some seconds is whole, wherever it stands", () => {
        for (const x of [0.03, 0.27]) {
            const crop = gameOf(board(x, 0.4, 12));
            expect(crop.x).toBeLessThanOrEqual(x);
            expect(crop.x + crop.width).toBeGreaterThanOrEqual(x + 0.4);
        }
    });

    test("lines that come one after another are talk and no board", () => {
        const talk = factsWith(board(0.03, 0.4, 0, 5, 4));
        expect(gameIn(talk, { fromSec: 0, toSec: 30 }, [PERSON]).panels).toEqual([]);
    });

    test("a board with pictures between its lines is one, and signs that come and go are none", () => {
        const at = [0.05, 0.12, 0.38, 0.79, 0.87];
        const lines = (lastsSec: number) =>
            at.map(
                (y, index): Fact => ({
                    kind: "screen-text",
                    atSec: 12 + index * 0.2,
                    toSec: 12 + index * 0.2 + lastsSec,
                    box: { x: 0.3, y, width: 0.36, height: 0.04 },
                    text: `line ${index}`,
                })
            );
        const panelsOf = (lastsSec: number) =>
            gameIn(factsWith(lines(lastsSec)), { fromSec: 0, toSec: 30 }, [PERSON]).panels;
        expect(panelsOf(8)).toHaveLength(1);
        expect(panelsOf(1)).toEqual([]);
    });

    test("a list in one corner and a ticker far below it are no board", () => {
        const list = [0.02, 0.05, 0.08].map((y) => ({ x: 0.01, y, width: 0.17, height: 0.02 }));
        const ticker = [0.02, 0.25, 0.65].map((x) => ({ x, y: 0.94, width: 0.2, height: 0.03 }));
        const facts = [...list, ...ticker].map(
            (box, index): Fact => ({
                kind: "screen-text",
                atSec: 4 + index * 0.1,
                toSec: 12,
                box,
                text: `line ${index}`,
            })
        );
        expect(gameIn(factsWith(facts), { fromSec: 0, toSec: 30 }, [PERSON]).panels).toEqual([]);
    });

    test("without a board it goes where the most moves, and nothing in the camera counts", () => {
        const COLUMNS = 16;
        const moving = (busy: (column: number, row: number) => boolean): Fact[] =>
            Array.from({ length: 30 }, (_, atSec) => ({
                kind: "motion",
                atSec,
                columns: COLUMNS,
                cells: Array.from({ length: COLUMNS * 9 }, (_, index) =>
                    busy(index % COLUMNS, Math.floor(index / COLUMNS)) ? "3c" : "01"
                ).join(""),
            }));
        const left = gameOf(moving((column) => column < 4));
        const camera = gameOf(moving((column, row) => column >= 12 && column < 15 && row >= 7));
        expect(left.x).toBeLessThan(0.1);
        expect(camera.x + camera.width / 2).toBeLessThan(0.6);
    });
});

describe("the stretches of a clip", () => {
    test("a correction by hand wins over the remembered one, and that one over what was found", () => {
        const remembered = sceneSpans({ facts: MOVED, known: [KNOWN] });
        expect(remembered[0]).toMatchObject({ by: "remembered", layout: "half", boxes: { camera: { width: 0.2 } } });
        expect(remembered[1]).toMatchObject({ by: "found", layout: null, known: null, boxes: { camera: BELOW } });
        const drawn = { ...WEBCAM, width: 0.15 };
        const choices = [{ fromSec: 0, toSec: 12, boxes: { camera: drawn }, layout: null }];
        const [first] = sceneSpans({ facts: MOVED, known: [KNOWN], choices });
        expect(first).toMatchObject({
            by: "hand",
            layout: null,
            sure: 1,
            boxes: { camera: drawn },
            found: { camera: WEBCAM },
        });
    });

    test("a scene that was only seen before changes nothing", () => {
        const seen = { ...KNOWN, boxes: {}, layout: null };
        const [first] = sceneSpans({ facts: MOVED, known: [seen] });
        expect(first).toMatchObject({ by: "found", layout: null, known: { id: "scene-1" }, boxes: { camera: WEBCAM } });
    });

    test("a border can be added, moved and taken away", () => {
        const times = (...changes: NonNullable<Parameters<typeof sceneSpans>[0]["changes"]>) =>
            sceneSpans({ facts: MOVED, changes }).map(({ fromSec, toSec }) => [fromSec, toSec]);
        expect(times({ kind: "add", atSec: 20 })).toEqual([
            [0, 12],
            [12, 20],
            [20, 30],
        ]);
        expect(times({ kind: "move", atSec: 12.2, toSec: 14 })).toEqual([
            [0, 14],
            [14, 30],
        ]);
        expect(times({ kind: "remove", atSec: 12 })).toEqual([[0, 30]]);
    });
});

describe("the layouts", () => {
    const boxes: PartBoxes = {
        camera: WEBCAM,
        game: null,
        "camera-2": BELOW,
        "game-2": { x: 0, y: 0, width: 0.4, height: 0.5 },
        detail: { x: 0.1, y: 0.6, width: 0.2, height: 0.2 },
        picture: { x: 0, y: 0, width: 1, height: 1 },
        "camera-person": { x: 0.1, y: 0.1, width: 0.4, height: 0.7 },
        "camera-person-2": { x: 0.5, y: 0.1, width: 0.4, height: 0.7 },
    };
    const placed = (row: (typeof LAYOUTS)[number], values: ParamValues = {}) =>
        partsOf(
            arrange({
                row,
                boxes,
                byHand: new Set(),
                values,
                facts: factsWith(heads(0, 30, () => HEAD)),
                span: { fromSec: 0, toSec: 30 },
                source: SOURCE,
                canvas: formatNamed(row.formats[0]).full,
            })
        );

    test("half and half is half, whatever height another layout left behind", () => {
        const half = LAYOUTS.find(({ id }) => id === "half");
        const split = LAYOUTS.find(({ id }) => id === "split");
        const camera = (row: (typeof LAYOUTS)[number] | undefined) =>
            row && placed(row, { height: 0.32 }).find(({ part }) => part === "camera")?.canvas.height;
        expect(camera(half)).toBeCloseTo(0.5, 1);
        expect(camera(split)).toBeCloseTo(0.32, 2);
    });

    // The stream as it is has no parts: nothing lies over it.
    test.each(LAYOUTS.filter(({ id }) => id !== "as-streamed").map((row) => [row.id, row] as const))(
        "%s stands inside both pictures and bends nothing",
        (_, row) => {
            const parts = placed(row);
            expect(parts.length).toBeGreaterThan(0);

            for (const { source, canvas, role } of parts) {
                for (const { x, y, width, height } of [source, canvas]) {
                    expect(Math.min(x, y)).toBeGreaterThanOrEqual(-0.001);
                    expect(Math.max(x + width, y + height)).toBeLessThanOrEqual(1.001);
                }

                const from = (source.width * SOURCE.width) / (source.height * SOURCE.height);
                const { full } = formatNamed(row.formats[0]);
                const to = (canvas.width * full.width) / (canvas.height * full.height);
                expect(role === "cover" ? 1 : from / to).toBeCloseTo(1, 1);
            }
        }
    );

    test("one that needs a second camera, a second game or a detail is blocked without it, in words", () => {
        const blocked = LAYOUTS.flatMap((row) => {
            const why = blockedBy(row, { camera: WEBCAM, game: FULL, picture: FULL });
            return why ? [[row.id, why]] : [];
        });
        expect(blocked.map(([id]) => id)).toEqual([
            ...["two-cameras", "two-people", "speaker", "two-games", "detail"],
            ...["two-halves", "two-windows"],
        ]);
        expect(blocked.every(([, why]) => why.endsWith("."))).toBe(true);
    });
});

describe("what the scenes of a clip are worked out from", () => {
    test("two boxes without any area share nothing, and no threshold meets a NaN", () => {
        expect(sharedArea({ x: 0.1, y: 0.1, width: 0, height: 0.2 }, { x: 0.1, y: 0.1, width: 0, height: 0.2 })).toBe(
            0
        );
    });

    test("a text that stays on the stream counts only in the stretches in which it is read", () => {
        const line: Fact = {
            kind: "screen-text",
            atSec: 15,
            toSec: 29,
            readings: 15,
            box: { x: 0.02, y: 0.02, width: 0.2, height: 0.03 },
            text: "alice 500",
        };
        expect(stillIn(factsWith([line]), { fromSec: 0, toSec: 10 }, [])).toEqual([]);
        expect(stillIn(factsWith([line]), { fromSec: 10, toSec: 20 }, [])).toHaveLength(1);
    });

    test("a cell of motion that lies under two windows is hidden once", () => {
        const motion: Fact = { kind: "motion", atSec: 1, columns: 2, cells: "ff00" };
        const left = { x: 0, y: 0, width: 0.5, height: 1 };
        const span = { fromSec: 0, toSec: 2 };
        expect(motionBeside(factsWith([motion]), span, [left, { ...left, width: 0.6 }])).toBe(0);
    });

    const board = (atSec: number, x: number, ys: number[], width = 0.3): Fact[] =>
        ys.map((y) => ({
            kind: "screen-text",
            atSec,
            toSec: atSec + 2,
            readings: 3,
            box: { x, y, width, height: 0.03 },
            text: "result",
        }));
    const panelsOf = (facts: Fact[]) => panelsIn(factsWith(facts), { fromSec: 0, toSec: 30 }, [], () => false);

    test("a board that closes and opens again later is two, not one that stands in between", () => {
        const rows = [0.2, 0.26, 0.32, 0.38];
        const panels = panelsOf([...board(1, 0.2, rows), ...board(21, 0.2, rows)]);
        expect(panels.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
            [0, 4],
            [20, 24],
        ]);
    });

    test("a board that together with the one before would fill the picture is kept as its own", () => {
        const panels = panelsOf([
            ...board(1, 0.035, [0.03, 0.25, 0.47, 0.74], 0.68),
            ...board(4, 0.285, [0.23, 0.45, 0.67, 0.94], 0.68),
        ]);
        expect(panels).toHaveLength(2);
    });

    test("a change between two stretches that are too short together stays where it was", () => {
        const facts = factsWith([scene(0, 0.1, WEBCAM, "camera-moved"), scene(0.1, 0.2, BELOW, "clip-ended")], 0.2);
        const spans = sceneSpans({ facts, changes: [{ kind: "move", atSec: 0.1, toSec: 0.1 }] });
        expect(spans.map(({ fromSec, toSec }) => [fromSec, toSec])).toEqual([
            [0, 0.1],
            [0.1, 0.2],
        ]);
    });

    test("an inherited camera goes on around the stretch that a choice of this shape takes", () => {
        const inherited = { fromSec: 0, toSec: 60, boxes: { camera: WEBCAM } };
        const own = { fromSec: 20, toSec: 30, layout: "half" as const };
        const { choices } = withOwn({ choices: [inherited], changes: [] }, { choices: [own], changes: [] });
        expect(choices.map(({ fromSec, toSec, boxes }) => [fromSec, toSec, boxes?.camera])).toEqual([
            [20, 30, WEBCAM],
            [0, 20, WEBCAM],
            [30, 60, WEBCAM],
        ]);
    });

    test("of two who both do nothing nobody is clearly meant", () => {
        // Four readings a second add up exactly, so both do exactly nothing.
        const still = (box: Box): Fact[] =>
            Array.from({ length: 8 }, (_, index) => ({ kind: "head", atSec: index / 4, box, mouthOpen: null }));
        const facts = factsWith([...still(HEAD), ...still({ ...HEAD, x: 0.2 })], 2);
        expect(meantAt(facts, 1)?.isClear).toBe(false);
    });

    test("a beat ends where he leaves the camera for the rest of the scene", () => {
        const facts = factsWith([scene(0, 20, WEBCAM, "clip-ended"), ...heads(0, 10, () => HEAD)], 20);
        const beats = beatsOf({ facts, scenes: sceneSpans({ facts }), kept: [{ fromSec: 0, toSec: 20 }] });
        expect(beats.map(({ seen }) => seen)).toEqual([1, 0]);
    });
});
