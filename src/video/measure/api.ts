import { defineMethod, type RpcHandlers, toRpcTable } from "@genesiscz/utils/api-descriptor";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import type { ProgressListener } from "@genesiscz/utils/progress";
import { toTrash } from "@genesiscz/utils/rm";
import { CLUE_STATES, clueOf, cluesOf } from "@genesiscz/utils/video/measure/clues";
import { FAIRNESS, type ReaderFairnessId } from "@genesiscz/utils/video/measure/fairness";
import { PROPERTY_IDS } from "@genesiscz/utils/video/measure/marks";
import { meterRow } from "@genesiscz/utils/video/measure/meter/say";
import { LEAST_KNOWN } from "@genesiscz/utils/video/measure/meter/truth";
import { subjectSchema } from "@genesiscz/utils/video/measure/reading";
import { type ReadingRow, rowOf } from "@genesiscz/utils/video/measure/say";
import { SCIENCE_IDS, type ScienceId } from "@genesiscz/utils/video/measure/science";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { z } from "zod";
import { FILM_DEFAULTS } from "./film";
import { analysisOfFile, conclude, makeReport, takeJudgeFile, writeJudgeFile } from "./judge";
import { REPORT_KINDS } from "./judge/report";
import { metersOfAnalysis, openOf, saveTruth, testedMeter } from "./meter";
import type { OpenDoor } from "./model/door";
import { look } from "./model/look";
import { READOUT, readoutCommand } from "./name";
import { preflight, readMovie } from "./preflight";
import { RECIPE_IDS } from "./recipes";
import { analyse, makeFilm, sense } from "./run";
import {
    type Analysis,
    analysisDir,
    analysisSchema,
    fairAnswerSchema,
    judgementSchema,
    listAnalyses,
    loadAnalysis,
    loadNotes,
    loadReadings,
    markSchema,
    noteSchema,
    type Opening,
    openAnalysis,
    openQuestionSchema,
    SENSOR_IDS,
    saveAnalysis,
    saveNotes,
    watchSchema,
} from "./store";
import {
    addMark,
    agreeFair,
    answerFair,
    fairnessTable,
    marksOfExchange,
    measuredTalk,
    type Talk,
    talkOf,
    wordsOrWhy,
} from "./talk";

const READER_FAIRNESS_IDS = Object.entries(FAIRNESS).flatMap(([id, { by }]) => (by === "reader" ? [id] : [])) as [
    ReaderFairnessId,
    ...ReaderFairnessId[],
];
const saidPartSchema = z.object({ speaker: z.string(), text: z.string(), fromSec: z.number(), toSec: z.number() });
const target = z.string().min(1).describe("the id of an analysis, or the path of a video");
const from = z.number().min(0).optional().describe("start of the part, in seconds of the video");
const to = z.number().positive().optional().describe("end of the part, in seconds of the video");
const speakers = z.number().int().min(1).max(6).optional().describe("how many people speak; it is never guessed");
const words = z.string().optional().describe("a transcript that is already there (.json with segments)");
const recipe = z.enum(RECIPE_IDS).optional().describe("what the video shows (default speaker)");

const readingRowSchema = z.object({
    id: z.string(),
    title: z.string(),
    at: z.string(),
    value: z.string(),
    error: z.string(),
    against: z.string().nullable(),
    rule: z.string(),
    basis: z.string(),
    assumes: z.array(z.string()),
    quality: z.enum(["good", "fair", "poor"]),
    chance: z.string().nullable(),
    standsOut: z.boolean(),
}) satisfies z.ZodType<Omit<ReadingRow, "assumes"> & { assumes: string[] }>;

const passSchema = z.object({
    sensor: z.enum(SENSOR_IDS),
    answer: z.enum(["ran", "saved", "not ready", "failed"]),
    because: z.string().optional(),
    command: z.string().optional(),
});

const ranSchema = z.object({
    detector: z.string(),
    of: z.string(),
    answer: z.enum(["readings", "nothing", "missing"]),
    because: z.string().optional(),
});

const saidSchema = z.object({ id: z.string(), folder: z.string(), analysis: analysisSchema });

const preflightSchema = z.object({
    movie: z.object({
        path: z.string(),
        durationSec: z.number(),
        width: z.number(),
        height: z.number(),
        fps: z.number(),
        evenSteps: z.boolean(),
        sound: z.object({ codec: z.string(), kbps: z.number().nullable() }).nullable(),
    }),
    range: z.object({ fromSec: z.number(), toSec: z.number() }),
    needsRange: z.boolean(),
    faces: z.union([
        z.object({ found: z.number(), widthPx: z.number().nullable() }),
        z.object({ notLooked: z.string() }),
    ]),
    can: z.array(
        z.object({
            detector: z.string(),
            title: z.string(),
            answer: z.enum(["yes", "weak", "no"]),
            because: z.string(),
        })
    ),
    sensors: z.array(
        z.object({
            id: z.enum(SENSOR_IDS),
            seconds: z.number(),
            measuredHere: z.boolean(),
            saved: z.boolean(),
            ready: z.boolean(),
            because: z.string().optional(),
            command: z.string().optional(),
        })
    ),
    askFirst: z.array(
        z.object({ id: z.enum(["speakers", "words", "length", "range"]), says: z.string(), command: z.string() })
    ),
});

export const measurePreflight = defineMethod({
    name: "readout_preflight",
    params: z.object({ path: z.string().min(1).describe("a local video file"), from, to, speakers, words, recipe }),
    result: preflightSchema,
    effect: "read",
    doc: "Tell what can be measured in a video before any pass: for each detector yes, weak or no with the reason, what work it takes on this Mac, and what needs a person first. Saves nothing.",
});

const senseResult = saidSchema.extend({ passes: z.array(passSchema) });

export const measureSense = defineMethod({
    name: "readout_sense",
    params: z.object({
        target,
        passes: z.array(z.enum(SENSOR_IDS)).min(1).describe("which sensors to run"),
        from,
        to,
        speakers,
        words,
    }),
    result: senseResult,
    effect: "reversible",
    doc: "Run only these passes over a video and save them. A saved pass is not made again. No transcription and no account is started.",
});

export const measureRun = defineMethod({
    name: "readout_run",
    params: z.object({ target, recipe, speakers, words, from, to }),
    result: saidSchema.extend({
        passes: z.array(passSchema),
        readings: z.array(readingRowSchema),
        ran: z.array(ranSchema),
    }),
    effect: "reversible",
    doc: "Measure a video: run the passes that are missing, then the detectors. Every reading has its value or the word inconclusive, its error, rule and basis. None says what it means, and none can tell whether somebody lied.",
});

export const measureShow = defineMethod({
    name: "readout_show",
    params: z.object({ target, reading: z.string().optional().describe("only this reading") }),
    result: saidSchema.extend({
        movieChanged: z.boolean(),
        ran: z.array(ranSchema),
        readings: z.array(readingRowSchema),
        notes: z.array(noteSchema.extend({ readingGone: z.boolean() })),
        watch: z.array(watchSchema),
        marks: z.array(markSchema),
        fairness: z.array(fairAnswerSchema.extend({ of: z.string(), question: z.string() })),
        judgement: judgementSchema.nullable(),
    }),
    effect: "read",
    doc: "Show the readings of the last run of an analysis, and the notes with their writer.",
});

export const measureList = defineMethod({
    name: "readout_list",
    params: z.object({}),
    result: z.object({
        analyses: z.array(
            z.object({
                id: z.string(),
                movie: z.string(),
                recipe: z.enum(RECIPE_IDS),
                readings: z.number().nullable(),
            })
        ),
    }),
    effect: "read",
    doc: "List the saved analyses, the newest first.",
});

export const measureForget = defineMethod({
    name: "readout_forget",
    params: z.object({ target }),
    result: z.object({
        id: z.string(),
        movie: z.string(),
        /** How to get it back, and until when. */
        restore: z.string().nullable(),
        until: z.string().nullable(),
    }),
    effect: "reversible",
    doc: "Remove an analysis with its values, the answers of a person, its report and its film. The video stays. It goes into the trash of `tools rm`, where it can be brought back for a while.",
});

export const measureFollow = defineMethod({
    name: "readout_follow",
    params: z.object({
        target,
        name: z.string().min(1).describe("what the point is on: backpack"),
        at: z.number().min(0).describe("the second of the video at which the point was chosen"),
        x: z.number().describe("pixels from the left of the picture"),
        y: z.number().describe("pixels from the top of the picture"),
        still: z.boolean().optional().describe("a point of the background, which tells how the camera moved"),
        area: z
            .array(z.number())
            .length(4)
            .optional()
            .describe(
                "x,y,width,height in pixels where the ground stands still: corners are followed there, not on a caption"
            ),
        from,
        to,
    }),
    result: saidSchema,
    effect: "reversible",
    doc: "Save a point that a person wants followed. It starts no pass.",
});

export const measureLength = defineMethod({
    name: "readout_length",
    params: z.object({
        target,
        of: z.string().min(1).describe("the thing that the length belongs to"),
        at: z.number().min(0).describe("the second of the video at which the line was drawn"),
        line: z.array(z.number()).length(4).describe("x1,y1,x2,y2 in pixels of the picture"),
        metres: z.number().positive().describe("the known length"),
        error: z.number().min(0).describe("how much the known length can be wrong, in metres"),
        source: z.string().min(1).describe("where the metres come from"),
        from,
        to,
    }),
    result: saidSchema,
    effect: "reversible",
    doc: "Save a length that somebody knows, as it is drawn on the picture.",
});

export const measureWho = defineMethod({
    name: "readout_who",
    params: z.object({
        target,
        speakers,
        speaker: z.string().optional().describe("the id of a voice: A"),
        name: z.string().optional().describe("the name of that voice"),
        face: z.number().int().min(0).optional().describe("the number of the face of that voice"),
    }),
    result: saidSchema,
    effect: "reversible",
    doc: "Save who speaks: how many people, the name of a voice, and which face belongs to it. A person's word wins over the measurement.",
});

export const measureBaseline = defineMethod({
    name: "readout_baseline",
    params: z.object({
        target,
        of: z.string().min(1).describe("speaker:A, face:1 or sound"),
        from,
        to,
        clear: z.boolean().optional().describe("use all of this subject again"),
    }),
    result: saidSchema,
    effect: "reversible",
    doc: "Choose by hand what the subject is compared with. With from and to, the span is added.",
});

export const measureNote = defineMethod({
    name: "readout_note",
    params: z.object({
        target,
        reading: z.string().min(1).describe("the id of a reading"),
        text: z.string().min(1).describe("a possible meaning, apart from every measurement"),
        model: z.string().optional().describe("the model that wrote it; absent: a person"),
    }),
    result: saidSchema,
    effect: "reversible",
    doc: "Save a possible meaning of a reading with its writer. It never becomes part of the reading.",
});

const clueSchema = z.object({
    id: z.string(),
    title: z.string(),
    state: z.enum(CLUE_STATES),
    because: z.string().nullable(),
    shows: z.string(),
    showsNot: z.string(),
    strength: z.enum(["none", "weak", "mixed", "good"]),
    evidence: z.string(),
    belief: z.object({ says: z.string(), truth: z.string() }).nullable(),
    usualCauses: z.array(z.string()),
    needs: z.array(z.string()),
    rules: z.array(z.object({ detector: z.string(), title: z.string(), say: z.string(), proof: z.array(z.string()) })),
    rows: z.array(readingRowSchema),
    standOut: z.number(),
    sources: z.array(
        z.object({
            authors: z.string(),
            year: z.number(),
            title: z.string(),
            url: z.string(),
            read: z.enum(["full", "part", "abstract"]),
            quotes: z.array(z.object({ where: z.string(), quote: z.string() })),
        })
    ),
});

export const measureClues = defineMethod({
    name: "readout_clues",
    params: z.object({
        target: target.optional().describe("an analysis id or a video; absent: the clues without a value"),
        id: z.string().optional().describe("one clue: pitch"),
    }),
    result: z.object({ analysis: z.string().nullable(), clues: z.array(clueSchema) }),
    effect: "read",
    doc: "Every clue that can be looked for, with what research says: what it shows, what it does not, how strong the evidence is, and where that was read. With an analysis also its values, or why there is none.",
});

export const measureExchanges = defineMethod({
    name: "readout_exchanges",
    params: z.object({ target, speakers, words, from, to }),
    result: saidSchema.extend({
        exchanges: z.array(
            z.object({ id: z.string(), question: saidPartSchema, answer: saidPartSchema, marks: z.array(markSchema) })
        ),
    }),
    effect: "reversible",
    doc: "Show each question beside its answer, with their times and the marks that a person or a model set. The words come from a transcript that is there; none is started.",
});

export const measureMark = defineMethod({
    name: "readout_mark",
    params: z.object({
        target,
        property: z.enum(PROPERTY_IDS).optional().describe("what you say about the words"),
        quote: z.string().optional().describe("the words, as they were said"),
        quote2: z.string().optional().describe("the second passage of does-not-fit"),
        exchange: z.string().optional().describe("the exchange that holds the quote"),
        exchange2: z.string().optional().describe("the exchange that holds the second quote"),
        source: z.string().optional().describe("the link of the record, for differs-from-record"),
        id: z.string().optional().describe("a saved mark that you agree or do not agree with"),
        agreed: z.boolean().optional().describe("whether a person agrees with the mark"),
        model: z.string().optional().describe("the model that sets it; absent: a person"),
    }),
    result: saidSchema.extend({ marks: z.array(markSchema) }),
    effect: "reversible",
    doc: "Mark words of the video: whether an answer replies, what can be checked, which passages do not fit. A quote that nobody said is refused. A mark is no reading.",
});

const verdictSchema = z.enum(["yes", "no", "unknown"]);

export const measureFair = defineMethod({
    name: "readout_fair",
    params: z.object({
        target,
        speaker: z.string().optional().describe("the id of a voice: A"),
        question: z.enum(READER_FAIRNESS_IDS).optional().describe("the question that you answer"),
        answer: verdictSchema.optional(),
        because: z.string().optional().describe("why you answer so; a person can leave it out"),
        model: z.string().optional().describe("the model that answers; absent: a person"),
        agree: z.boolean().optional().describe("a person agrees with every answer that a model gave"),
    }),
    result: saidSchema.extend({
        speakers: z.array(
            z.object({
                of: z.string(),
                fair: z.object({ answer: verdictSchema, because: z.string() }),
                checks: z.array(
                    z.object({
                        id: z.string(),
                        asks: z.string(),
                        answer: verdictSchema,
                        because: z.string(),
                        by: z.enum(["code", "reader"]),
                        writer: noteSchema.shape.by.nullable(),
                    })
                ),
            })
        ),
    }),
    effect: "reversible",
    doc: "Tell for each speaker whether a moment may be compared with the same speaker's other moments, and save an answer of a reader. One no ends the comparison, and yes needs every answer.",
});

export const measureLook = defineMethod({
    name: "readout_look",
    params: z.object({ target, speakers, words, from, to }),
    result: saidSchema.extend({
        watch: z.array(z.object({ label: z.string(), why: z.string() })),
        marks: z.array(markSchema),
        fairness: z.array(z.object({ speaker: z.string(), id: z.string(), answer: z.string(), because: z.string() })),
        dropped: z.array(z.string()),
        model: z.string(),
    }),
    effect: "reversible",
    reaches: ["user", "paid"],
    doc: "Before the measurement: a model of an account that the person allowed gets frames and words, says which moments deserve a close look, marks words and answers what only a reader can. It writes no time and no value.",
});

export const measureConclude = defineMethod({
    name: "readout_conclude",
    params: z.object({ target }),
    result: saidSchema.extend({ judgement: judgementSchema }),
    effect: "reversible",
    reaches: ["user", "paid"],
    doc: "After the measurement: a model of an account that the person allowed fills in the blanks of the judge file. A number that nobody measured, a word that judges a person or a feeling is refused.",
});

export const measureJudge = defineMethod({
    name: "readout_judge",
    params: z.object({
        target,
        to: z.string().optional().describe("where the file goes (.json); the folder of the analysis without it"),
        moments: z.number().int().min(1).max(200).optional().describe("how many moments go into it (12)"),
    }),
    result: saidSchema.extend({
        path: z.string(),
        moments: z.number(),
        clues: z.number(),
        left: z.string().nullable(),
    }),
    effect: "reversible",
    doc: "Write one JSON file for a judging model: the moments with their times, words, values, picture and lie meter, each clue with its research, and empty fields for a description, proofs, reasons against it and a confidence. The file says how to fill them in. readout_report reads it back.",
});

export const measureReport = defineMethod({
    name: "readout_report",
    params: z.object({
        target: z.string().min(1).describe("an analysis id, a video, or a judge file (.json) that somebody filled in"),
        to: z.string().optional().describe("the folder of the report; the folder of the analysis without it"),
        as: z.array(z.enum(REPORT_KINDS)).min(1).optional().describe("md, html or both (both)"),
    }),
    result: saidSchema.extend({
        report: z.string(),
        files: z.array(z.string()),
        judgedBy: z.string().nullable(),
        refused: z.array(z.object({ place: z.string(), because: z.array(z.string()) })),
        changed: z.array(z.string()),
    }),
    effect: "reversible",
    doc: "Make the report of an analysis as Markdown and as one HTML page, with the last judgement in it. Given a filled-in judge file, it first takes the blanks and checks them: only these are taken, and every value comes from the analysis.",
});

const shareSchema = z.object({
    clue: z.string(),
    title: z.string(),
    counts: z.boolean(),
    leans: z.enum(["towards", "away", "nothing"]),
    says: z.string(),
    part: z.number(),
    because: z.string(),
});
const meterRowSchema = z.object({
    title: z.string(),
    value: z.number().nullable(),
    low: z.number().nullable(),
    high: z.number().nullable(),
    lines: z.array(z.string()),
    shares: z.array(shareSchema),
    means: z.string(),
    tested: z.string(),
});

export const measureMeter = defineMethod({
    name: "readout_meter",
    params: z.object({ target, moment: z.string().optional().describe("only this moment: speaker:A/28.6") }),
    result: saidSchema.extend({
        moments: z.array(
            z.object({
                id: z.string(),
                of: z.string(),
                fromSec: z.number(),
                toSec: z.number(),
                question: z.string().nullable(),
                said: z.string().nullable(),
                meter: meterRowSchema,
                open: z.array(openQuestionSchema),
                truth: z.enum(["lie", "true"]).nullable(),
            })
        ),
    }),
    effect: "read",
    doc: "The lie meter of each moment of each speaker: how much more such a moment is expected in a lie than in a truth, with its range, the share of each clue and what was tested. Code computes it from the clues and their studies. It is never the chance that somebody lies.",
});

export const measureTruth = defineMethod({
    name: "readout_truth",
    params: z.object({
        target: target.optional(),
        moment: z.string().optional().describe("the id of a moment (readout_meter)"),
        says: z.enum(["lie", "true"]).optional().describe("what the moment was, known from outside the video"),
        source: z.string().optional().describe("where that is known from"),
    }),
    result: z.object({
        moments: z.number(),
        people: z.number(),
        hitRate: z.object({ value: z.number(), low: z.number(), high: z.number() }).nullable(),
        needs: z.object({ lies: z.number(), truths: z.number(), people: z.number() }),
    }),
    effect: "reversible",
    doc: "Save a moment whose truth is known from outside the video, and tell how often the lie meter was right on all saved ones. It gives no rate before there are enough of them.",
});

export const measureFilm = defineMethod({
    name: "readout_film",
    params: z.object({
        target,
        shown: z
            .array(z.string())
            .optional()
            .describe("the readings with a close-up; without it the ones that stand out"),
        closeUps: z.number().int().min(0).max(12).optional().describe("how many close-ups when none is named (5)"),
        meanings: z.enum(["off", "sentences"]).optional().describe("everyday reasons beside a close-up (sentences)"),
        countdown: z.boolean().optional().describe("count down while a close-up stands still (true)"),
    }),
    result: saidSchema.extend({
        edit: z.string(),
        drawings: z.array(z.string()),
        kept: z
            .string()
            .nullable()
            .describe("where the last film went, when somebody may have changed it in the recorder"),
    }),
    effect: "reversible",
    doc: "Write the film of an analysis: an edit for the recorder that plays the video with its curves and shows the chosen moments again, with each value and its error. It renders nothing.",
});

export const MEASURE_METHODS = [
    measureExchanges,
    measureMark,
    measureFair,
    measureLook,
    measureConclude,
    measurePreflight,
    measureSense,
    measureFollow,
    measureLength,
    measureWho,
    measureRun,
    measureShow,
    measureList,
    measureForget,
    measureBaseline,
    measureNote,
    measureClues,
    measureFilm,
    measureJudge,
    measureReport,
    measureMeter,
    measureTruth,
] as const;

export interface MeasureCallContext {
    signal?: AbortSignal;
    progress?: ProgressListener;
    /** A test gives a made model here. */
    door?: OpenDoor;
}

const said = (analysis: Analysis) => ({ id: analysis.id, folder: analysisDir(analysis.id), analysis });

/** The analysis of an id or a movie, with what the caller says of it; a movie that nobody measured gets a new one. */
export function openFor(opening: Opening, signal?: AbortSignal) {
    return openAnalysis(opening, async (movie) => (await readMovie(movie, signal)).durationSec);
}

function keep(analysis: Analysis) {
    saveAnalysis(analysis);
    return said(analysis);
}

export function existing(id: string): Analysis {
    const analysis = loadAnalysis(id) ?? listAnalyses().find((entry) => entry.movie.path === id);

    if (!analysis) {
        throw new Error(`There is no analysis of ${id} (${readoutCommand("list")})`);
    }

    return analysis;
}

function talkShown(analysis: Analysis, talk: Talk) {
    const { marks } = loadNotes(analysis.id);
    return talk.exchanges.map((exchange) => ({ ...exchange, marks: marksOfExchange(exchange, marks) }));
}

function shown(analysis: Analysis, only?: string) {
    const file = loadReadings(analysis.id);
    const ids = new Set(file?.readings.map(({ id }) => id));
    const readings = (file?.readings ?? []).filter(({ id }) => only === undefined || id === only);

    if (only !== undefined && readings.length === 0) {
        throw new Error(`${analysis.id} has no reading ${only}`);
    }

    const notes = loadNotes(analysis.id);
    return {
        ran: (file?.ran ?? []).map(({ detector, of, answer, because }) => ({ detector, of, answer, because })),
        readings: readings.map((reading) => {
            const row = rowOf(reading, file?.baselines ?? []);
            return { ...row, assumes: [...row.assumes] };
        }),
        notes: notes.notes
            .filter(({ reading }) => only === undefined || reading === only)
            .map((note) => ({ ...note, readingGone: !ids.has(note.reading) })),
        watch: notes.watch,
        marks: notes.marks,
        fairness: Object.entries(notes.fairness).flatMap(([of, answers]) =>
            Object.entries(answers).map(([question, entry]) => ({ of, question, ...entry }))
        ),
        judgement: notes.judgements.at(-1) ?? null,
    };
}

const isScienceId = (id: string): id is ScienceId => SCIENCE_IDS.some((known) => known === id);

export const measureHandlers: RpcHandlers<{ methods: typeof MEASURE_METHODS }, MeasureCallContext> = {
    readout_clues: ({ target: of, id }) => {
        const analysis = of === undefined ? null : existing(of);
        const file = analysis && loadReadings(analysis.id);

        if (id !== undefined && !isScienceId(id)) {
            throw new Error(`There is no clue ${id}. Clues: ${SCIENCE_IDS.join(", ")}`);
        }

        const clues = id === undefined ? cluesOf(file) : [clueOf(id, file)];
        return {
            analysis: analysis?.id ?? null,
            clues: clues.map((clue) => ({
                ...clue,
                rows: clue.rows.map((row) => ({ ...row, assumes: [...row.assumes] })),
            })),
        };
    },

    readout_preflight: async ({ path, from, to, speakers, words, recipe }, { signal }) => {
        const range = from === undefined && to === undefined ? undefined : { fromSec: from, toSec: to };
        const answer = await preflight(path, { range, speakers, words, recipe, signal });
        return { ...answer, can: [...answer.can], sensors: [...answer.sensors], askFirst: [...answer.askFirst] };
    },

    readout_sense: async ({ target: of, passes, ...opening }, { signal, progress }) => {
        const analysis = await openFor({ target: of, ...opening }, signal);
        const answer = await sense(analysis, passes, { signal, onProgress: progress });
        return { ...said(analysis), passes: answer.passes };
    },

    readout_follow: async ({ target: of, name, at, x, y, still = false, area, from, to }, { signal }) => {
        const analysis = await openFor({ target: of, from, to }, signal);
        const point = { name, x, y, atSec: at, still };
        const [left, top, width, height] = area ?? [];
        return keep({
            ...analysis,
            points: [...analysis.points.filter((entry) => entry.name !== name), point],
            ...(area ? { area: [left, top, width, height] as [number, number, number, number] } : {}),
        });
    },

    readout_length: async ({ target: id, of, at, line, metres, error, source, from, to }, { signal }) => {
        const analysis = await openFor({ target: id, from, to }, signal);
        const [x1, y1, x2, y2] = line;
        const drawn = {
            of,
            atSec: at,
            line: [x1, y1, x2, y2] as [number, number, number, number],
            metres,
            metresError: error,
            source,
        };
        return keep({ ...analysis, lengths: [...analysis.lengths.filter((entry) => entry.of !== of), drawn] });
    },

    readout_who: async ({ target: of, speakers, speaker, name, face }, { signal }) => {
        if (speaker === undefined && (name !== undefined || face !== undefined)) {
            throw new Error("A name or a face belongs to a voice: add --speaker <id>");
        }

        const analysis = await openFor({ target: of, speakers }, signal);

        if (speaker === undefined) {
            return said(analysis);
        }

        const person = {
            ...analysis.people[speaker],
            ...(name === undefined ? {} : { name }),
            ...(face === undefined ? {} : { face }),
        };
        return keep({ ...analysis, people: { ...analysis.people, [speaker]: person } });
    },

    readout_run: async ({ target: of, ...opening }, { signal, progress }) => {
        const analysis = await openFor({ target: of, ...opening }, signal);
        const { passes } = await analyse(analysis, { signal, onProgress: progress });
        const { ran, readings } = shown(analysis);
        return { ...said(analysis), passes: [...passes], ran, readings };
    },

    readout_show: ({ target: of, reading }) => {
        const analysis = existing(of);
        return {
            ...said(analysis),
            movieChanged: movieMark(analysis.movie.path) !== analysis.movie.mark,
            ...shown(analysis, reading),
        };
    },

    readout_forget: ({ target: of }) => {
        const { id, movie } = existing(of);
        const batch = toTrash([analysisDir(id)], READOUT.command);
        return {
            id,
            movie: movie.path,
            restore: batch && toolCommand("rm restore", batch.id),
            until: batch?.drainAfter ?? null,
        };
    },

    readout_list: () => ({
        analyses: listAnalyses().map(({ id, movie, recipe }) => ({
            id,
            movie: movie.path,
            recipe,
            readings: loadReadings(id)?.readings.length ?? null,
        })),
    }),

    readout_baseline: ({ target: id, of, from, to, clear }) => {
        const analysis = existing(id);
        const subject = subjectSchema.parse(of);
        const { [subject]: chosen = [], ...others } = analysis.baselines;

        if (clear) {
            return keep({ ...analysis, baselines: others });
        }

        if (from === undefined || to === undefined || to <= from) {
            throw new Error("Give --from and --to, or --clear");
        }

        return keep({ ...analysis, baselines: { ...others, [subject]: [...chosen, { fromSec: from, toSec: to }] } });
    },

    readout_note: ({ target: id, reading, text, model }) => {
        const analysis = existing(id);

        if (!loadReadings(analysis.id)?.readings.some((entry) => entry.id === reading)) {
            throw new Error(`${analysis.id} has no reading ${reading} (${readoutCommand("show")} ${analysis.id})`);
        }

        const by = model === undefined ? { kind: "person" as const } : { kind: "model" as const, model };
        const notes = loadNotes(analysis.id);
        const others = notes.notes.filter((note) => note.reading !== reading || note.by.kind !== by.kind);
        saveNotes(analysis.id, { ...notes, notes: [...others, { reading, text, by }] });
        return said(analysis);
    },

    readout_exchanges: async ({ target: of, ...opening }, { signal, progress }) => {
        const analysis = await openFor({ target: of, ...opening }, signal);
        const talk = await talkOf(analysis, { signal, onProgress: progress });
        wordsOrWhy(talk);

        if (new Set(talk.turns?.map(({ speaker }) => speaker)).size < 2) {
            throw new Error("A question needs two speakers: give --speakers 2 or more");
        }

        saveAnalysis(analysis);
        return { ...said(analysis), exchanges: talkShown(analysis, talk) };
    },

    readout_mark: async ({ target: of, ...ask }, { signal, progress }) => {
        const analysis = await openFor({ target: of }, signal);
        saveAnalysis(analysis);
        const marks = await addMark(analysis, ask, { signal, onProgress: progress });
        return { ...said(analysis), marks };
    },

    readout_fair: async ({ target: of, speaker, question, answer, because, model, agree }, { signal, progress }) => {
        const analysis = await openFor({ target: of }, signal);
        saveAnalysis(analysis);

        if (question !== undefined || answer !== undefined) {
            if (speaker === undefined || question === undefined || answer === undefined) {
                throw new Error("An answer needs --speaker, --question and --answer");
            }

            if (model && !because) {
                throw new Error("An answer of a model needs --because");
            }

            answerFair(analysis, { speaker, question, answer, because, model });
        }

        if (agree) {
            agreeFair(analysis, speaker);
        }

        const talk = await talkOf(analysis, { signal, onProgress: progress });

        if (!talk.turns) {
            throw new Error(`Nobody said how many people speak: ${readoutCommand("who")} <id> --speakers <n>`);
        }

        // What the run heard can answer a question too, such as laughter under the speech.
        return {
            ...said(analysis),
            speakers: fairnessTable(analysis, measuredTalk(analysis), speaker),
        };
    },

    readout_look: async ({ target: of, ...opening }, { signal, progress, door }) => {
        const analysis = await openFor({ target: of, ...opening }, signal);
        saveAnalysis(analysis);
        return { ...said(analysis), ...(await look(analysis, { signal, onProgress: progress, door })) };
    },

    readout_film: async ({ target: of, ...asked }, { signal }) => {
        const analysis = existing(of);
        const choices = {
            shown: asked.shown ?? FILM_DEFAULTS.shown,
            closeUps: asked.closeUps ?? FILM_DEFAULTS.closeUps,
            meanings: asked.meanings ?? FILM_DEFAULTS.meanings,
            countdown: asked.countdown ?? FILM_DEFAULTS.countdown,
        };
        return { ...said(analysis), ...(await makeFilm(analysis, choices, { signal })) };
    },

    readout_meter: async ({ target: of, moment: only }) => {
        const analysis = existing(of);
        const metered = metersOfAnalysis(analysis);
        const { truths } = loadNotes(analysis.id);
        const wanted = metered.filter(({ moment }) => only === undefined || moment.id === only);

        if (only !== undefined && wanted.length === 0) {
            throw new Error(`${analysis.id} has no moment ${only}`);
        }

        return {
            ...said(analysis),
            moments: wanted.map(({ moment, checks, meter }) => ({
                ...moment,
                meter: meterRow(meter),
                open: openOf(checks),
                truth: truths.find((one) => one.moment === moment.id)?.truth ?? null,
            })),
        };
    },

    readout_truth: async ({ target: of, moment, says, source }) => {
        if (moment !== undefined || says !== undefined || source !== undefined) {
            if (of === undefined || moment === undefined || says === undefined || source === undefined) {
                throw new Error("A known truth needs the analysis, --moment, --says and --source");
            }

            saveTruth(existing(of), { moment, truth: says, source });
        }

        return { ...testedMeter(), needs: { ...LEAST_KNOWN } };
    },

    readout_judge: async ({ target: of, to, moments }, { signal }) => {
        const analysis = existing(of);
        const { path, sheet } = await writeJudgeFile(analysis, { to, moments, signal });
        const clues = Object.keys(sheet.clues).length;
        return { ...said(analysis), path, moments: sheet.moments.length, clues, left: sheet.left };
    },

    readout_report: async ({ target: of, to, as }, { signal }) => {
        const isFile = of.endsWith(".json");
        const analysis = existing(isFile ? analysisOfFile(of) : of);

        if (isFile) {
            await takeJudgeFile(analysis, of);
        }

        const { folder, files, report } = await makeReport(analysis, { to, kinds: as, signal });
        const { refused, changed, fill } = report;
        return { ...said(analysis), report: folder, files, judgedBy: fill.by, refused, changed };
    },

    readout_conclude: async ({ target: of }, { signal, door }) => {
        const analysis = existing(of);
        return { ...said(analysis), judgement: await conclude(analysis, { signal, door }) };
    },
};

export const measureCalls = toRpcTable<{ methods: typeof MEASURE_METHODS }, MeasureCallContext>(
    { methods: MEASURE_METHODS },
    measureHandlers
);
