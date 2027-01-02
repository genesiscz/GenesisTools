import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { formatLocalDate } from "@genesiscz/utils/date";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { slugify } from "@genesiscz/utils/string";
import {
    CHANNELS,
    type Channel,
    type ChannelName,
    type SensorId,
    type Span,
} from "@genesiscz/utils/video/measure/channel";
import { type Mark, PROPERTY_IDS } from "@genesiscz/utils/video/measure/marks";
import { subjectSchema } from "@genesiscz/utils/video/measure/reading";
import { type ReadingsFile, readingsFileSchema } from "@genesiscz/utils/video/measure/run";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { z } from "zod";
import { filledSchema } from "./judge/blank";
import { readoutCommand } from "./name";
import { RECIPE_IDS } from "./recipes";
import type { Sensed, Sensor, SensorAsk } from "./sensors/types";

/** More than this needs a range that somebody chose. */
export const LONGEST_WITHOUT_RANGE_SEC = 20 * 60;

const real = z.number().finite();
const spanSchema = z.object({ fromSec: real.nonnegative(), toSec: real.nonnegative() });

/** What a person or an agent said about the movie. A run changes none of it. */
export const analysisSchema = z.object({
    version: z.literal(1),
    id: z.string(),
    movie: z.object({ path: z.string(), mark: z.string(), durationSec: real.positive() }),
    range: spanSchema,
    recipe: z.enum(RECIPE_IDS),
    people: z.record(z.string(), z.object({ name: z.string().optional(), face: z.number().int().optional() })),
    speakers: z.number().int().min(1).max(6).nullable(),
    wordsFile: z.string().nullable(),
    points: z.array(z.object({ name: z.string(), x: real, y: real, atSec: real.nonnegative(), still: z.boolean() })),
    /** Where the background stands still: x, y, width, height in pixels. */
    area: z.tuple([real, real, real.positive(), real.positive()]).nullable().default(null),
    lengths: z.array(
        z.object({
            of: z.string(),
            atSec: real.nonnegative(),
            line: z.tuple([real, real, real, real]),
            metres: real.positive(),
            metresError: real.nonnegative(),
            source: z.string(),
        })
    ),
    baselines: z.record(z.string(), z.array(spanSchema)),
    shown: z.array(z.string()),
});
export type Analysis = z.infer<typeof analysisSchema>;

export const noteSchema = z.object({
    reading: z.string().min(1),
    text: z.string().min(1),
    by: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("person") }),
        z.object({ kind: z.literal("model"), model: z.string().min(1) }),
    ]),
});
export type Note = z.infer<typeof noteSchema>;

const writerSchema = noteSchema.shape.by;

export const markSchema = z.object({
    id: z.string().min(1),
    property: z.enum(PROPERTY_IDS),
    passages: z
        .array(z.object({ quote: z.string().min(1), fromSec: real, toSec: real, speaker: z.string().nullable() }))
        .min(1)
        .max(2),
    by: writerSchema,
    agreed: z.boolean().nullable(),
    source: z.url().optional(),
}) satisfies z.ZodType<Mark>;

export const fairAnswerSchema = z.object({
    answer: z.enum(["yes", "no", "unknown"]),
    because: z.string(),
    by: writerSchema,
    at: z.string(),
    /** A person agreed with what a model answered. Without it, that answer opens no meter. */
    agreed: z.boolean().default(false),
});
export type FairAnswer = z.infer<typeof fairAnswerSchema>;

/** A question about a fair comparison that nobody answered for sure. */
export const openQuestionSchema = z.object({
    id: z.string(),
    asks: z.string(),
    because: z.string(),
    /** What a model answered, when no person agreed yet. */
    offered: z.string().nullable(),
});
export type OpenQuestion = z.infer<typeof openQuestionSchema>;

export const questionSchema = openQuestionSchema.extend({ answer: z.enum(["yes", "no"]).nullable() });
export type Question = z.infer<typeof questionSchema>;

export const watchSchema = z.object({ label: z.string(), why: z.string(), by: writerSchema });

/** A moment whose truth a person knows from outside the movie; the meter is tested on these. */
export const truthSchema = z.object({
    moment: z.string().min(1),
    truth: z.enum(["lie", "true"]),
    source: z.string().min(1),
    at: z.string(),
});
export type Truth = z.infer<typeof truthSchema>;

/** What a judging model wrote into the blanks, and what the checks refused. */
export const judgementSchema = z.object({
    by: writerSchema,
    at: z.string(),
    filled: filledSchema,
    refused: z.array(z.object({ place: z.string(), because: z.array(z.string()) })),
    /** Where the file that was filled in held other values than the analysis. */
    changed: z.array(z.string()),
});
export type Judgement = z.infer<typeof judgementSchema>;

/** All that somebody said about an analysis. None of it is a measurement. */
const notesSchema = z.object({
    version: z.literal(1),
    notes: z.array(noteSchema).default([]),
    marks: z.array(markSchema).default([]),
    /** By subject and question. */
    fairness: z.record(z.string(), z.record(z.string(), fairAnswerSchema)).default({}),
    watch: z.array(watchSchema).default([]),
    truths: z.array(truthSchema).default([]),
    judgements: z.array(judgementSchema).default([]),
});
export type Notes = z.infer<typeof notesSchema>;

const valuesSchema = z.array(real.nullable());
const channelSchema = z.object({
    name: z.enum(Object.keys(CHANNELS) as [ChannelName, ...ChannelName[]]),
    of: subjectSchema,
    clock: z.discriminatedUnion("kind", [
        z.object({
            kind: z.literal("steps"),
            fromSec: real,
            stepSec: real.positive(),
            count: z.number().int().nonnegative(),
            windowSec: real,
        }),
        z.object({
            kind: z.literal("frames"),
            atSec: z.array(real),
            isRepeat: z.array(z.number().int()),
            shots: z.array(spanSchema),
        }),
    ]),
    values: valuesSchema,
    noise: real.nonnegative(),
});
const sensedSchema = z.object({
    version: z.literal(1),
    sensor: z.string(),
    sensorVersion: z.number().int(),
    channels: z.array(channelSchema),
    words: z
        .array(
            z.object({
                fromSec: real,
                toSec: real,
                text: z.string(),
                estimated: z.boolean(),
                speaker: z.string().nullable(),
            })
        )
        .optional(),
    turns: z.array(z.object({ fromSec: real, toSec: real, speaker: z.string() })).optional(),
    outlines: z.string().optional(),
});

const speedsSchema = z.object({
    version: z.literal(1),
    sensors: z.record(z.string(), z.object({ workPerMinute: real.nonnegative() })),
});

/** Step n turns version n + 1 of a saved file into version n + 2. The loader runs them before the schema. */
export type Migration = (old: Record<string, unknown>) => Record<string, unknown>;

export const MIGRATIONS = {
    analysis: [],
    sensed: [],
    readings: [],
    notes: [],
    speeds: [],
} satisfies Record<string, readonly Migration[]>;

const versionedSchema = z.looseObject({ version: z.number().int().positive() });

export function loadSaved<T>(path: string, schema: z.ZodType<T>, migrations: readonly Migration[]): T | null {
    if (!existsSync(path)) {
        return null;
    }

    let saved: Record<string, unknown> = versionedSchema.parse(
        SafeJSON.parse(readFileSync(path, "utf8"), { strict: true })
    );

    for (const migrate of migrations.slice(Number(saved.version) - 1)) {
        saved = migrate(saved);
    }

    return schema.parse(saved);
}

const write = (path: string, data: unknown): void => atomicWriteFileSync(path, SafeJSON.stringify(data, null, 2));

export const measureRoot = (): string => toolDataDir("video", "measure");
export const analysisDir = (id: string): string => join(measureRoot(), id);
const analysisPath = (id: string) => join(analysisDir(id), "analysis.json");
const readingsPath = (id: string) => join(analysisDir(id), "readings.json");
const notesPath = (id: string) => join(analysisDir(id), "notes.json");
const speedsPath = () => join(measureRoot(), "speeds.json");

export function loadAnalysis(id: string): Analysis | null {
    return loadSaved(analysisPath(id), analysisSchema, MIGRATIONS.analysis);
}

export function saveAnalysis(analysis: Analysis): void {
    write(analysisPath(analysis.id), analysisSchema.parse(analysis));
}

/** Newest first. A folder whose file cannot be read is left out and logged. */
export function listAnalyses(): Analysis[] {
    const root = measureRoot();

    if (!existsSync(root)) {
        return [];
    }

    return readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(analysisPath(entry.name)))
        .map((entry) => ({ id: entry.name, at: statSync(analysisPath(entry.name)).mtimeMs }))
        .sort((a, b) => b.at - a.at)
        .flatMap(({ id }) => {
            try {
                return loadAnalysis(id) ?? [];
            } catch (error) {
                logger.warn({ error, id }, "[measure] this analysis cannot be read");
                return [];
            }
        });
}

export interface Opening {
    /** An analysis id, or the path of a movie. */
    target: string;
    /** Seconds of the movie; only for a movie path or a new range. */
    from?: number;
    to?: number;
    recipe?: Analysis["recipe"];
    speakers?: number;
    words?: string;
}

function withSaid(analysis: Analysis, { recipe, speakers, words }: Opening): Analysis {
    return {
        ...analysis,
        recipe: recipe ?? analysis.recipe,
        speakers: speakers ?? analysis.speakers,
        wordsFile: words ? resolve(words) : analysis.wordsFile,
    };
}

function rangeOf({ from, to }: Opening, durationSec: number): Span | null {
    if (from === undefined && to === undefined) {
        return null;
    }

    const range = { fromSec: from ?? 0, toSec: Math.min(to ?? durationSec, durationSec) };

    if (range.toSec <= range.fromSec) {
        throw new Error(`The range ${range.fromSec} to ${range.toSec} s holds nothing`);
    }

    return range;
}

const slugOf = (movie: string) => slugify(basename(movie, extname(movie))).slice(0, 40) || "movie";
const letters = () =>
    Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) => String.fromCharCode(97 + (byte % 26))).join("");

/**
 * The analysis that this call is about: the one with this id, else the newest one of this movie and range, else a new
 * one. What the call says is kept in it.
 */
export async function openAnalysis(
    opening: Opening,
    durationOf: (movie: string) => Promise<number>
): Promise<Analysis> {
    const byId = /[\\/]/.test(opening.target) ? null : loadAnalysis(opening.target);

    if (byId) {
        const range = rangeOf(opening, byId.movie.durationSec);
        const changed = withSaid({ ...byId, range: range ?? byId.range }, opening);

        if (SafeJSON.stringify(changed) !== SafeJSON.stringify(byId)) {
            saveAnalysis(changed);
        }

        return changed;
    }

    const path = resolve(opening.target);
    const mark = movieMark(path);

    if (mark === null) {
        throw new Error(`${opening.target} is neither an analysis (${readoutCommand("list")}) nor a video`);
    }

    const durationSec = await durationOf(path);
    const range = rangeOf(opening, durationSec);
    const known = listAnalyses().find(
        (entry) =>
            entry.movie.path === path &&
            (!range || (entry.range.fromSec === range.fromSec && entry.range.toSec === range.toSec))
    );

    if (known) {
        // The values were read from the file as it was then, and only a new run reads the new one.
        const movie = existsSync(readingsPath(known.id)) ? known.movie : { path, mark, durationSec };
        const changed = withSaid({ ...known, movie }, opening);

        if (SafeJSON.stringify(changed) !== SafeJSON.stringify(known)) {
            saveAnalysis(changed);
        }

        return changed;
    }

    if (!range && durationSec > LONGEST_WITHOUT_RANGE_SEC) {
        throw new Error(
            `The video is ${Math.round(durationSec / 60)} minutes long. Choose a part of it with --from and --to`
        );
    }

    const analysis = withSaid(
        {
            version: 1,
            id: `${formatLocalDate(new Date())}-${slugOf(path)}-${letters()}`,
            movie: { path, mark, durationSec },
            range: range ?? { fromSec: 0, toSec: durationSec },
            recipe: "speaker",
            people: {},
            speakers: null,
            wordsFile: null,
            points: [],
            area: null,
            lengths: [],
            baselines: {},
            shown: [],
        },
        opening
    );
    saveAnalysis(analysis);
    return analysis;
}

/** Names one pass: another sensor version, movie, range or question of its own gives another file. */
export function passKey(sensor: Sensor, { mark, ask }: { mark: string; ask: SensorAsk }): string {
    const { fromSec, toSec } = ask.range;
    return createHash("sha256")
        .update([sensor.version, mark, fromSec, toSec, sensor.key(ask)].join("|"))
        .digest("hex")
        .slice(0, 12);
}

export const passPath = (id: string, sensor: SensorId, key: string): string =>
    join(analysisDir(id), "sensed", `${sensor}-${key}.json`);

/** As many digits as the noise of a channel can tell, and one more. */
function rounder(noise: number): (value: number) => number {
    const digits = noise > 0 ? Math.min(9, Math.max(0, Math.ceil(-Math.log10(noise)) + 1)) : 9;
    return (value) => Number(value.toFixed(digits));
}

function savedChannel({ name, of, clock, values, noise }: Channel) {
    const round = rounder(noise);
    return {
        name,
        of,
        clock:
            clock.kind === "steps"
                ? clock
                : { ...clock, atSec: Array.from(clock.atSec), isRepeat: Array.from(clock.isRepeat) },
        values: Array.from(values, (value) => (Number.isNaN(value) ? null : round(value))),
        noise,
    };
}

function loadedChannel({ clock, values, ...channel }: z.infer<typeof channelSchema>): Channel {
    return {
        ...channel,
        clock:
            clock.kind === "steps"
                ? clock
                : { ...clock, atSec: Float64Array.from(clock.atSec), isRepeat: Uint8Array.from(clock.isRepeat) },
        values: Float64Array.from(values, (value) => value ?? Number.NaN),
    };
}

export function loadPass(path: string): Sensed | null {
    const saved = loadSaved(path, sensedSchema, MIGRATIONS.sensed);

    if (!saved) {
        return null;
    }

    const { channels, words, turns, outlines } = saved;
    return { clock: null, channels: channels.map(loadedChannel), words, turns, outlines };
}

export function savePass(path: string, sensor: Sensor, { channels, words, turns, outlines }: Sensed): void {
    write(path, {
        version: 1,
        sensor: sensor.id,
        sensorVersion: sensor.version,
        channels: channels.map(savedChannel),
        words,
        turns,
        outlines,
    });
}

export const SENSOR_IDS = ["voice", "face", "points", "words", "turns", "heard"] as const satisfies readonly SensorId[];

/**
 * With the values, which passes they were read from. Another file, another transcript or another number of speakers names
 * other passes, and until the next run a value still stands beside the curve that it came from. Absent in an older file.
 */
const savedReadingsSchema = readingsFileSchema.extend({
    passes: z.partialRecord(z.enum(SENSOR_IDS), z.string()).optional(),
});

export function loadReadings(id: string): z.output<typeof savedReadingsSchema> | null {
    return loadSaved(readingsPath(id), savedReadingsSchema, MIGRATIONS.readings);
}

export function saveReadings(id: string, file: ReadingsFile, passes?: Partial<Record<SensorId, string>>): void {
    write(readingsPath(id), savedReadingsSchema.parse({ ...file, passes }));
}

export function loadNotes(id: string): Notes {
    return loadSaved(notesPath(id), notesSchema, MIGRATIONS.notes) ?? notesSchema.parse({ version: 1 });
}

export function saveNotes(id: string, notes: Notes): void {
    write(notesPath(id), notesSchema.parse(notes));
}

/** Seconds of work for a minute of movie, as this Mac did it before. */
export function loadSpeeds(): Record<string, { workPerMinute: number }> {
    try {
        return loadSaved(speedsPath(), speedsSchema, MIGRATIONS.speeds)?.sensors ?? {};
    } catch (error) {
        logger.warn({ error }, "[measure] the saved speeds cannot be read; the guesses are used");
        return {};
    }
}

export function saveSpeed(sensor: SensorId, workPerMinute: number): void {
    write(speedsPath(), { version: 1, sensors: { ...loadSpeeds(), [sensor]: { workPerMinute } } });
}
