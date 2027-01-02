import { basename } from "node:path";
import {
    CHANNELS,
    type Channel,
    type ChannelName,
    indexesOf,
    type Span,
    type Subject,
} from "@genesiscz/utils/video/measure/channel";
import { CLUE_STATES, type Clue, cluesOf } from "@genesiscz/utils/video/measure/clues";
import { type Evidence, isMissing } from "@genesiscz/utils/video/measure/detector";
import { ownPitch } from "@genesiscz/utils/video/measure/detectors/pitch";
import { QUANTITIES } from "@genesiscz/utils/video/measure/quantity";
import type { Reading } from "@genesiscz/utils/video/measure/reading";
import type { ReadingsFile } from "@genesiscz/utils/video/measure/run";
import { sayValue, sentence } from "@genesiscz/utils/video/measure/say";
import { sayStrength } from "@genesiscz/utils/video/measure/science";
import { movieMark } from "@genesiscz/utils/video/movie-mark";
import { z } from "zod";
import { type Blank, blankSchema, emptyBlank } from "./judge/blank";
import { withBlanks } from "./judge/fill";
import { nameOf, placeIn, sheetOf } from "./judge/sheet";
import { type Metered, metersOfAnalysis, questionsOf } from "./meter";
import type { RunOptions } from "./run";
import { type Analysis, loadNotes, loadReadings, type Notes, openQuestionSchema, questionSchema } from "./store";
import { measuredTalk } from "./talk";

/**
 * All that a window draws of one analysis, in one answer: texts are ready, times are seconds of the movie, and a curve
 * has as many values as a wide window has points.
 */

const spanSchema = { fromSec: z.number(), toSec: z.number() };
const subject = z.string().describe("speaker:A, face:1, thing:pack or sound");

export const laneSchema = z.object({
    id: z.string(),
    title: z.string(),
    of: subject,
    unit: z.string(),
    digits: z.number().int(),
    /** What is usual for the subject, as a place on the scale and in words. */
    usual: z.object({ value: z.number(), says: z.string() }).nullable(),
    low: z.number(),
    high: z.number(),
    /** Even steps over the measured part; null where nobody could read a value. */
    values: z.array(z.number().nullable()),
});
export type Lane = z.infer<typeof laneSchema>;

const rowSchema = z.object({
    id: z.string(),
    clue: z.string(),
    of: subject,
    /** Whose it is, in words: "Guest", "speaker A", "picture". */
    who: z.string(),
    ...spanSchema,
    at: z.string(),
    title: z.string(),
    value: z.string(),
    error: z.string(),
    against: z.string().nullable(),
    rule: z.string(),
    basis: z.string(),
    assumes: z.array(z.string()),
    chance: z.string().nullable(),
    standsOut: z.boolean(),
    quote: z.string().nullable(),
});

const markSchema = z.object({
    id: z.string(),
    clue: z.string(),
    asks: z.string(),
    quotes: z.array(z.object({ at: z.string(), quote: z.string() })),
    by: z.string(),
    agreed: z.boolean().nullable(),
    source: z.string().nullable(),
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

const meterSchema = z.object({
    title: z.string(),
    value: z.number().nullable(),
    low: z.number().nullable(),
    high: z.number().nullable(),
    lines: z.array(z.string()),
    shares: z.array(shareSchema),
    means: z.string(),
    tested: z.string(),
});

const momentSchema = z.object({
    id: z.string(),
    at: z.string(),
    ...spanSchema,
    speaker: z.string(),
    question: z.string().nullable(),
    said: z.string().nullable(),
    meter: meterSchema,
    open: z.array(openQuestionSchema),
    /** Every question for a person, the answered ones too, in an order that stays. */
    questions: z.array(questionSchema),
    /** The ids of its values. */
    rows: z.array(z.string()),
    marks: z.array(markSchema),
    judge: blankSchema,
});

const clueSchema = z.object({
    id: z.string(),
    title: z.string(),
    state: z.enum(CLUE_STATES),
    because: z.string().nullable(),
    shows: z.string(),
    showsNot: z.string(),
    strength: z.enum(["good", "mixed", "weak", "none"]),
    evidence: z.string(),
    belief: z.object({ says: z.string(), truth: z.string() }).nullable(),
    usualCauses: z.array(z.string()),
    rules: z.array(z.object({ detector: z.string(), title: z.string(), say: z.string(), proof: z.array(z.string()) })),
    rows: z.array(z.string()),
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
    judge: blankSchema,
});

export const viewSchema = z.object({
    id: z.string(),
    movie: z.object({
        path: z.string(),
        name: z.string(),
        seconds: z.number(),
        ...spanSchema,
        state: z.enum(["there", "changed", "gone"]),
    }),
    speakers: z.number().nullable(),
    /** The names that a person gave, by the letter of the voice. */
    people: z.record(z.string(), z.string()),
    /** False before the first run: then the lists are empty, and that says nothing about the movie. */
    isMeasured: z.boolean(),
    lanes: z.array(laneSchema),
    moments: z.array(momentSchema),
    rows: z.array(rowSchema),
    /** Marks that stand in no moment. */
    marks: z.array(markSchema),
    clues: z.array(clueSchema),
    judgedBy: z.string().nullable(),
    judge: blankSchema,
    refused: z.array(z.object({ place: z.string(), because: z.array(z.string()) })),
});
export type View = z.infer<typeof viewSchema>;

/** A window of 1,400 points draws no more. */
export const LANE_VALUES = 1400;
type SubjectKind = Subject extends infer One ? (One extends `${infer Kind}:${string}` ? Kind : One) : never;

/** What has a curve, in the order of the lanes, and whose. The pitch of a voice stands under the sound that it is read from. */
const LANES: ReadonlyArray<{ name: ChannelName; of: SubjectKind }> = [
    { name: "sound.level", of: "sound" },
    { name: "voice.pitch", of: "speaker" },
    { name: "face.tilt", of: "face" },
    { name: "face.lids", of: "face" },
    { name: "face.mouth", of: "face" },
    { name: "thing.height", of: "thing" },
];
const DIGITS: Partial<Record<ChannelName, number>> = {
    "face.lids": 2,
    "face.mouth": 2,
    "thing.height": 2,
    "face.tilt": 1,
};

/** Of each group of values the one that is furthest from the usual stays, so a short peak is not lost. */
function thinned(
    channel: Channel,
    { fromSec, toSec }: Span,
    usual: number | null,
    places: number
): Array<number | null> {
    const step = (toSec - fromSec) / places;
    return Array.from({ length: places }, (_, i) => {
        const { from, to } = indexesOf(channel.clock, { fromSec: fromSec + i * step, toSec: fromSec + (i + 1) * step });
        const read = Array.from(channel.values.subarray(from, to)).filter((value) => !Number.isNaN(value));

        if (read.length === 0) {
            return null;
        }

        return usual === null
            ? Math.max(...read)
            : read.reduce((far, value) => (Math.abs(value - usual) > Math.abs(far - usual) ? value : far));
    });
}

/** A channel with fewer values than the lane has places would be all holes, so the last value is held for one step of it. */
function held(values: Array<number | null>, channel: Channel, { fromSec, toSec }: Span): Array<number | null> {
    const { from, to } = indexesOf(channel.clock, { fromSec, toSec });
    const reach = Math.ceil(values.length / Math.max(1, to - from));

    if (reach <= 1) {
        return values;
    }

    let last: number | null = null;
    let since = 0;
    return values.map((value) => {
        since = value === null ? since + 1 : 0;
        last = value ?? (since < reach + 1 ? last : null);
        return last;
    });
}

interface LaneInput {
    name: ChannelName;
    of: Subject;
    evidence: Evidence;
    readings: readonly Reading[];
    range: Span;
    who: string;
    places: number;
}

function laneOf({ name, of, evidence, readings, range, who, places }: LaneInput): Lane[] {
    const sensed = evidence.channel(name, of);

    if (isMissing(sensed)) {
        return [];
    }

    // The values leave out the jumps of a pitch finder, so the curve beside them does too.
    const channel = name === "voice.pitch" ? ownPitch(sensed) : sensed;
    const reading = readings.find(
        ({ shape, of: whose }) => whose === of && shape.kind === "curve" && shape.channel === name
    );
    const usual = reading?.outcome.state === "measured" ? reading.outcome.value : null;
    const values = held(thinned(channel, range, usual, places), channel, range);
    const read = [...values.filter((value) => value !== null), ...(usual === null ? [] : [usual])];

    if (read.length === 0) {
        return [];
    }

    const digits = DIGITS[name] ?? 0;
    const more = Math.max((Math.max(...read) - Math.min(...read)) * 0.08, 1e-6);
    return [
        {
            id: `${name}/${of}`,
            title: sentence(of === "sound" ? CHANNELS[name].say : `${CHANNELS[name].say}, ${who}`),
            of,
            unit: reading ? QUANTITIES[reading.quantity].unit : CHANNELS[name].unit,
            digits,
            usual:
                usual === null || !reading
                    ? null
                    : { value: usual, says: `usual ${sayValue(reading.quantity, usual)}` },
            low: Math.min(...read) - more,
            high: Math.max(...read) + more,
            values: values.map((value) => (value === null ? null : Number(value.toFixed(digits + 1)))),
        },
    ];
}

/** "The evidence is weak: a small difference …", or only the first part when no study compared lies with truths. */
function evidenceOf({ strength, evidence }: Pick<Clue, "strength" | "evidence">): string {
    const strong = sayStrength(strength);
    return sentence(evidence === strong ? strong : `${strong}: ${evidence}`);
}

interface LanesInput extends Pick<LaneInput, "evidence" | "range" | "places"> {
    analysis: Analysis;
    file: ReadingsFile;
}

function lanesFrom({ analysis, file, ...rest }: LanesInput): Lane[] {
    const subjects = new Set<Subject>(["sound", ...file.ran.map(({ of }) => of), ...file.readings.map(({ of }) => of)]);
    return LANES.flatMap(({ name, of: kind }) =>
        [...subjects]
            .filter((of) => of.split(":")[0] === kind)
            .flatMap((of) => laneOf({ name, of, readings: file.readings, who: nameOf(analysis, of), ...rest }))
    );
}

export interface ViewInput {
    analysis: Analysis;
    file: ReadingsFile | null;
    notes: Pick<Notes, "marks" | "judgements">;
    metered: readonly Metered[];
    evidence: Evidence | null;
    movie: View["movie"]["state"];
    /** How many values a lane has. */
    places?: number;
}

export function viewFrom({
    analysis,
    file,
    notes,
    metered,
    evidence,
    movie: state,
    places = LANE_VALUES,
}: ViewInput): View {
    const { range, movie } = analysis;
    const last = notes.judgements.at(-1);
    const by = last ? (last.by.kind === "model" ? last.by.model : "a person") : null;
    const empty = {
        id: analysis.id,
        movie: { path: movie.path, name: basename(movie.path), seconds: movie.durationSec, ...range, state },
        speakers: analysis.speakers,
        people: Object.fromEntries(
            Object.entries(analysis.people).flatMap(([id, { name }]) => (name ? [[id, name]] : []))
        ),
        isMeasured: file !== null,
        judgedBy: by,
        refused: last?.refused ?? [],
    };
    const clues = (judged: Partial<Record<string, { judge: Blank }>>) =>
        cluesOf(file).map(({ rows, needs: _, rules, ...clue }) => ({
            ...clue,
            rules: rules.map((rule) => ({ ...rule, say: sentence(rule.say) })),
            evidence: evidenceOf(clue),
            rows: rows.map(({ id }) => id),
            judge: judged[clue.id]?.judge ?? emptyBlank(),
        }));

    if (!file || !evidence) {
        return { ...empty, lanes: [], moments: [], rows: [], marks: [], clues: clues({}), judge: emptyBlank() };
    }

    const checksOf = new Map(metered.map(({ moment, checks }) => [moment.id, checks]));
    const plain = sheetOf({ analysis, file, notes, metered, moments: metered.map(({ moment }) => moment.id) });
    const sheet = last && by ? withBlanks(plain, last.filled, by) : plain;
    const rows = [...sheet.moments.flatMap((moment) => moment.rows), ...sheet.whole.rows];
    return {
        ...empty,
        lanes: lanesFrom({ analysis, file, evidence, range, places }),
        moments: sheet.moments.map(({ rows: own, picture: _, ...moment }) => ({
            ...moment,
            questions: questionsOf(checksOf.get(moment.id) ?? []),
            rows: own.map(({ id }) => id),
        })),
        rows: rows
            .sort((a, b) => a.fromSec - b.fromSec)
            .map(({ quality: _, ...row }) => ({ ...row, assumes: [...row.assumes] })),
        refused: (last?.refused ?? []).map(({ place, because }) => ({ place: placeIn(sheet, place), because })),
        marks: sheet.whole.marks,
        clues: clues(sheet.clues),
        judge: sheet.whole.judge,
    };
}

export function viewOf(analysis: Analysis, options: Pick<RunOptions, "sensors"> = {}): View {
    const { path, mark } = analysis.movie;
    const file = loadReadings(analysis.id);
    const now = movieMark(path);
    const input = {
        analysis,
        file,
        notes: loadNotes(analysis.id),
        movie: now === null ? ("gone" as const) : now === mark ? ("there" as const) : ("changed" as const),
    };

    if (!file) {
        return viewFrom({ ...input, metered: [], evidence: null });
    }

    const talk = measuredTalk(analysis, options);
    return viewFrom({ ...input, metered: metersOfAnalysis(analysis, talk), evidence: talk.evidence });
}

/** The curves of a part, so that a zoom shows more and not the same values further apart. */
export function lanesOf(analysis: Analysis, part: Span): { lanes: Lane[] } & Span {
    const { range } = analysis;
    const fromSec = Math.max(range.fromSec, part.fromSec);
    const toSec = Math.min(range.toSec, part.toSec);
    const file = loadReadings(analysis.id);

    if (!file || toSec <= fromSec) {
        return { fromSec, toSec, lanes: [] };
    }

    const { evidence } = measuredTalk(analysis);
    return {
        fromSec,
        toSec,
        lanes: lanesFrom({ analysis, file, evidence, range: { fromSec, toSec }, places: LANE_VALUES }),
    };
}
