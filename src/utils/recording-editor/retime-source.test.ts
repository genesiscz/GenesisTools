import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { editProjectSchema } from "./project";
import { retimeRecord, retimeSource, type Stretch } from "./retime-source";

const s = 1_000_000;
const edit = editProjectSchema.parse({
    source: { video: "movie.mp4", durationUs: 12 * s, width: 1080, height: 1920 },
    clips: [{ id: "c1", fromUs: 0, toUs: 12 * s }],
    zooms: [
        { id: "z1", startUs: s, endUs: 2 * s },
        { id: "z2", startUs: 9 * s, endUs: 10 * s },
    ],
    texts: [
        { id: "t1", startUs: 5 * s, endUs: 7 * s, text: "by hand", x: 0.5, y: 0.2 },
        {
            id: "t2",
            startUs: 8 * s,
            endUs: 10 * s,
            text: "two words",
            x: 0.5,
            y: 0.2,
            words: [
                { fromUs: 8 * s, toUs: 9 * s },
                { fromUs: 9 * s, toUs: 10 * s },
            ],
            track: [{ atUs: 8 * s, x: 0.5, y: 0.2 }],
        },
    ],
    markers: [{ id: "m1", atUs: 8.5 * s, label: "here" }],
    shapes: [
        {
            id: "s1",
            kind: "box",
            startUs: 8 * s,
            endUs: 9 * s,
            x1: 0.1,
            y1: 0.1,
            x2: 0.4,
            y2: 0.4,
            track: [
                { atUs: 8 * s, x: 0.1, y: 0.1, width: 0.3, height: 0.3 },
                { atUs: 9 * s, x: 0.2, y: 0.1, width: 0.3, height: 0.3 },
            ],
        },
    ],
    transcript: { fixes: { "0": "first line by hand", "4000": "middle line by hand", "8000": "last line by hand" } },
    frame: {
        layout: {
            focusTrack: [
                { atUs: 0, x: 0.5, y: 0.5 },
                { atUs: 11 * s, x: 0.4, y: 0.5 },
            ],
        },
    },
    audio: {
        voiceovers: [
            { id: "v1", atUs: 8 * s, file: "duck.wav", durationUs: s },
            { id: "v2", atUs: 0.2 * s, card: "end", file: "a.wav", durationUs: s },
        ],
    },
});
/** Three sentences of 4 s. The middle one gets other words and 1.5 s more; a new one of 2 s comes before the last. */
const LONGER: Stretch[] = [
    { was: [0, 4 * s], now: [0, 4 * s] },
    { was: [4 * s, 8 * s], now: [4 * s, 9.5 * s], newWords: true },
    { was: null, now: [9.5 * s, 11.5 * s] },
    { was: [8 * s, 12 * s], now: [11.5 * s, 15.5 * s] },
];
const sec = (us: number | undefined) => (us ?? Number.NaN) / s;
const spans = (items: ReadonlyArray<{ startUs: number; endUs: number }> | undefined) =>
    (items ?? []).map((item) => [sec(item.startUs), sec(item.endUs)]);

describe("an edit on a movie that was built again", () => {
    test("a camera path with every point in a deleted stretch goes, and the edit stays valid", () => {
        const walked = editProjectSchema.parse({
            ...edit,
            frame: { layout: { focusTrack: [{ atUs: 5 * s, x: 0.5, y: 0.5 }] } },
        });
        const deleted: Stretch[] = [
            { was: [0, 4 * s], now: [0, 4 * s] },
            { was: [4 * s, 8 * s], now: null },
            { was: [8 * s, 12 * s], now: [4 * s, 8 * s] },
        ];
        const { edit: next, lost } = retimeSource(walked, deleted, { ...walked.source, durationUs: 8 * s });
        expect(next.frame?.layout?.focusTrack).toBeUndefined();
        expect(lost).toContain("a point of the camera path");
    });

    test("everything moves with its sentence, and a corrected caption of changed words is named as lost", () => {
        const { edit: next, lost } = retimeSource(edit, LONGER, { ...edit.source, durationUs: 15.5 * s });
        expect(next.clips.map((clip) => [sec(clip.fromUs), sec(clip.toUs)])).toEqual([[0, 15.5]]);
        expect(spans(next.zooms)).toEqual([
            [1, 2],
            [12.5, 13.5],
        ]);
        expect(spans(next.texts)).toEqual([
            [5, 7],
            [11.5, 13.5],
        ]);
        expect(next.texts?.[1]?.words?.map((word) => [sec(word.fromUs), sec(word.toUs)])).toEqual([
            [11.5, 12.5],
            [12.5, 13.5],
        ]);
        expect(next.texts?.[1]?.track?.map((key) => sec(key.atUs))).toEqual([11.5]);
        expect(next.markers?.map((item) => sec(item.atUs))).toEqual([12]);
        expect(next.shapes?.[0]?.track?.map((key) => sec(key.atUs))).toEqual([11.5, 12.5]);
        expect(next.frame?.layout?.focusTrack?.map((key) => sec(key.atUs))).toEqual([0, 14.5]);
        // A sound on a card counts from the card.
        expect(next.audio.voiceovers?.map((item) => sec(item.atUs))).toEqual([11.5, 0.2]);
        expect(next.transcript?.fixes).toEqual({ "0": "first line by hand", "11500": "last line by hand" });
        expect(lost).toEqual(['the corrected caption "middle line by hand"']);
    });

    test("what stood on a sentence that is gone is left out and named", () => {
        const without: Stretch[] = [
            { was: [0, 4 * s], now: [0, 4 * s] },
            { was: [4 * s, 8 * s], now: null },
            { was: [8 * s, 12 * s], now: [4 * s, 8 * s] },
        ];
        const zooms = [
            { ...edit.zooms[0], startUs: 5 * s, endUs: 6 * s },
            { ...edit.zooms[1], startUs: 7 * s, endUs: 9 * s },
        ];
        const cut = retimeSource({ ...edit, zooms }, without, { ...edit.source, durationUs: 8 * s });
        expect(spans(cut.edit.zooms)).toEqual([[4, 5]]);
        expect(cut.edit.clips.map((clip) => [sec(clip.fromUs), sec(clip.toUs)])).toEqual([[0, 8]]);
        expect(cut.lost).toEqual(['the corrected caption "middle line by hand"', "a zoom", "a text"]);
    });

    test("a saved copy moves the same way, and a color that is called to stays a color", () => {
        expect(retimeRecord({ id: "z2", startUs: 9 * s, endUs: 10 * s, scale: 1.4 }, LONGER)).toEqual({
            id: "z2",
            startUs: 12.5 * s,
            endUs: 13.5 * s,
            scale: 1.4,
        });
        const saved: unknown = { atSec: 9, toSec: 10, ops: [{ op: "zoom", from: "0:09", to: 10 }] };
        expect(retimeRecord(saved, LONGER)).toEqual({
            atSec: 12.5,
            toSec: 13.5,
            ops: [{ op: "zoom", from: 12.5, to: 13.5 }],
        });
        const look = { op: "look", id: "own", look: { fill: { color: "#FF5FA8", to: "#FF9A3D" } } };
        expect(retimeRecord(look, LONGER)).toEqual(look);
    });

    test("every time field of the schema is one that is moved here or one that is a length", () => {
        const found = new Set<string>();
        const walk = (node: unknown, path: string): void => {
            if (!node || typeof node !== "object") {
                return;
            }

            const {
                properties = {},
                items,
                additionalProperties,
                anyOf = [],
                allOf = [],
                oneOf = [],
            } = node as Record<string, never>;

            for (const [key, value] of Object.entries(properties)) {
                if (/Us$/.test(key)) {
                    found.add(`${path}.${key}`.slice(1));
                }

                walk(value, `${path}.${key}`);
            }

            walk(items, `${path}[]`);
            walk(additionalProperties, `${path}{}`);

            for (const item of [...anyOf, ...allOf, ...oneOf]) {
                walk(item, path);
            }
        };
        walk(z.toJSONSchema(editProjectSchema, { unrepresentable: "any", io: "output" }), "");
        const moved = [
            "clips[].fromUs",
            "clips[].toUs",
            "frame.layout.focusTrack[].atUs",
            "markers[].atUs",
            "texts[].words[].fromUs",
            "texts[].words[].toUs",
            "audio.voiceovers[].atUs",
        ];
        const pairs = [
            "zooms",
            "texts",
            "shapes",
            "redactions",
            "layers.media",
            "grade.stretches",
            "lens.items",
            "camera.hidden",
            "audio.lanes[].mutedRanges",
        ].flatMap((list) => [`${list}[].startUs`, `${list}[].endUs`]);
        const tracks = ["zooms", "texts", "shapes", "redactions", "layers.media"].map(
            (list) => `${list}[].track[].atUs`
        );
        // How long a sound is, where it begins in its own file, and what a part export knows about the whole.
        const lengths = [
            "source.durationUs",
            "audio.voiceovers[].durationUs",
            "audio.voiceovers[].skipUs",
            "audio.music.inWhole.atUs",
            "audio.music.inWhole.lengthUs",
        ];
        expect([...found].sort()).toEqual([...moved, ...pairs, ...tracks, ...lengths].sort());
    });
});

describe("the order in which an edit plays, on a movie that was built again", () => {
    const same: Stretch[] = [0, 4, 8].map((from) => ({
        was: [from * s, (from + 4) * s],
        now: [from * s, (from + 4) * s],
    }));
    const clips = (parts: Array<[number, number]>) =>
        parts.map(([from, to], index) => ({ id: `c${index}`, fromUs: from * s, toUs: to * s, speed: 1 }));
    const played = (parts: Array<[number, number]>, stretches: readonly Stretch[] = same, seconds = 12) =>
        retimeSource({ ...edit, clips: clips(parts) }, stretches, {
            ...edit.source,
            durationUs: seconds * s,
        }).edit.clips.map((clip) => [sec(clip.fromUs), sec(clip.toUs)]);

    test("an order that a person made stays, and a new stretch comes after what stands before it", () => {
        const own: Array<[number, number]> = [
            [8, 12],
            [0, 4],
            [4, 8],
        ];
        expect(played(own)).toEqual(own);

        const grown: Stretch[] = [
            { was: [0, 4 * s], now: [0, 4 * s] },
            { was: null, now: [4 * s, 6 * s] },
            { was: [4 * s, 8 * s], now: [6 * s, 10 * s] },
            { was: [8 * s, 12 * s], now: [10 * s, 14 * s] },
        ];
        expect(played(own, grown, 14)).toEqual([
            [10, 14],
            [0, 4],
            [4, 6],
            [6, 10],
        ]);
    });

    test("an edit that played the movie in its own order plays the new movie in the new one's", () => {
        const swapped: Stretch[] = [
            { was: [0, 4 * s], now: [4 * s, 8 * s] },
            { was: [4 * s, 8 * s], now: [0, 4 * s] },
        ];
        expect(
            played(
                [
                    [0, 4],
                    [4, 8],
                ],
                swapped,
                8
            )
        ).toEqual([
            [0, 4],
            [4, 8],
        ]);
    });

    test("a saved copy keeps what the edit keeps of a span that began in a stretch that is gone", () => {
        const without: Stretch[] = [
            { was: [0, 4 * s], now: [0, 4 * s] },
            { was: [4 * s, 8 * s], now: null },
            { was: [8 * s, 12 * s], now: [4 * s, 8 * s] },
        ];

        expect(retimeRecord({ id: "z2", startUs: 7 * s, endUs: 9 * s }, without)).toEqual({
            id: "z2",
            startUs: 4 * s,
            endUs: 5 * s,
        });
        expect(retimeRecord<unknown>({ op: "cut", from: 3, to: "0:05" }, without)).toEqual({
            op: "cut",
            from: 3,
            to: 4,
        });
        expect(retimeRecord([{ startUs: 5 * s, endUs: 7 * s }], without)).toEqual([]);
        const words = [
            { fromUs: 5 * s, toUs: 6 * s },
            { fromUs: 9 * s, toUs: 10 * s },
        ];
        expect(retimeRecord<unknown>({ startUs: 5 * s, endUs: 10 * s, words }, without)).toEqual({
            startUs: 4 * s,
            endUs: 6 * s,
        });
    });
});
