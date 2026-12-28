import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { applyGradeOp, type EditGrade, GRADE_PRESETS, gradeAt, gradeCases, gradeOpSchemas } from "./grade";

const source = { durationUs: 10_000_000 };
const apply = (project: { grade?: EditGrade; source: typeof source }, raw: unknown) =>
    applyGradeOp(project, gradeOpSchemas[0].or(gradeOpSchemas[1]).parse(raw));

describe("colour", () => {
    test("the whole movie takes only what is given, and a colour that changes nothing is gone", () => {
        const warm = apply({ source }, { op: "grade", warmth: 0.5 });
        expect(warm.grade?.all).toEqual({ exposure: 0, contrast: 1, saturation: 1, warmth: 0.5, tint: 0 });
        const grey = apply(warm, { op: "grade", saturation: 0 });
        expect([grey.grade?.all?.warmth, grey.grade?.all?.saturation]).toEqual([0.5, 0]);
        expect(apply(grey, { op: "grade", reset: true }).grade).toBeUndefined();
        expect(apply(grey, { op: "ungrade" }).grade).toBeUndefined();
    });

    test("a stretch starts from the whole, replaces it for its time, and a later one wins", () => {
        let project = apply({ source }, { op: "grade", warmth: 0.5 });
        project = apply(project, { op: "grade", from: 2, to: 5, saturation: 0 });
        project = apply(project, { op: "grade", from: "0:04", to: 20, exposure: 1 });
        const [first, second] = project.grade?.stretches ?? [];
        expect([first?.warmth, first?.saturation, second?.endUs]).toEqual([0.5, 0, 10_000_000]);
        expect(gradeAt(project.grade, 1_000_000)?.saturation).toBe(1);
        expect(gradeAt(project.grade, 3_000_000)?.saturation).toBe(0);
        expect(gradeAt(project.grade, 4_500_000)?.exposure).toBe(1);

        const moved = apply(project, { op: "grade", id: first?.id, to: 3, tint: 0.2 });
        expect(moved.grade?.stretches?.[0]).toMatchObject({ startUs: 2_000_000, endUs: 3_000_000, tint: 0.2 });
        expect(apply(moved, { op: "ungrade", id: second?.id }).grade?.stretches).toHaveLength(1);
        expect(() => apply(moved, { op: "ungrade", id: "none" })).toThrow(/no colour stretch/);
        expect(() => apply(moved, { op: "grade", from: 6 })).toThrow(/both/);
    });

    test("numbers outside their room are refused", () => {
        expect(() => apply({ source }, { op: "grade", saturation: 3 })).toThrow();
        expect(() => apply({ source }, { op: "grade", contrast: 0 })).toThrow();
    });

    test("each ready grade has a name of its own, and Original changes nothing", () => {
        expect(new Set(GRADE_PRESETS.map((row) => row.id)).size).toBe(GRADE_PRESETS.length);
        expect(gradeAt({ all: GRADE_PRESETS[0]?.values }, 0)).toBeUndefined();
    });

    test("the shared cases are the values this module gives now", () => {
        const stored = SafeJSON.parse(readFileSync(join(import.meta.dir, "grade.cases.json"), "utf8"), {
            strict: true,
        });
        expect(stored).toEqual(SafeJSON.parse(SafeJSON.stringify(gradeCases()), { strict: true }));
    });
});
