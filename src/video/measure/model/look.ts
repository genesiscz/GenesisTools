import { join } from "node:path";
import { prepareVideoEvidence } from "@genesiscz/utils/video/evidence";
import { FAIRNESS, type ReaderFairnessId } from "@genesiscz/utils/video/measure/fairness";
import {
    type Mark,
    type MarkDraft,
    marksFrom,
    PROPERTIES,
    type PropertyId,
} from "@genesiscz/utils/video/measure/marks";
import { rowOf, sayTime } from "@genesiscz/utils/video/measure/say";
import { z } from "zod";
import type { RunOptions } from "../run";
import { type Analysis, analysisDir, loadNotes, loadReadings, saveNotes } from "../store";
import { spanOfExchange, type Talk, talkOf, withMarks, wordsOrWhy } from "../talk";
import { asData, type OpenDoor, openModelDoor, RULES } from "./door";

const SHEET_FRAMES = 16;
const MOST_FRAMES = 3 * SHEET_FRAMES;
const MOST_FPS = 2;

const text = z.string();

/** Every field is a word from our list or a sentence: a model writes no time and no value. */
export const lookSchema = z.object({
    watch: z.array(z.object({ label: text, why: text })),
    marks: z.array(z.object({ property: text, exchange: text, quotes: z.array(text) })),
    fairness: z.array(z.object({ speaker: text, id: text, answer: z.enum(["yes", "no", "unknown"]), because: text })),
});

const readerIds = Object.entries(FAIRNESS).flatMap(([id, { by, asks }]) =>
    by === "reader" ? [{ id: id as ReaderFairnessId, asks }] : []
);

async function sheetsOf(analysis: Analysis, signal?: AbortSignal): Promise<string[]> {
    const { fromSec, toSec } = analysis.range;
    const manifest = await prepareVideoEvidence({
        input: analysis.movie.path,
        outputRoot: join(analysisDir(analysis.id), "sheets"),
        settings: {
            fps: Math.max(0.001, Math.min(MOST_FPS, MOST_FRAMES / (toSec - fromSec))),
            framesPerImage: SHEET_FRAMES,
            minimumDifferencePct: 0,
            startUs: Math.round(fromSec * 1_000_000),
            endUs: Math.round(toSec * 1_000_000),
        },
        signal,
    });
    return manifest.sheets.map((sheet) => sheet.path);
}

export interface LookOptions extends RunOptions {
    door?: OpenDoor;
    sheets?: typeof sheetsOf;
}

export interface Looked {
    watch: Array<{ label: string; why: string }>;
    marks: Mark[];
    fairness: Array<{ speaker: string; id: string; answer: string; because: string }>;
    /** What the model named that is not in our lists or was never said. */
    dropped: string[];
    model: string;
}

function promptOf(analysis: Analysis, talk: Talk, labels: ReadonlyMap<string, string>, speakers: string[]) {
    const said = talk.exchanges.map(({ id, question, answer }) =>
        [`${id}`, `  ${question.speaker} asks: ${question.text}`, `  ${answer.speaker} answers: ${answer.text}`].join(
            "\n"
        )
    );
    const words = (talk.words ?? []).map((word) => word.text).join(" ");
    return [
        `The pictures are frames of the movie from ${sayTime(analysis.range.fromSec)} to ${sayTime(analysis.range.toSec)}, each with its time.`,
        "",
        "Questions and answers:",
        asData(said.length > 0 ? said.join("\n") : words),
        "",
        'Moments that you may name in "watch" (label: what it is):',
        ...[...labels].map(([label, what]) => `- ${label}: ${what}`),
        "",
        `Speakers: ${speakers.join(", ")}`,
        'Questions of a fair comparison that only a reader can answer (use "unknown" when you cannot tell):',
        ...readerIds.map(({ id, asks }) => `- ${id}: ${asks}`),
        "",
        "Marks that you may set on words of one exchange (quote the words exactly as they are written):",
        ...Object.entries(PROPERTIES)
            .filter(([id]) => id !== "differs-from-record")
            .map(([id, { asks }]) => `- ${id}: ${asks}`),
    ].join("\n");
}

/** A model picks what deserves a close measurement, marks words and answers what only a reader can. */
export async function look(analysis: Analysis, options: LookOptions = {}): Promise<Looked> {
    const { signal, door = openModelDoor, sheets = sheetsOf } = options;
    const talk = await talkOf(analysis, options);
    const words = wordsOrWhy(talk);
    const speakers = [...new Set((talk.turns ?? []).map(({ speaker }) => speaker))];
    const readings = loadReadings(analysis.id);
    const standing = (readings?.readings ?? [])
        .map((reading) => rowOf(reading, readings?.baselines ?? []))
        .filter((row) => row.standsOut);
    const labels = new Map<string, string>([
        ...talk.exchanges.map(({ id, question }): [string, string] => [
            id,
            `the exchange at ${sayTime(question.fromSec)}`,
        ]),
        ...standing.map((row): [string, string] => [row.id, `${row.title} at ${row.at}`]),
    ]);
    const images = await sheets(analysis, signal);
    const prompt = promptOf(analysis, talk, labels, speakers);
    const opened = await door({
        use: "look",
        purpose: `It looks at "${analysis.movie.path.split("/").at(-1)}" before it is measured.`,
        sends: {
            sources: [{ count: images.length, one: "picture sheet", many: "picture sheets" }],
            text: `${RULES}\n\n${prompt}`,
        },
        signal,
    });

    try {
        const answer = lookSchema.safeParse(
            await opened.ask({
                system: RULES,
                prompt,
                images,
                schema: lookSchema,
            })
        );

        if (!answer.success) {
            throw new Error("The model did not answer in the asked shape; nothing was saved");
        }

        return keep(analysis, talk, words, { ...answer.data, model: opened.model(), labels, speakers });
    } finally {
        await opened.close();
    }
}

function keep(
    analysis: Analysis,
    talk: Talk,
    words: NonNullable<Talk["words"]>,
    answer: z.output<typeof lookSchema> & { model: string; labels: ReadonlyMap<string, string>; speakers: string[] }
): Looked {
    const by = { kind: "model", model: answer.model } as const;
    const dropped: string[] = [];
    const watch = answer.watch.filter(({ label }) => {
        if (answer.labels.has(label)) {
            return true;
        }

        dropped.push(`there is no moment ${label}`);
        return false;
    });
    const drafts: MarkDraft[] = [];

    for (const { property, exchange, quotes } of answer.marks) {
        const found = talk.exchanges.find(({ id }) => id === exchange);

        if (!found || !(property in PROPERTIES)) {
            dropped.push(found ? `there is no mark ${property}` : `there is no exchange ${exchange}`);
            continue;
        }

        const within = spanOfExchange(found);
        drafts.push({
            property: property as PropertyId,
            // A contradiction can point back to words of an earlier exchange; only its first passage is in this one.
            quotes: quotes.map((quote, index) => (index === 0 ? { quote, within } : { quote })),
        });
    }

    const marked = marksFrom(drafts, words, by);
    dropped.push(...marked.dropped.map(({ because }) => because));
    const notes = loadNotes(analysis.id);
    const fairness = { ...notes.fairness };
    const answered: Looked["fairness"] = [];

    for (const { speaker, id, answer: verdict, because } of answer.fairness) {
        if (!answer.speakers.includes(speaker) || !readerIds.some((known) => known.id === id)) {
            dropped.push(`there is no question ${id} of speaker ${speaker}`);
            continue;
        }

        const of = `speaker:${speaker}`;

        // The answer of a person stays.
        if (fairness[of]?.[id]?.by.kind === "person") {
            continue;
        }

        fairness[of] = {
            ...fairness[of],
            [id]: { answer: verdict, because, by, at: new Date().toISOString(), agreed: false },
        };
        answered.push({ speaker, id, answer: verdict, because });
    }

    saveNotes(analysis.id, {
        ...notes,
        marks: withMarks(notes.marks, marked.marks),
        fairness,
        watch: watch.map((entry) => ({ ...entry, by })),
    });
    return { watch, marks: marked.marks, fairness: answered, dropped, model: answer.model };
}
