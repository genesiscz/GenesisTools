import { type ArchiveEntry, loadEntries, sentencesOf } from "../archive";
import { sameRecording } from "../archive-opposite";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { type Condition, defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import type { ValuesOf } from "../params";
import { saidTogether } from "../phrases";
import type { ClipContext } from "../proposals";
import { readable, spanOf, TEXT, writeText } from "./text-parts";
import { label, plainWord, wordsOf } from "./words-of";

const SHOWN_SEC = 2.5;

const plainText = (text: string) => ` ${text.split(/\s+/).map(plainWord).filter(Boolean).join(" ")} `;

/** In how many of the recordings the phrase was said. */
export function recordingsWith(entries: readonly ArchiveEntry[], phrase: string): number {
    const wanted = plainText(phrase);
    return entries.filter((entry) =>
        plainText(
            sentencesOf(entry)
                .map((said) => said.text)
                .join(" ")
        ).includes(wanted)
    ).length;
}

/** The first moment of the clip where the words of the phrase follow each other. */
export function phraseAt(facts: FactsFile, phrase: string): number | null {
    const wanted = plainText(phrase).trim().split(" ");
    const words = wordsOf(facts);
    const at = words.findIndex(
        (_, index) =>
            wanted.every((word, step) => plainWord(words[index + step]?.text ?? "") === word) &&
            saidTogether(words, index, wanted.length)
    );
    return at < 0 ? null : words[at].fromSec;
}

/** The other recordings of the streamer. This one counts too, because the gag is said in it. */
function othersOf(context: ClipContext): ArchiveEntry[] {
    const { streamer, source } = context.clip ?? {};
    return streamer
        ? loadEntries(streamer).filter((entry) => !source?.url || !sameRecording(entry.url, source.url))
        : [];
}

interface Gag {
    phrase: string;
    count: number;
    of: number;
}

export class RunningGag extends ClipEffect<typeof TEXT> {
    readonly id = "running-gag";
    readonly title = "Running gag counter";
    readonly about =
        "A phrase that you name as a gag shows in how many recordings it was said. Name it in the streamer's `gag` list.";
    readonly group = "words";
    readonly size = "large";
    readonly worth = 0.55;
    readonly needs = ["words"] as const;
    readonly params = TEXT;
    readonly when: Condition;
    private readonly gags: FactCondition<Gag>;

    constructor(others: typeof othersOf = othersOf) {
        super();
        this.gags = defineFact<Gag>({
            id: "running-gag",
            phrase: "he says a phrase that you named as his running gag",
            none: ({ context }) =>
                context.streamer?.words.gag?.length
                    ? "none of his running gags is said here, or only in this recording"
                    : "no running gag of this streamer was named yet",
            find({ facts, context }) {
                const entries = others(context);
                return (context.streamer?.words.gag ?? []).flatMap((phrase) => {
                    const at = phraseAt(facts, phrase);
                    const count = at === null || entries.length === 0 ? 0 : recordingsWith(entries, phrase) + 1;
                    return at !== null && count >= 2
                        ? [
                              {
                                  fromSec: at,
                                  toSec: at,
                                  peakSec: at,
                                  score: Math.min(1, 0.5 + count / 20),
                                  sure: 0.9,
                                  say: `"${phrase}" is said in ${count} of the ${entries.length + 1} recordings that the archive holds`,
                                  data: { phrase, count, of: entries.length + 1 },
                              },
                          ]
                        : [];
                });
            },
        });
        this.when = this.gags;
    }

    build(moment: Moment, own: ValuesOf<typeof TEXT>, scene: Scene): Built | Refused {
        const gag = this.gags.of(moment);
        const text =
            own.text ??
            (gag && `„${gag.phrase}“\n${label(scene.context.language, "recordings", { n: gag.count, m: gag.of })}`);

        if (!text) {
            return refuse("no running gag is said in this clip");
        }

        const during = spanOf(own.when, readable(moment, text, scene, SHOWN_SEC));
        const written = writeText({
            scene,
            own,
            text,
            during,
            sizes: [0.05, 0.042],
            wanted: { x: 0.5, y: 0.2 },
            animate: { kind: "slideUp", ms: 250 },
            insists: own.text !== null,
        });
        return "refused" in written
            ? written
            : {
                  ops: [written.op],
                  does: `Count the running gag at ${clockAt(during.fromSec)}`,
                  ...during,
                  values: { ...written.values, text, when: during },
              };
    }
}

export const runningGag = new RunningGag();
