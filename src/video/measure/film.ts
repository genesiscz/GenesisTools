import type { Drawing, DrawingDraft } from "@genesiscz/utils/recording-editor/drawing";
import { drawingSchema } from "@genesiscz/utils/recording-editor/drawing";
import { mediaLayerSchema } from "@genesiscz/utils/recording-editor/layers";
import { type EditClip, type EditProject, editProjectSchema } from "@genesiscz/utils/recording-editor/project";
import { type Channel, indexesOf, type Span, timeAt } from "@genesiscz/utils/video/measure/channel";
import type { Evidence } from "@genesiscz/utils/video/measure/detector";
import { DETECTORS } from "@genesiscz/utils/video/measure/detectors";
import type { QuantityId } from "@genesiscz/utils/video/measure/quantity";
import type { Reading } from "@genesiscz/utils/video/measure/reading";
import type { ReadingsFile } from "@genesiscz/utils/video/measure/run";
import { type ReadingRow, rowOf, sayValue } from "@genesiscz/utils/video/measure/say";
import { scienceOf } from "@genesiscz/utils/video/measure/science";

type MarkDraft = DrawingDraft["marks"][number];
type Box = [x: number, y: number, width: number, height: number];

export interface FilmChoices {
    /** The ids of the readings with a close-up; null: the ones furthest from the usual. */
    shown: readonly string[] | null;
    /** How many close-ups when nobody chose them. */
    closeUps: number;
    /** "sentences": what else causes such a moment, from the card of the science. */
    meanings: "off" | "sentences";
    countdown: boolean;
}

export const FILM_DEFAULTS: FilmChoices = { shown: null, closeUps: 5, meanings: "sentences", countdown: true };

export interface FilmInput {
    movie: { path: string; width: number; height: number; durationSec: number };
    range: Span;
    evidence: Evidence;
    readings: ReadingsFile;
    choices: FilmChoices;
}

export interface Film {
    edit: EditProject;
    /** By the name that the layers of the edit give as their file. */
    drawings: Readonly<Record<string, Drawing>>;
}

const COLOR = {
    ground: "#0A0F12",
    panel: "#121B20",
    text: "#E8F0F2",
    quiet: "#8FA3AB",
    measured: "#5BE0C8",
    event: "#FFB84D",
} as const;

/** Shares of a canvas of 16:9. The picture of the movie stands left, between the title and the lane. */
const PICTURE = { padding: 0.04, scale: 0.72 } as const;
const COLUMN = { x: 0.745, y: 0.13, width: 0.232, height: 0.7 } as const;
const LANE: Box = [0.0225, 0.87, 0.9545, 0.09];
const MARGIN = 0.014;
/** The recorder takes no longer name of a layer. */
const LONGEST_NAME = 40;
/** Of one dial with its title and its usual. */
const LIVE_HEIGHT = 0.25;

/** The smallest letters are 1.6% of the height, so a film that is less high than this cannot be read. */
const LEAST_HEIGHT = 1080;

const FREEZE_SEC = 4;
/** The slowest speed of the recorder: a frame stands nearly still and has no sound. */
const FREEZE_SPEED = 0.02;
/** What is heard is played again as it was. What is seen is slow and silent: below 0.25 the recorder plays no sound. */
const AGAIN_SPEED = { heard: 1, seen: 0.24 } as const;
const AROUND_SEC = 0.4;
const CURVE_AROUND_SEC = 2;
const LIVE_STEP_SEC = 0.2;
const LANE_VALUES = 1200;
const LEVEL = { low: -60, high: 0 } as const;

const us = (sec: number): number => Math.round(sec * 1_000_000);

interface CloseUp {
    /** From the id of the reading, so that a place that a person changed stays with it after a new run. */
    key: string;
    number: number;
    reading: Reading;
    row: ReadingRow;
    span: Span;
}

const keyOf = (id: string): string => id.replaceAll(/[^\p{L}\p{N}.]+/gu, "-");

const isOfPerson = ({ of }: Reading): boolean => !of.startsWith("thing:");

const isHeard = ({ detector }: Reading): boolean =>
    ["voice", "words"].includes(DETECTORS.find(({ id }) => id === detector.id)?.group ?? "");

/** The moments with a close-up in the order of the movie. Two that overlap would show the same seconds twice. */
function closeUpsOf({ readings, range, choices }: FilmInput): CloseUp[] {
    const events = readings.readings
        .filter(({ shape, outcome }) => shape.kind === "event" && outcome.state === "measured")
        .map((reading) => ({ reading, row: rowOf(reading, readings.baselines) }));
    const { shown } = choices;
    const wanted = shown
        ? events.filter(({ reading }) => shown.includes(reading.id))
        : events
              // A value of a thing is compared with nothing, and it is what the film is made for.
              .filter(({ reading, row }) => row.standsOut || reading.of.startsWith("thing:"))
              .sort((a, b) => Math.abs(b.reading.against?.robustZ ?? 0) - Math.abs(a.reading.against?.robustZ ?? 0));
    const picked: Omit<CloseUp, "number">[] = [];

    for (const { reading, row } of wanted) {
        const span = {
            fromSec: Math.max(range.fromSec, reading.when.fromSec - AROUND_SEC),
            toSec: Math.min(range.toSec, reading.when.toSec + AROUND_SEC),
        };
        const isFree = picked.every((one) => one.span.toSec <= span.fromSec || one.span.fromSec >= span.toSec);

        if (isFree && (shown || picked.length < choices.closeUps)) {
            picked.push({ key: keyOf(reading.id), reading, row, span });
        }
    }

    return picked.sort((a, b) => a.span.fromSec - b.span.fromSec).map((one, i) => ({ ...one, number: i + 1 }));
}

const againId = ({ key }: CloseUp): string => `again-${key}`;
const stillId = ({ key }: CloseUp): string => `still-${key}`;

/** The movie plays to the end of a moment, then the moment once more, then its peak stands still, then it goes on. */
function clipsOf({ range, movie }: FilmInput, closeUps: readonly CloseUp[]): EditClip[] {
    const clips: EditClip[] = [];
    let from = range.fromSec;

    for (const one of closeUps) {
        const { span, reading } = one;
        clips.push({ id: `play-${clips.length}`, fromUs: us(from), toUs: us(span.toSec), speed: 1 });
        clips.push({
            id: againId(one),
            fromUs: us(span.fromSec),
            toUs: us(span.toSec),
            speed: isHeard(reading) ? AGAIN_SPEED.heard : AGAIN_SPEED.seen,
        });
        const still = Math.min(reading.when.peakSec, movie.durationSec - FREEZE_SEC * FREEZE_SPEED);
        clips.push({
            id: stillId(one),
            fromUs: us(still),
            toUs: us(still + FREEZE_SEC * FREEZE_SPEED),
            speed: FREEZE_SPEED,
        });
        from = span.toSec;
    }

    if (us(range.toSec) > us(from)) {
        clips.push({ id: `play-${clips.length}`, fromUs: us(from), toUs: us(range.toSec), speed: 1 });
    }

    return clips;
}

/** The values of a span. Of many, the highest of each group stays, and a hole stays a hole. */
function valuesIn(channel: Channel, span: Span, most = Number.POSITIVE_INFINITY) {
    const { from, to } = indexesOf(channel.clock, span);
    const group = Math.max(1, Math.ceil((to - from) / most));
    const atUs: number[] = [];
    const values: (number | null)[] = [];

    for (let i = from; i < to; i += group) {
        const read = Array.from(channel.values.subarray(i, Math.min(to, i + group))).filter(
            (one) => !Number.isNaN(one)
        );
        const at = us(timeAt(channel.clock, i));

        if (at >= 0 && at > (atUs.at(-1) ?? -1)) {
            atUs.push(at);
            values.push(read.length > 0 ? Math.max(...read) : null);
        }
    }

    return atUs.length > 0 ? { atUs, values } : null;
}

/** The scale of a picture of values: a little more than what was read, and the usual is on it. */
function scaleOf(values: readonly (number | null)[], usual?: number): { low: number; high: number } {
    const read = [...values.filter((value) => value !== null), ...(usual === undefined ? [] : [usual])];
    const [low, high] = [Math.min(...read), Math.max(...read)];
    const more = Math.max((high - low) * 0.12, 1e-6);
    return { low: low - more, high: high + more };
}

interface Live {
    title: string;
    quantity: QuantityId;
    channel: Channel;
    usual: number;
}

/** What the column shows while the movie plays: the curves that were compared, each with its usual. */
function liveOf({ readings, evidence }: FilmInput): Live[] {
    return readings.readings
        .flatMap(({ shape, of, quantity, outcome, detector }): Live[] => {
            if (shape.kind !== "curve" || outcome.state !== "measured") {
                return [];
            }

            const channel = evidence.channel(shape.channel, of);
            const title = DETECTORS.find(({ id }) => id === detector.id)?.title ?? quantity;
            return "missing" in channel ? [] : [{ title, quantity, channel, usual: outcome.value }];
        })
        .slice(0, 2);
}

function liveMarks({ title, quantity, channel, usual }: Live, range: Span, top: number): MarkDraft[] {
    const all = valuesIn(channel, range);

    if (!all || all.values.every((value) => value === null)) {
        return [];
    }

    const spans: { fromUs: number; toUs: number; text: string }[] = [];

    for (let at = range.fromSec; at < range.toSec; at += LIVE_STEP_SEC) {
        const now = valuesIn(channel, { fromSec: at, toSec: at + LIVE_STEP_SEC });
        const value = now?.values.findLast((one) => one !== null);
        const text = value === undefined || value === null ? "..." : sayValue(quantity, value);
        const last = spans.at(-1);

        if (last?.text === text) {
            last.toUs = us(at + LIVE_STEP_SEC);
        } else {
            spans.push({ fromUs: us(at), toUs: us(at + LIVE_STEP_SEC), text });
        }
    }

    const x = COLUMN.x + MARGIN;
    const width = COLUMN.width - 2 * MARGIN;
    const marks: MarkDraft[] = [
        words(title, [x, top, width, 0.03], range, { size: 0.02, color: COLOR.quiet }),
        {
            kind: "gauge",
            as: "arc",
            ...all,
            ...scaleOf(all.values, usual),
            usual,
            box: [x + width / 2 - 0.05, top + 0.04, 0.1, 0.178],
            color: COLOR.measured,
        },
        {
            kind: "text",
            spans,
            size: 0.028,
            weight: "semibold",
            digits: true,
            align: "center",
            box: [x, top + 0.113, width, 0.04],
            color: COLOR.text,
        },
        words(`usual ${sayValue(quantity, usual)}`, [x, top + 0.205, width, 0.025], range, {
            size: 0.016,
            align: "center",
            color: COLOR.quiet,
        }),
    ];
    return marks;
}

type Look = Partial<Omit<Extract<MarkDraft, { kind: "text" }>, "kind" | "spans" | "box">> & { size: number };

const words = (text: string, box: Box, when: Span, look: Look): MarkDraft => ({
    kind: "text",
    spans: [{ fromUs: us(when.fromSec), toUs: us(when.toSec), text }],
    box,
    color: COLOR.text,
    ...look,
});

const panel = (): Extract<MarkDraft, { kind: "panel" }> => ({
    kind: "panel",
    box: [COLUMN.x, COLUMN.y, COLUMN.width, COLUMN.height],
    corner: 0.04,
    color: COLOR.panel,
});

/** The title, the column and the lane, which stand there as long as the movie plays. */
function panelDrawing(input: FilmInput, closeUps: readonly CloseUp[]): DrawingDraft {
    const { range, evidence } = input;
    const level = evidence.channel("sound.level", "sound");
    const sound = "missing" in level ? null : valuesIn(level, range, LANE_VALUES);
    const shows = { fromUs: us(range.fromSec), toUs: us(range.toSec) };
    const lives = liveOf(input);
    const marks: MarkDraft[] = [
        words("Measured, not judged", [LANE[0], 0.045, 0.4, 0.045], range, { size: 0.03, weight: "semibold" }),
        words(
            input.readings.readings.some(isOfPerson)
                ? "Each value is compared with other moments of the same person in this video"
                : "Each value has its error, and the length that was drawn sets the scale",
            [LANE[0], 0.086, 0.6, 0.03],
            range,
            { size: 0.018, color: COLOR.quiet }
        ),
        panel(),
        ...lives.flatMap((live, i) => liveMarks(live, range, COLUMN.y + 0.02 + i * LIVE_HEIGHT)),
    ];

    for (const [i, { number, row, reading }] of closeUps.entries()) {
        const { peakSec } = reading.when;
        marks.push(
            words(
                `${number}  ${row.at}  ${row.title} ${row.value}`,
                [
                    COLUMN.x + MARGIN,
                    COLUMN.y + 0.03 + lives.length * LIVE_HEIGHT + i * 0.032,
                    COLUMN.width - 2 * MARGIN,
                    0.03,
                ],
                { fromSec: peakSec, toSec: Math.max(range.toSec, peakSec + 1) },
                { size: 0.018, digits: true, color: COLOR.event }
            )
        );
    }

    if (sound) {
        marks.push({ kind: "curve", as: "bars", ...sound, ...LEVEL, shows, box: LANE, color: COLOR.measured });
    }

    if (closeUps.length > 0) {
        marks.push({
            kind: "events",
            spans: closeUps.map(({ number, reading: { when } }) => ({
                fromUs: us(when.fromSec),
                toUs: Math.max(us(when.fromSec) + 1, us(when.toSec)),
                label: String(number),
            })),
            shows,
            box: LANE,
            color: COLOR.event,
        });
    }

    return { version: 1, marks };
}

const asOneList = (sentences: readonly string[]): string =>
    sentences.map((one, i) => (i === 0 ? one : one.charAt(0).toLowerCase() + one.slice(1))).join(", ");

/** The card of one moment. It covers the column, and it has every sentence that the reading has: none is made here. */
function cardDrawing({ evidence, choices, movie }: FilmInput, { number, reading, row }: CloseUp): DrawingDraft {
    const always = { fromSec: 0, toSec: movie.durationSec };
    const around = {
        fromSec: Math.max(0, reading.when.fromSec - CURVE_AROUND_SEC),
        toSec: Math.min(movie.durationSec, reading.when.toSec + CURVE_AROUND_SEC),
    };
    const [name] = reading.basis.channels;
    const channel = name === undefined ? null : evidence.channel(name, reading.of);
    const curve = channel && !("missing" in channel) ? valuesIn(channel, around) : null;
    const detector = DETECTORS.find(({ id }) => id === reading.detector.id);
    const causes = detector && choices.meanings === "sentences" ? scienceOf(detector.science).usualCauses : [];
    const x = COLUMN.x + MARGIN;
    const width = COLUMN.width - 2 * MARGIN;
    const marks: MarkDraft[] = [{ ...panel(), edge: COLOR.event }];
    const line = (text: string, y: number, height: number, look: Look) => {
        marks.push(words(text, [x, COLUMN.y + y, width, height], always, look));
    };
    line(`${number}  ${row.title}  ${row.at}`, 0.02, 0.03, {
        size: 0.02,
        digits: true,
        color: COLOR.event,
    });
    line(row.value, 0.05, 0.075, { size: 0.056, weight: "bold", digits: true });
    line(row.error, 0.125, 0.05, { size: 0.017, color: COLOR.quiet });

    if (row.against) {
        line(row.against, 0.18, 0.055, { size: 0.02 });
    }

    if (row.chance) {
        line(row.chance, 0.24, 0.05, { size: 0.016, color: COLOR.quiet });
    }

    if (curve?.values.some((value) => value !== null)) {
        marks.push({
            kind: "curve",
            as: "line",
            ...curve,
            ...scaleOf(curve.values),
            shows: { fromUs: us(around.fromSec), toUs: us(around.toSec) },
            box: [x, COLUMN.y + 0.3, width, 0.15],
            color: COLOR.measured,
        });
    }

    if (causes.length > 0) {
        line("Everyday reasons for the same", 0.475, 0.025, { size: 0.016, color: COLOR.quiet });
        line(asOneList(causes.slice(0, 3)), 0.5, 0.1, { size: 0.018 });
    }

    if (reading.assumes.length > 0) {
        line(`Only if ${reading.assumes.join(", and ")}`, 0.6, 0.085, { size: 0.016, color: COLOR.quiet });
    }

    if (isOfPerson(reading)) {
        line("This cannot tell whether someone lied.", 0.66, 0.03, { size: 0.016, color: COLOR.quiet });
    }

    return { version: 1, marks };
}

/** The values of several channels of one clock at the same moments; null where one of them was not read. */
function together(channels: readonly Channel[], span: Span) {
    const [{ clock }] = channels;
    const { from, to } = indexesOf(clock, span);
    return Array.from({ length: to - from }, (_, i) => {
        const read = channels.map(({ values }) => values[from + i]);
        return { at: us(timeAt(clock, from + i)), read: read.some(Number.isNaN) ? null : read };
    }).filter(({ at }, i, all) => i === 0 || at > all[i - 1].at);
}

/** What was measured, on the picture itself: the line between the eyes, or the way of the thing through its flight. */
function pictureDrawing({ evidence, movie }: FilmInput, { reading, row, span }: CloseUp): DrawingDraft | null {
    const isThing = reading.of.startsWith("thing:");
    const names = isThing
        ? (["point.x", "point.y"] as const)
        : (["eye.left.x", "eye.left.y", "eye.right.x", "eye.right.y"] as const);
    const isSeen = DETECTORS.find(({ id }) => id === reading.detector.id)?.about === "face";
    const channels = names.flatMap((name) => {
        const channel = evidence.channel(name, reading.of);
        return "missing" in channel ? [] : [channel];
    });

    if ((!isThing && !isSeen) || channels.length < names.length) {
        return null;
    }

    const way: [number, number][] = [];
    const moments = together(channels, isThing ? reading.when : span).map(({ at, read }) => {
        if (!read) {
            return { at, points: null };
        }

        const [x1, y1, x2, y2] = read;

        if (isThing) {
            way.push([x1 / movie.width, y1 / movie.height]);
            return { at, points: [...way] };
        }

        const eyes: [number, number][] = [
            [x1, y1],
            [x2, y2],
        ];
        return { at, points: eyes };
    });

    if (moments.every(({ points }) => points === null)) {
        return null;
    }

    return {
        version: 1,
        marks: [
            {
                kind: "outline",
                as: "line",
                atUs: moments.map(({ at }) => at),
                points: moments.map(({ points }) => points),
                label: [{ fromUs: us(reading.when.fromSec), toUs: us(reading.when.toSec) + 1, text: row.value }],
                color: COLOR.event,
                line: 0.004,
            },
        ],
    };
}

const COUNTDOWN: DrawingDraft = {
    version: 1,
    marks: [
        {
            kind: "countdown",
            text: "goes on in",
            box: [COLUMN.x, COLUMN.y + COLUMN.height + 0.006, COLUMN.width, 0.03],
            color: COLOR.event,
        },
    ],
};

/** The film as an edit that opens in the recorder, and the drawings that stand on it. */
export function filmOf(input: FilmInput): Film {
    const { movie, readings, choices } = input;
    const closeUps = closeUpsOf(input);

    if (closeUps.length === 0 && liveOf(input).length === 0) {
        throw new Error("A film has nothing to show here: no curve was read, and no moment stands out");
    }

    const clips = clipsOf(input, closeUps);
    const drafts = new Map<string, DrawingDraft>([["panel", panelDrawing(input, closeUps)]]);
    const places: { id: string; name: string; file: string; clips?: string[]; on?: "picture" }[] = [
        { id: "panel", name: "Curves", file: "panel" },
    ];

    for (const one of closeUps) {
        const file = `card-${one.key}`;
        drafts.set(file, cardDrawing(input, one));
        const both = [againId(one), stillId(one)];
        const name = `${one.row.title} ${one.row.at}`;
        places.push({ id: file, name, file, clips: both });

        const onPicture = pictureDrawing(input, one);

        if (onPicture) {
            const seen = `picture-${one.key}`;
            drafts.set(seen, onPicture);
            places.push({ id: seen, name: `${name}, on the picture`, file: seen, clips: both, on: "picture" });
        }

        if (choices.countdown) {
            drafts.set("countdown", COUNTDOWN);
            places.push({
                id: `countdown-${one.key}`,
                name: `${name}, time left`,
                file: "countdown",
                clips: [stillId(one)],
            });
        }
    }

    const fileOf = (name: string) => `film/${name}.drawing.json`;
    const media = places.map(({ file, ...place }) =>
        mediaLayerSchema.parse({
            ...place,
            name: place.name.slice(0, LONGEST_NAME),
            kind: "drawing",
            file: fileOf(file),
            startUs: 0,
            endUs: us(movie.durationSec),
            width: 1,
        })
    );
    return {
        edit: editProjectSchema.parse({
            source: { video: movie.path, durationUs: us(movie.durationSec), width: movie.width, height: movie.height },
            clips: clips.filter(({ fromUs, toUs }) => toUs > fromUs),
            ...(movie.height < LEAST_HEIGHT ? { export: { size: { height: LEAST_HEIGHT } } } : {}),
            frame: {
                aspect: "16:9",
                fit: "contain",
                background: { kind: "color", colors: [COLOR.ground] },
                padding: PICTURE.padding,
                shadow: false,
                layout: { align: "left", scale: PICTURE.scale },
            },
            layers: { order: media.map(({ id }) => id), media },
            ...(readings.readings.some(isOfPerson)
                ? { cards: { end: { text: "These readings cannot tell whether someone lied.", seconds: 4 } } }
                : {}),
        }),
        drawings: Object.fromEntries([...drafts].map(([name, draft]) => [fileOf(name), drawingSchema.parse(draft)])),
    };
}
