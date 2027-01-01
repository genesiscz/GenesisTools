import { z } from "zod";
import { recordingItemId } from "./item-ids";
import { sourceTimeSchema, timeToUs } from "./plan";

/**
 * Colour as data: five numbers for the whole movie, and five for a stretch of the SOURCE that wants its own. A stretch
 * replaces the whole for its time (the later of two that overlap wins), so what a person sets there is what shows. The
 * renderer (Render/Grade.swift) draws the numbers on the source picture: texts, layers and the frame keep their colour.
 * Absent, the movie plays as it was recorded.
 */

export const GRADE_KEYS = ["exposure", "contrast", "saturation", "warmth", "tint"] as const;
export type GradeKey = (typeof GRADE_KEYS)[number];

/** `rest` is the value that changes nothing. */
export const GRADE_RANGES: Readonly<Record<GradeKey, { min: number; max: number; rest: number }>> = {
    /** Stops of light. */
    exposure: { min: -2, max: 2, rest: 0 },
    contrast: { min: 0.5, max: 1.5, rest: 1 },
    /** 0 is grey. */
    saturation: { min: 0, max: 2, rest: 1 },
    /** Positive is warmer (towards amber), negative cooler. */
    warmth: { min: -1, max: 1, rest: 0 },
    /** Positive is towards magenta, negative towards green. */
    tint: { min: -1, max: 1, rest: 0 },
};

const value = (key: GradeKey) => z.number().min(GRADE_RANGES[key].min).max(GRADE_RANGES[key].max);

export const gradeValuesSchema = z
    .object({
        exposure: value("exposure").default(GRADE_RANGES.exposure.rest),
        contrast: value("contrast").default(GRADE_RANGES.contrast.rest),
        saturation: value("saturation").default(GRADE_RANGES.saturation.rest),
        warmth: value("warmth").default(GRADE_RANGES.warmth.rest),
        tint: value("tint").default(GRADE_RANGES.tint.rest),
    })
    .strict();
export type GradeValues = z.infer<typeof gradeValuesSchema>;

export const gradeStretchSchema = gradeValuesSchema.extend({
    id: z.string(),
    startUs: z.number().int().nonnegative(),
    endUs: z.number().int().positive(),
});
export type GradeStretch = z.infer<typeof gradeStretchSchema>;

export const STRETCHES_MAX = 40;

export const gradeSchema = z
    .object({
        /** The whole movie. */
        all: gradeValuesSchema.optional(),
        stretches: z.array(gradeStretchSchema).max(STRETCHES_MAX).optional(),
    })
    .strict();
export type EditGrade = z.infer<typeof gradeSchema>;

export const NEUTRAL: GradeValues = gradeValuesSchema.parse({});

export const isNeutral = (values: GradeValues) => GRADE_KEYS.every((key) => values[key] === NEUTRAL[key]);

/** The ready grades. The window shows each one on the frame that stands there; Render/Grade.swift has the same table. */
export const GRADE_PRESETS: ReadonlyArray<{ id: string; title: string; values: GradeValues }> = (
    [
        ["original", "Original", {}],
        ["bright", "Bright", { exposure: 0.4, contrast: 0.97 }],
        ["vivid", "Vivid", { saturation: 1.35, contrast: 1.12 }],
        ["warm", "Warm", { warmth: 0.45, saturation: 1.1 }],
        ["cool", "Cool", { warmth: -0.45, saturation: 1.05 }],
        ["drama", "Drama", { contrast: 1.3, exposure: -0.15, saturation: 0.9 }],
        ["faded", "Faded", { contrast: 0.82, saturation: 0.72, exposure: 0.15, warmth: 0.12 }],
        ["night", "Night lift", { exposure: 0.85, contrast: 0.9, saturation: 1.08 }],
        ["mono", "Black and white", { saturation: 0, contrast: 1.15 }],
    ] as const
).map(([id, title, values]) => ({ id, title, values: gradeValuesSchema.parse(values) }));

/** The values that draw at a source time; undefined when the picture is left as it is. */
export function gradeAt(grade: EditGrade | undefined, sourceUs: number): GradeValues | undefined {
    if (!grade) {
        return undefined;
    }

    const stretch = grade.stretches?.findLast((item) => sourceUs >= item.startUs && sourceUs < item.endUs);
    const found = stretch ? valuesOf(stretch) : grade.all;
    return found && !isNeutral(found) ? found : undefined;
}

export function valuesOf(item: GradeValues): GradeValues {
    return {
        exposure: item.exposure,
        contrast: item.contrast,
        saturation: item.saturation,
        warmth: item.warmth,
        tint: item.tint,
    };
}

const given = Object.fromEntries(GRADE_KEYS.map((key) => [key, value(key).optional()])) as Record<
    GradeKey,
    z.ZodOptional<z.ZodNumber>
>;

export const gradeOpSchemas = [
    /**
     * Colour. Without `from`/`to` and `id` it changes the whole movie; `from` and `to` (SOURCE seconds) make a stretch
     * with its own colour, which starts from the whole one; `id` changes or moves that stretch. A number that is not
     * given stays; `reset: true` starts from the movie as recorded. A whole colour that changes nothing is removed.
     */
    z
        .object({
            op: z.literal("grade"),
            ...given,
            reset: z.boolean().optional(),
            id: z.string().optional(),
            from: sourceTimeSchema.optional(),
            to: sourceTimeSchema.optional(),
        })
        .strict(),
    /** Removes a stretch; without `id`, the colour of the whole movie. */
    z.object({ op: z.literal("ungrade"), id: z.string().optional() }).strict(),
] as const;

export type GradeOp = z.infer<(typeof gradeOpSchemas)[number]>;

export const GRADE_OP_NAMES: ReadonlyArray<GradeOp["op"]> = ["grade", "ungrade"];

export function isGradeOp(op: { op: string }): op is GradeOp {
    return (GRADE_OP_NAMES as readonly string[]).includes(op.op);
}

interface GradeProject {
    grade?: EditGrade;
    source: { durationUs: number };
}

function without(grade: EditGrade): EditGrade | undefined {
    const all = grade.all && !isNeutral(grade.all) ? grade.all : undefined;
    const stretches = grade.stretches?.length ? grade.stretches : undefined;
    return all || stretches ? { ...(all ? { all } : {}), ...(stretches ? { stretches } : {}) } : undefined;
}

function noStretch(grade: EditGrade, id: string): Error {
    const known = grade.stretches?.map((item) => item.id).join(", ") || "none";
    return new Error(`no colour stretch ${id}; stretches: ${known}`);
}

function spanOf(project: GradeProject, from: number | string, to: number | string) {
    const startUs = timeToUs(from);
    const endUs = Math.min(timeToUs(to), project.source.durationUs);

    if (endUs <= startUs) {
        throw new RangeError(`a colour stretch ends after it starts and inside the movie (got ${from} to ${to})`);
    }

    return { startUs, endUs };
}

export function applyGradeOp<P extends GradeProject>(project: P, op: GradeOp): P {
    const grade: EditGrade = project.grade ?? {};

    if (op.op === "ungrade") {
        if (op.id === undefined) {
            const { all: _all, ...rest } = grade;
            return { ...project, grade: without(rest) };
        }

        if (!grade.stretches?.some((item) => item.id === op.id)) {
            throw noStretch(grade, op.id);
        }

        return { ...project, grade: without({ ...grade, stretches: grade.stretches.filter((i) => i.id !== op.id) }) };
    }

    const { op: _op, id, from, to, reset, ...numbers } = op;
    const changed = (before: GradeValues) =>
        gradeValuesSchema.parse({
            ...(reset ? NEUTRAL : before),
            ...Object.fromEntries(Object.entries(numbers).filter(([, number]) => number !== undefined)),
        });
    const stretches = grade.stretches ?? [];

    if (id !== undefined) {
        const found = stretches.find((item) => item.id === id);

        if (!found) {
            throw noStretch(grade, id);
        }

        const span =
            from === undefined && to === undefined
                ? {}
                : spanOf(project, from ?? found.startUs / 1e6, to ?? found.endUs / 1e6);
        const next = { ...found, ...changed(valuesOf(found)), ...span };
        return { ...project, grade: { ...grade, stretches: stretches.map((item) => (item.id === id ? next : item)) } };
    }

    if (from !== undefined || to !== undefined) {
        if (from === undefined || to === undefined) {
            throw new Error("a colour stretch needs both from and to");
        }

        if (stretches.length >= STRETCHES_MAX) {
            throw new RangeError(`an edit holds at most ${STRETCHES_MAX} colour stretches`);
        }

        const made = { id: recordingItemId("g"), ...changed(grade.all ?? NEUTRAL), ...spanOf(project, from, to) };
        return { ...project, grade: { ...grade, stretches: [...stretches, made] } };
    }

    return { ...project, grade: without({ ...grade, all: changed(grade.all ?? NEUTRAL) }) };
}

/** grade.cases.json: the ready grades and what draws at some times. Swift reads it and must say the same. */
export function gradeCases() {
    const grade: EditGrade = {
        all: gradeValuesSchema.parse({ warmth: 0.45, saturation: 1.1 }),
        stretches: [
            { id: "g1", startUs: 2_000_000, endUs: 5_000_000, ...gradeValuesSchema.parse({ saturation: 0 }) },
            { id: "g2", startUs: 4_000_000, endUs: 6_000_000, ...gradeValuesSchema.parse({ exposure: 1 }) },
            { id: "g3", startUs: 8_000_000, endUs: 9_000_000, ...NEUTRAL },
        ],
    };
    return {
        about: "grade.ts. Swift: EditProject.Grade.values(atSourceUs:) and GradeLook.presets (Render/Grade.swift).",
        ranges: GRADE_RANGES,
        presets: GRADE_PRESETS,
        grade,
        at: [0, 2_000_000, 4_500_000, 5_999_999, 6_000_000, 8_500_000, 9_000_000].map((us) => ({
            us,
            values: gradeAt(grade, us) ?? null,
        })),
    };
}
