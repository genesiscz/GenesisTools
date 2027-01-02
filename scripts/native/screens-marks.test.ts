import { describe, expect, test } from "bun:test";
import { marksFrom, type NamedTree } from "./screens-marks";

const tree: NamedTree = {
    window: { width: 400, height: 300 },
    nodes: [
        { role: "AXWindow", name: "Music", frame: { x: 0, y: 0, w: 400, h: 300 } },
        { name: "Music", frame: { x: 100, y: 50, w: 60, h: 20 } },
        { name: "Keep it out", frame: { x: 100, y: 80, w: 90, h: 20 } },
        { identifier: "clips.levels", name: "Level", frame: { x: 10, y: 200, w: 40, h: 10 } },
        { name: "Edge", frame: { x: 390, y: 290, w: 20, h: 20 } },
        { name: "Hidden", frame: { x: 5, y: 5, w: 0, h: 0 } },
    ],
};
const picture = { width: 800, height: 600 };

describe("marks from the names of the controls", () => {
    test("is the frame with its margin at the scale of the picture", () => {
        const [mark] = marksFrom(tree, [{ names: ["Music"], label: "New: music", kind: "new" }], picture);
        expect(mark).toEqual({ x: 190, y: 90, w: 140, h: 60, label: "New: music", kind: "new" });
    });

    test("covers every name of one mark, and reads identifiers and beginnings", () => {
        const [both] = marksFrom(tree, [{ names: ["Music", "Keep*"], label: "a", kind: "changed" }], picture);
        expect(both).toMatchObject({ x: 190, y: 90, w: 200, h: 120 });
        const [byId] = marksFrom(tree, [{ names: ["clips.levels"], label: "b", kind: "look" }], picture);
        expect(byId).toMatchObject({ x: 10, y: 390, w: 100, h: 40 });
    });

    test("is only the first control on request, and reaches further down when the words do", () => {
        const spec = { names: ["Music", "Keep*"], label: "e", kind: "new" as const };
        const marks = marksFrom(tree, [{ ...spec, isFirst: true, foot: 10 }], picture);
        expect(marks).toHaveLength(1);
        expect(marks[0]).toMatchObject({ x: 190, y: 90, w: 140, h: 80, label: "e" });
    });

    test("stays inside the picture", () => {
        const [mark] = marksFrom(tree, [{ names: ["Edge"], label: "c", kind: "new" }], picture);
        expect(mark).toMatchObject({ x: 770, y: 570, w: 30, h: 30 });
    });

    test("fails on a name that is not there, also when it has no size", () => {
        const spec = [{ names: ["Music", "Hidden", "Gone"], label: "d", kind: "new" as const }];
        expect(() => marksFrom(tree, spec, picture)).toThrow("Hidden, Gone");
    });
});
