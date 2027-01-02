import { expect, test } from "bun:test";
import { type DrawingDraft, drawingSchema } from "./drawing";
import { mediaLayerSchema } from "./layers";
import { cutRange, editProjectSchema, splitAt } from "./project";

const curve = {
    kind: "curve",
    as: "line",
    atUs: [0, 20_000, 40_000],
    values: [119, null, 125],
    low: 80,
    high: 230,
    shows: { fromUs: 0, toUs: 40_000 },
    box: [0, 0.8, 1, 0.2],
    color: "#B8F84A",
} satisfies DrawingDraft["marks"][number];

const problemsOf = (mark: unknown): string[] =>
    drawingSchema.safeParse({ version: 1, marks: [mark] }).error?.issues.map(({ message }) => message) ?? [];

test("a value that nobody could read stays null and is no zero", () => {
    const { marks } = drawingSchema.parse({ version: 1, marks: [curve] });
    expect(marks[0]).toMatchObject({ values: [119, null, 125] });
});

test("a drawing that could not be painted is refused with its reason", () => {
    expect(problemsOf({ ...curve, values: [119] })).toEqual(["3 times and 1 values"]);
    expect(problemsOf({ ...curve, atUs: [0, 40_000, 20_000] })).toEqual(["the times do not rise"]);
    expect(problemsOf({ ...curve, low: 230, high: 80 })).toEqual(["the low end is not under the high end"]);
    expect(problemsOf({ ...curve, box: [0.5, 0, 0.6, 0.2] })).toEqual(["the box leaves the canvas"]);
    expect(problemsOf({ ...curve, color: "green" })).toEqual(["a color is #rrggbb or #rrggbbaa"]);
    expect(problemsOf({ ...curve, shows: { fromUs: 5, toUs: 5 } })).toEqual(["a range ends before it starts"]);
    expect(problemsOf({ ...curve, lie: 0.7 })).toHaveLength(1);
});

test("a drawing of one clip shows in both pieces when that clip is split or cut", () => {
    const layer = { id: "card", kind: "drawing", file: "card.drawing.json", startUs: 0, endUs: 10_000_000 };
    const edit = editProjectSchema.parse({
        source: { video: "/tmp/talk.mp4", durationUs: 10_000_000, width: 640, height: 360 },
        clips: [
            { id: "plays", fromUs: 0, toUs: 4_000_000 },
            { id: "again", fromUs: 2_000_000, toUs: 9_000_000 },
        ],
        layers: {
            media: [
                mediaLayerSchema.parse({ ...layer, clips: ["again"] }),
                mediaLayerSchema.parse({ ...layer, id: "panel" }),
            ],
        },
    });
    const split = splitAt(edit, 6_000_000);
    expect(split.clips.map(({ id }) => id).slice(0, 2)).toEqual(["plays", "again"]);
    expect(split.layers?.media[0].clips).toEqual(["again", split.clips[2].id]);
    expect(split.layers?.media[1].clips).toBeUndefined();

    const cut = cutRange(edit, 5_000_000, 6_000_000);
    expect(cut.layers?.media[0].clips).toEqual(["again", cut.clips[2].id]);
});
