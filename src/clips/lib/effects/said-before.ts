import { dateOfKickClip, loadEntries } from "../archive";
import { type Archive, indexArchive, oppositeCandidates, sameRecording } from "../archive-opposite";
import { type Built, ClipEffect, type Refused } from "../clip-effect";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import { type FactsFile, factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import { readable, spanOf, TEXT_LOOK_LATER, WHEN, WORDS, writeText } from "./text-parts";

const PAUSE_SEC = 1;
const MAX_WORDS = 30;

/** The sentences of the clip from its word facts, with the second where each starts and ends. */
export function spokenSentences(facts: FactsFile): Array<{ text: string; fromSec: number; toSec: number }> {
    const found: Array<{ text: string; fromSec: number; toSec: number }> = [];
    let open: { words: string[]; fromSec: number; toSec: number } | null = null;

    for (const word of factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec)) {
        if (open && word.fromSec - open.toSec > PAUSE_SEC) {
            found.push({ text: open.words.join(" "), fromSec: open.fromSec, toSec: open.toSec });
            open = null;
        }

        open ??= { words: [], fromSec: word.fromSec, toSec: word.toSec };
        open.words.push(word.text.trim());
        open.toSec = word.toSec;

        if (open.words.length >= MAX_WORDS || /[.!?…]["“”'»)]*$/u.test(word.text.trim())) {
            found.push({ text: open.words.join(" "), fromSec: open.fromSec, toSec: open.toSec });
            open = null;
        }
    }

    if (open) {
        found.push({ text: open.words.join(" "), fromSec: open.fromSec, toSec: open.toSec });
    }

    return found;
}

/** Nothing is written by itself. With words of a person the hit becomes a line in the picture. */
const PARAMS = defineParams([
    { ...WORDS, label: "Write this beside it" },
    ...TEXT_LOOK_LATER.map((param) => ({ ...param, after: "text" })),
    { ...WHEN, after: "text" },
]);
const SHOWN_SEC = 2.5;

function archiveOf({ context }: Scene): Archive | null {
    const streamer = context.clip?.streamer ?? context.streamer?.slug ?? null;
    const entries = streamer ? loadEntries(streamer) : [];
    return entries.length > 0 ? indexArchive(entries) : null;
}

/** The best "he said the opposite before" of the clip, as a note: a person checks it, so it draws nothing. */
export class SaidBefore extends ClipEffect<typeof PARAMS> {
    readonly id = "said-before";
    readonly title = "He said the opposite";
    readonly about =
        "Looks in the archive of the streamer for an earlier sentence that says the opposite, and only names it.";
    readonly group = "words";
    readonly size = "star";
    readonly worth = 0.6;
    readonly needs = ["words"] as const;
    // Most hits are unrelated sentences, and a false one harms a real person.
    readonly offAtFirst = true;
    readonly whyOff = "Most hits are unrelated sentences, and a false one harms a real person.";
    readonly params = PARAMS;
    readonly when: Condition;
    private readonly opposites: FactCondition<string>;

    constructor(archive: (scene: Scene) => Archive | null = archiveOf) {
        super();
        this.opposites = defineFact<string>({
            id: "opposite",
            phrase: "an earlier recording holds a sentence that seems to say the opposite",
            none: "the archive holds no sentence that says the opposite",
            numbers: [
                {
                    param: {
                        id: "alike",
                        label: "How well the two sentences must fit",
                        kind: "number",
                        min: 0.3,
                        max: 1,
                        step: 0.05,
                        unit: "percent",
                        default: null,
                    },
                    // A weak guess is not worth a person's time.
                    value: { careful: 0.6, normal: 0.45, wild: 0.35 },
                    loosest: "least",
                },
            ],
            find(scene, read) {
                const known = archive(scene);

                if (!known) {
                    return [];
                }

                const url = scene.context.clip?.source.url ?? null;
                const own = url ? known.sentences.find(({ said }) => sameRecording(said.entry.url, url)) : undefined;
                const date = own?.said.entry.date ?? (url ? dateOfKickClip(url) : null);
                return spokenSentences(scene.facts).flatMap(({ text, fromSec, toSec }) => {
                    const [found] = oppositeCandidates({ text, url, date }, known);
                    return found && found.score >= read("alike")
                        ? [
                              {
                                  fromSec,
                                  toSec: Math.max(toSec, fromSec + 0.5),
                                  peakSec: fromSec,
                                  score: Math.min(1, found.score),
                                  sure: 0.5,
                                  say: found.reason,
                                  data: found.reason,
                              },
                          ]
                        : [];
                });
            },
        });
        this.when = this.opposites;
    }

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const reason = this.opposites.of(moment) ?? "You put it there.";

        if (!own.text) {
            return { ops: [], does: "", reason };
        }

        const during = spanOf(own.when, readable(moment, own.text, scene, SHOWN_SEC));
        const written = writeText({
            scene,
            own,
            text: own.text,
            during,
            sizes: [0.06, 0.05],
            wanted: { x: 0.5, y: 0.6 },
            insists: true,
        });
        return "refused" in written
            ? written
            : { ops: [written.op], does: "", reason, ...during, values: { ...written.values, when: during } };
    }
}

export const saidBefore = new SaidBefore();
