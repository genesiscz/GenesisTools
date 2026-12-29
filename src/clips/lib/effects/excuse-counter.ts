import { type ArchiveEntry, loadEntries } from "../archive";
import { sameRecording } from "../archive-opposite";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import { defineParams, type ValuesOf } from "../params";
import type { ClipContext } from "../proposals";
import { TEXT_LOOK, WORDS, writeSeries } from "./text-parts";
import { decimal, label, plainWord, wordsOf } from "./words-of";

/** Words that people count with a grin. A streamer's own ones come from the `excuse` list of their memory. */
const EXCUSES = ["kamo", "lag", "laguje", "bug", "nahoda", "ping"];

const PARAMS = defineParams([
    { ...WORDS, label: "Name on the counter" },
    ...TEXT_LOOK,
    { id: "hours", label: "Say in how many hours", kind: "switch", default: true },
    {
        id: "seconds",
        label: "How long each number stays",
        kind: "number",
        min: 0.8,
        max: 4,
        step: 0.1,
        unit: "seconds",
        default: 1.6,
    },
]);

interface Counted {
    word: string;
    /** As he says it. */
    shown: string;
    /** How often it was said before the clip. */
    before: number;
    /** The seconds of the clip in which it is said. */
    at: number[];
    /** Where the clip starts in the recording. */
    fromSec: number;
}

/** The captions of the whole recording that this clip comes from. */
function recordingOf(context: ClipContext): { entry: ArchiveEntry; fromSec: number } | null {
    const { source, streamer } = context.clip ?? {};

    if (!source?.url || !streamer) {
        return null;
    }

    const { url } = source;
    const entry = loadEntries(streamer).find((item) => sameRecording(item.url, url));
    return entry ? { entry, fromSec: source.fromSec } : null;
}

/**
 * How often the word stands in the captions of the recording before this second of it. A caption that runs over that
 * second is split: each of its words has its own share of its time.
 */
export function saidUpTo(entry: ArchiveEntry, word: string, beforeSec: number): number {
    return saidOfList(entry, [word], beforeSec).get(word) ?? 0;
}

/** The same for every word of a list, with one walk over the captions. */
function saidOfList(entry: ArchiveEntry, list: readonly string[], beforeSec: number): Map<string, number> {
    const count = new Map(list.map((word) => [word, 0]));

    for (const { start, end, text } of entry.segments) {
        // No word of a caption is said before its start.
        if (end <= 0 || (start >= beforeSec && end >= start)) {
            continue;
        }

        const words = text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token));

        for (const [index, token] of words.entries()) {
            const word = start + ((end - start) * index) / words.length < beforeSec ? plainWord(token) : null;
            const before = word === null ? undefined : count.get(word);

            if (word !== null && before !== undefined) {
                count.set(word, before + 1);
            }
        }
    }

    return count;
}

export class ExcuseCounter extends ClipEffect<typeof PARAMS> {
    readonly id = "excuse-counter";
    readonly title = "Excuse counter";
    readonly about =
        "Counts a word over the whole recording up to the moment. It needs the recording's full captions in the archive.";
    readonly group = "words";
    readonly size = "large";
    readonly worth = 0.65;
    readonly needs = ["words"] as const;
    readonly params = PARAMS;
    readonly when: Condition;
    private readonly counted: FactCondition<Counted>;

    constructor(recording: typeof recordingOf = recordingOf) {
        super();
        this.counted = defineFact<Counted>({
            id: "counted-word",
            phrase: "he says a word again that he has said at least {least} times in this recording",
            none: ({ context }, read) =>
                recording(context)
                    ? `no word of the list is said here that was said ${read("least")} times in the recording`
                    : "the captions of the whole recording are not in the archive",
            numbers: [
                {
                    param: {
                        id: "least",
                        label: "How often the word must have been said",
                        kind: "number",
                        min: 2,
                        max: 100,
                        step: 1,
                        unit: "count",
                        default: null,
                    },
                    // A word said four times in hours is no habit that is worth a counter.
                    value: { careful: 15, normal: 8, wild: 4 },
                    loosest: "least",
                },
            ],
            find({ facts, context }, read) {
                const source = recording(context);

                if (!source) {
                    return [];
                }

                const list = [...EXCUSES, ...(context.streamer?.words.excuse ?? []).map(plainWord)];
                const words = wordsOf(facts);
                const here = [...new Set(list)].flatMap((word) => {
                    const said = words.filter((fact) => plainWord(fact.text) === word);
                    return said.length > 0 ? [{ word, said }] : [];
                });
                // One walk over the recording for all of them, and none when no word of the list is said here.
                const counts =
                    here.length > 0
                        ? saidOfList(
                              source.entry,
                              here.map(({ word }) => word),
                              source.fromSec
                          )
                        : null;
                const found = here.map(({ word, said }): Counted => {
                    const shown = said[0].text.replace(/[^\p{L}]+/gu, "").toLocaleLowerCase(context.language ?? "cs");
                    // What was said before the clip is counted in the recording, what is said in it from its own words.
                    const before = counts?.get(word) ?? 0;
                    return { word, shown, before, at: said.map((fact) => fact.fromSec), fromSec: source.fromSec };
                });
                const total = ({ before, at }: Counted) => before + at.length;
                return found
                    .filter((item) => total(item) >= read("least"))
                    .map((item) => ({
                        fromSec: item.at[0],
                        toSec: item.at.at(-1) ?? item.at[0],
                        peakSec: item.at[0],
                        score: Math.min(1, total(item) / 100),
                        sure: 0.9,
                        say: `he has said "${item.shown}" ${total(item)} times in ${decimal((item.fromSec + (item.at.at(-1) ?? 0)) / 3600, context.language)} h of this recording, by its captions`,
                        data: item,
                    }));
            },
        });
        this.when = this.counted;
    }

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const { facts, context } = scene;
        const found = this.counted.of(moment);

        if (!found) {
            return refuse("nothing is counted there");
        }

        const words = own.text ?? found.shown;
        const texts = found.at.map((from, index) => {
            const hours = decimal((found.fromSec + from) / 3600, context.language);
            const count = `${words}: ${found.before + index + 1}×`;
            const toSec = Math.min(facts.durationSec, found.at[index + 1] ?? from + own.seconds, from + own.seconds);
            return {
                text: own.hours ? `${count}\n${label(context.language, "hours", { n: hours })}` : count,
                during: { fromSec: from, toSec },
            };
        });
        const written = writeSeries({
            scene,
            own,
            texts,
            sizes: [0.06, 0.05],
            wanted: { x: 0.5, y: 0.2 },
            animate: { kind: "fade", ms: 100 },
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: written.ops,
                  does: `Count "${found.shown}"`,
                  toSec: texts.at(-1)?.during.toSec,
                  values: { ...written.values, text: words },
              };
    }
}

export const excuseCounter = new ExcuseCounter();
