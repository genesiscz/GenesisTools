import { SafeJSON } from "@genesiscz/utils/json";
import type { ScienceId } from "@genesiscz/utils/video/measure/science";
import { z } from "zod";
import { asData, type ModelDoor, RULES } from "../model/door";
import { type Blank, blankSchema, type Filled, filledSchema, isEmpty, problemsOf } from "./blank";
import { factsOf, type Sheet } from "./sheet";

export interface Refused {
    /** "whole", "clue pitch" or "moment speaker:A/28.6". */
    place: string;
    because: string[];
}

interface Place {
    name: string;
    judge: unknown;
    keep(into: Filled, blank: Blank): void;
}

const NOTHING: Blank = { description: null, proofs: [], against: [], confidence: null, settles: null };

/** Takes each blank by itself, so that one bad sentence does not cost the good ones. */
function taken(places: readonly Place[], sheet: Sheet): { filled: Filled; refused: Refused[] } {
    const facts = factsOf(sheet);
    const filled: Filled = { whole: { ...NOTHING }, clues: [], moments: [] };
    const refused: Refused[] = [];

    for (const { name, judge, keep } of places) {
        const read = blankSchema.safeParse(judge);

        if (!read.success) {
            refused.push({
                place: name,
                because: read.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`),
            });
            continue;
        }

        const because = problemsOf(read.data, facts);

        if (because.length > 0) {
            refused.push({ place: name, because });
        } else if (!isEmpty(read.data)) {
            keep(filled, read.data);
        }
    }

    return { filled, refused };
}

function placesOf(
    answer: {
        whole: unknown;
        clues: Array<{ id: string; judge: unknown }>;
        moments: Array<{ id: string; judge: unknown }>;
    },
    sheet: Sheet
): Place[] {
    const known = (list: typeof answer.clues, has: (id: string) => boolean) => list.filter(({ id }) => has(id));
    return [
        {
            name: "whole",
            judge: answer.whole,
            keep: (into, blank) => {
                into.whole = blank;
            },
        },
        ...known(answer.clues, (id) => id in sheet.clues).map(
            ({ id, judge }): Place => ({
                name: `clue ${id}`,
                judge,
                keep: (into, blank) => into.clues.push({ id, judge: blank }),
            })
        ),
        ...known(answer.moments, (id) => sheet.moments.some((one) => one.id === id)).map(
            ({ id, judge }): Place => ({
                name: `moment ${id}`,
                judge,
                keep: (into, blank) => into.moments.push({ id, judge: blank }),
            })
        ),
    ];
}

/** Puts the saved blanks back into a file. */
export function withBlanks(sheet: Sheet, { whole, clues, moments }: Filled, by: string): Sheet {
    const ofClue = new Map(clues.map(({ id, judge }) => [id, judge]));
    const ofMoment = new Map(moments.map(({ id, judge }) => [id, judge]));
    return {
        ...sheet,
        fill: { ...sheet.fill, by },
        clues: Object.fromEntries(
            Object.entries(sheet.clues).map(([id, clue]) => [
                id as ScienceId,
                { ...clue, judge: ofClue.get(id) ?? clue.judge },
            ])
        ),
        moments: sheet.moments.map((one) => ({ ...one, judge: ofMoment.get(one.id) ?? one.judge })),
        whole: { ...sheet.whole, judge: whole },
    };
}

const looseSchema = z.object({
    kind: z.literal("readout"),
    analysis: z.string(),
    fill: z.object({ by: z.string().nullable() }),
    clues: z.record(z.string(), z.looseObject({ judge: z.unknown() })),
    moments: z.array(z.looseObject({ id: z.string(), judge: z.unknown() })),
    whole: z.looseObject({ judge: z.unknown() }),
});
export type FilledFile = z.infer<typeof looseSchema>;

export function readFilled(text: string): FilledFile {
    const read = looseSchema.safeParse(SafeJSON.parse(text, { strict: true }));

    if (!read.success) {
        throw new Error(
            `This is no readout file: ${read.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ")}`
        );
    }

    return read.data;
}

const without = (value: unknown): string =>
    SafeJSON.stringify(value, (key: string, one: unknown) =>
        key === "judge" || key === "picture" ? undefined : one
    ) ?? "";

/** The blanks of a file that somebody filled in. Its other values are compared and never taken. */
export function takeFile(file: FilledFile, sheet: Sheet): { filled: Filled; refused: Refused[]; changed: string[] } {
    const clues = Object.entries(file.clues).map(([id, { judge }]) => ({ id, judge }));
    const moments = file.moments.map(({ id, judge }) => ({ id, judge }));
    const changed = [
        ...Object.entries(file.clues)
            .filter(([id, clue]) => id in sheet.clues && without(clue) !== without(sheet.clues[id as ScienceId]))
            .map(([id]) => `clue ${id}`),
        ...file.moments
            .filter((one) => without(one) !== without(sheet.moments.find(({ id }) => id === one.id)))
            .map(({ id }) => `moment ${id}`),
        ...(without(file.whole) === without(sheet.whole) ? [] : ["whole"]),
    ];
    return { ...taken(placesOf({ whole: file.whole.judge, clues, moments }, sheet), sheet), changed };
}

/** What a model of an account gets: the same file, with the words of people between markers. */
function promptOf(sheet: Sheet, refused: readonly Refused[]): string {
    return [
        "This is what was measured in a video, as JSON. Answer with the blanks only: one for the whole, and one for each clue and moment about which you have something to say, by its id.",
        ...sheet.fill.how.map((rule) => `- ${rule}`),
        "",
        asData(
            SafeJSON.stringify(sheet, (key: string, one: unknown) =>
                ["judge", "fill", "picture", "made"].includes(key) ? undefined : one
            ) ?? ""
        ),
        ...(refused.length > 0
            ? [
                  "",
                  "These blanks of your last answer were refused. Write them again without that:",
                  ...refused.map(({ place, because }) => `- ${place}: ${because.join("; ")}`),
              ]
            : []),
    ].join("\n");
}

/** The first request as it goes out, for the question about the account. */
export const firstAsk = (sheet: Sheet): string => `${RULES}\n\n${promptOf(sheet, [])}`;

/** Asks twice at most. A blank that is refused twice stays empty, and the reason is kept. */
export async function askForBlanks(
    sheet: Sheet,
    door: Pick<ModelDoor, "ask">
): Promise<{ filled: Filled; refused: Refused[] }> {
    let best: ReturnType<typeof taken> = { filled: { whole: { ...NOTHING }, clues: [], moments: [] }, refused: [] };

    for (let round = 0; round < 2; round++) {
        const answer = filledSchema.safeParse(
            await door.ask({ system: RULES, prompt: promptOf(sheet, best.refused), images: [], schema: filledSchema })
        );
        const now = answer.success
            ? taken(placesOf(answer.data, sheet), sheet)
            : {
                  ...best,
                  refused: [
                      {
                          place: "whole",
                          because: answer.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`),
                      },
                  ],
              };
        best = { filled: joined(best.filled, now.filled), refused: now.refused };

        if (best.refused.length === 0) {
            break;
        }
    }

    return best;
}

/** The second answer wins, and a blank that only the first one had stays. */
function joined(first: Filled, second: Filled): Filled {
    const both = (a: Filled["clues"], b: Filled["clues"]) => [
        ...a.filter(({ id }) => !b.some((one) => one.id === id)),
        ...b,
    ];
    return {
        whole: isEmpty(second.whole) ? first.whole : second.whole,
        clues: both(first.clues, second.clues),
        moments: both(first.moments, second.moments),
    };
}
