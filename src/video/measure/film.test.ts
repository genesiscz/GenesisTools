import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { makeTempDir } from "@genesiscz/utils/paths";
import { editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { type Channel, type Clock, timeAt } from "@genesiscz/utils/video/measure/channel";
import { DETECTORS } from "@genesiscz/utils/video/measure/detectors";
import { gatherEvidence } from "@genesiscz/utils/video/measure/evidence";
import { runDetectors } from "@genesiscz/utils/video/measure/run";
import { rowOf } from "@genesiscz/utils/video/measure/say";
import { FILM_DEFAULTS, type FilmChoices, filmOf } from "./film";
import { saveFilm } from "./film-file";

const clock: Clock = { kind: "steps", fromSec: 0, stepSec: 0.02, count: 3000, windowSec: 0.064 };
const over = (name: Channel["name"], valueAt: (sec: number) => number): Channel => ({
    name,
    of: "sound",
    clock,
    values: Float64Array.from({ length: clock.kind === "steps" ? clock.count : 0 }, (_, i) =>
        valueAt(timeAt(clock, i))
    ),
    noise: 1,
});

/** One voice that speaks 0.7 s of each second around 120 Hz, and glides far higher at 20 s and at 41 s. */
const pitch = over("voice.pitch", (sec) => {
    if (sec % 1 > 0.7) {
        return Number.NaN;
    }

    const top = { 20: 90, 41: 72 }[Math.floor(sec)];
    return top === undefined
        ? 120 + 3 * Math.sin(sec * 9) + 4 * Math.sin(Math.floor(sec) * 2.3)
        : 120 + top * Math.sin((Math.PI * (sec % 1)) / 0.7);
});
const level = over("sound.level", (sec) => (sec % 1 > 0.7 ? -60 : -24 - 6 * Math.sin(sec * 31)));
const evidence = gatherEvidence({
    channels: [pitch, level],
    turns: [{ speaker: "A", fromSec: 0, toSec: 60 }],
    words: [],
    cuts: [],
});
const readings = runDetectors(
    DETECTORS.filter(({ id }) => id === "pitch" || id === "pitch-peak"),
    evidence,
    ["speaker:A"]
);
const film = (choices: Partial<FilmChoices> = {}) =>
    filmOf({
        movie: { path: "/movies/talk.mp4", width: 1920, height: 1080, durationSec: 60 },
        range: { fromSec: 0, toSec: 60 },
        evidence,
        readings,
        choices: { ...FILM_DEFAULTS, ...choices },
    });
const textsOf = (drawing: ReturnType<typeof film>["drawings"][string]) =>
    drawing.marks.flatMap((mark) => (mark.kind === "text" ? mark.spans.map(({ text }) => text) : []));

describe("the film", () => {
    test("plays all of the video once, and each chosen moment again and then still", () => {
        const { clips } = film().edit;
        const played = clips.filter(({ id }) => id.startsWith("play-"));
        expect(played.map(({ fromUs, toUs }) => [fromUs, toUs])).toEqual([
            [0, played[0].toUs],
            [played[0].toUs, played[1].toUs],
            [played[1].toUs, 60_000_000],
        ]);
        expect(clips.map(({ id, speed }) => [id.split("-")[0], speed])).toEqual([
            ["play", 1],
            ["again", 1],
            ["still", 0.02],
            ["play", 1],
            ["again", 1],
            ["still", 0.02],
            ["play", 1],
        ]);
    });

    test("shows a card only while its own moment plays again", () => {
        const { edit, drawings } = film();
        const media = edit.layers?.media ?? [];
        const ids = new Set(edit.clips.map(({ id }) => id));
        const cards = media.filter(({ id }) => id !== "panel");
        expect(cards.length).toBe(4);
        expect(cards.every(({ clips }) => clips?.every((id) => !id.startsWith("play-") && ids.has(id)))).toBe(true);
        expect(media.every(({ kind, file }) => kind === "drawing" && file in drawings)).toBe(true);
        // The recorder shows these beside the rows of its timeline.
        expect(media.slice(0, 3).map(({ name }) => name)).toEqual([
            "Curves",
            "Pitch peaks and range 0:20.4",
            "Pitch peaks and range 0:20.4, time left",
        ]);
    });

    test("says each number in the words of its row, and that nobody was judged", () => {
        const { edit, drawings } = film();
        const peak = readings.readings.find(({ when, shape }) => shape.kind === "event" && when.peakSec < 30);
        const row = peak && rowOf(peak, readings.baselines);
        const card = Object.entries(drawings).find(
            ([name]) => name.includes("card-pitch-peak") && name.includes("20.")
        );
        expect(
            row && card && [row.value, row.error, row.against].every((said) => textsOf(card[1]).includes(said ?? ""))
        ).toBe(true);
        expect(textsOf(drawings["film/panel.drawing.json"])).toContain("Measured, not judged");
        expect(edit.cards?.end?.text).toBe("These readings cannot tell whether someone lied.");
    });

    test("keeps the id of a layer over two runs, so that a card stays where a person put it", () => {
        const ids = () => film().edit.layers?.media.map(({ id }) => id);
        expect(ids()).toEqual(ids());
    });

    test("has as many moments as somebody wants, and the chosen ones win", () => {
        expect(film({ closeUps: 0 }).edit.clips).toHaveLength(1);
        expect(film({ closeUps: 1 }).edit.clips.map(({ id }) => id.includes("20."))).toEqual([
            false,
            true,
            true,
            false,
        ]);
        const later = readings.readings.filter(({ shape, when }) => shape.kind === "event" && when.peakSec > 30);
        const chosen = film({ closeUps: 0, shown: later.map(({ id }) => id) });
        expect(chosen.edit.clips.filter(({ id }) => id.startsWith("still-"))).toHaveLength(1);
    });

    test("draws the line between the eyes on the picture, and the way of a thing through its flight", () => {
        const frames: Clock = {
            kind: "frames",
            atSec: Float64Array.from({ length: 1500 }, (_, i) => i / 25),
            isRepeat: new Uint8Array(1500),
            shots: [{ fromSec: 0, toSec: 60 }],
        };
        const seen = (name: Channel["name"], of: Channel["of"], valueAt: (sec: number) => number): Channel => ({
            name,
            of,
            clock: frames,
            values: frames.atSec.map(valueAt),
            noise: 0.001,
        });
        const leans = (sec: number) => sec >= 36 && sec < 37;
        const made = gatherEvidence({
            channels: [
                seen("face.tilt", "face:1", (sec) => (leans(sec) ? 25 : 2 * Math.sin(sec * 0.9))),
                seen("face.width", "face:1", () => 300),
                seen("eye.left.x", "face:1", () => 0.4),
                seen("eye.left.y", "face:1", () => 0.3),
                seen("eye.right.x", "face:1", () => 0.5),
                seen("eye.right.y", "face:1", (sec) => (leans(sec) ? 0.38 : 0.3)),
                seen("thing.height", "thing:ball", (sec) => Math.max(0, 5 * (sec - 10) - 4.905 * (sec - 10) ** 2)),
                seen("point.x", "thing:ball", (sec) => 960 + 10 * (sec - 10)),
                seen("point.y", "thing:ball", () => 540),
            ],
            length: { pixels: 100, pixelsError: 1, metres: 1, metresError: 0.01, source: "a ruler" },
        });
        const both = runDetectors(
            DETECTORS.filter(({ id }) => id === "tilt" || id === "fall"),
            made,
            ["face:1", "thing:ball"]
        );
        const { edit, drawings } = filmOf({
            movie: { path: "/movies/talk.mp4", width: 1920, height: 1080, durationSec: 60 },
            range: { fromSec: 0, toSec: 60 },
            evidence: made,
            readings: both,
            choices: FILM_DEFAULTS,
        });
        const layers = edit.layers?.media.filter(({ on }) => on === "picture") ?? [];
        const outlineOf = (id: string) => {
            const [mark] = Object.entries(drawings).find(([name]) => name.includes(`picture-${id}`))?.[1].marks ?? [];
            return mark?.kind === "outline" ? mark : undefined;
        };
        expect(layers.every(({ clips }) => clips?.every((id) => !id.startsWith("play-")))).toBe(true);
        expect(outlineOf("tilt")?.label?.[0].text).toBe("25.0 deg");
        expect(outlineOf("tilt")?.points).toContainEqual([
            [0.4, 0.3],
            [0.5, 0.38],
        ]);
        const way = outlineOf("fall")?.points ?? [];
        expect(way.at(-1)?.length).toBe(way.length);
        expect(way[0]?.[0][0]).toBeCloseTo(0.5, 1);
    });

    test("is high enough to be read when the video is small, and is not made with nothing to show", () => {
        const input = {
            movie: { path: "/movies/talk.mp4", width: 480, height: 360, durationSec: 60 },
            range: { fromSec: 0, toSec: 60 },
            evidence,
            readings,
            choices: FILM_DEFAULTS,
        };
        expect(filmOf(input).edit.export.size).toEqual({ height: 1080 });
        expect(film().edit.export.size).toBeUndefined();
        expect(() => filmOf({ ...input, readings: { ...readings, readings: [] } })).toThrow("nothing to show");
    });

    test("has no everyday reasons and no countdown when they are off", () => {
        const plain = film({ meanings: "off", countdown: false });
        const texts = Object.values(plain.drawings).flatMap(textsOf);
        expect(texts).not.toContain("Everyday reasons for the same");
        expect(Object.values(film().drawings).flatMap(textsOf)).toContain("Everyday reasons for the same");
        expect(Object.keys(plain.drawings)).not.toContain("film/countdown.drawing.json");
    });
});

describe("the film that is saved", () => {
    const folder = makeTempDir("readout-film-");
    afterAll(() => rmSync(folder, { recursive: true, force: true }));
    const load = (path: string) =>
        editProjectSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

    test("is written anew as long as nobody changed it", () => {
        expect(saveFilm(folder, film()).kept).toBeNull();
        expect(saveFilm(folder, film({ closeUps: 1 })).kept).toBeNull();
    });

    test("is kept when a person changed it, and what was moved or deleted is so in the new one too", () => {
        const { edit: path } = saveFilm(folder, film());
        const mine = load(path);
        const [first, second] = (mine.layers?.media ?? []).filter(({ id }) => id.startsWith("card-"));
        const media = (mine.layers?.media ?? [])
            .filter(({ id }) => id !== second.id)
            .map((layer) => (layer.id === first.id ? { ...layer, x: 0.2, opacity: 0.5 } : layer));
        writeFileSync(path, SafeJSON.stringify({ ...mine, clips: mine.clips.slice(1), layers: { order: [], media } }));

        const { kept } = saveFilm(folder, film());
        expect(kept?.endsWith("film-2.edit.json")).toBe(true);
        expect(load(kept ?? "").clips).toHaveLength(mine.clips.length - 1);

        const next = load(path);
        expect(next.clips).toHaveLength(mine.clips.length);
        expect(next.layers?.media.find(({ id }) => id === first.id)).toMatchObject({ x: 0.2, opacity: 0.5 });
        expect(next.layers?.media.some(({ id }) => id === second.id)).toBe(false);
        expect(saveFilm(folder, film()).kept?.endsWith("film-3.edit.json")).toBe(true);
    });
});
