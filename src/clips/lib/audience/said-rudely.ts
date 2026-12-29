import { type FactsFile, factsOf } from "../facts";
import type { ClipContext } from "../proposals";
import { type SwearLevel, swearLevel } from "../swears";
import { heardSpan, type Said } from "./cover";

/** Two words never begin this close together; captions that spread a line over its time can say so. */
const ONE_WORD_SEC = 0.1;

type Knows = Pick<ClipContext, "streamer" | "swears">;

/** How rude a word is for this streamer: what a person said himself goes before the lists. */
export const rudeness = (text: string, { streamer, swears }: Knows): SwearLevel | undefined =>
    swearLevel(text, swears?.always ?? streamer?.words.swear, swears?.never ?? streamer?.words["no-swear"]);

/** Every rude word of the clip by itself, in the order in which they are said, also the ones that YouTube left out. */
export function saidRudely(facts: FactsFile, knows: Knows): Said[] {
    const said = factsOf(facts, "word").flatMap((word): Said[] => {
        const level = rudeness(word.text, knows);
        const text = word.text.trim();
        return level
            ? [{ word: heardSpan(word, text.length), text, level, estimated: word.estimated, censored: false }]
            : [];
    });
    const hidden = factsOf(facts, "censored").map(
        (item): Said => ({
            ...{ word: heardSpan(item), text: "", level: "strong" },
            ...{ estimated: item.estimated, censored: true },
        })
    );
    return [...said, ...hidden]
        .sort((a, b) => a.word.fromSec - b.word.fromSec)
        .reduce<Said[]>((all, item) => {
            const last = all.at(-1);

            if (!last || item.word.fromSec - last.word.fromSec >= ONE_WORD_SEC) {
                all.push(item);
            } else {
                all[all.length - 1] = together(last, item);
            }

            return all;
        }, []);
}

/** Two readings of one word: what is worse about it in either one counts. */
const together = (a: Said, b: Said): Said => ({
    ...a,
    text: a.text || b.text,
    level: a.level === "strong" || b.level === "strong" ? "strong" : (a.level ?? b.level),
    censored: a.censored || b.censored,
    estimated: a.estimated || b.estimated,
    word: { fromSec: a.word.fromSec, toSec: Math.max(a.word.toSec, b.word.toSec) },
});

/** The word that is said at a second, whether it is rude or not; half a second when nobody speaks there. */
export function saidAt(facts: FactsFile, atSec: number, knows: Knows): Said {
    return saidFinder(facts, knows)(atSec);
}

/** `saidAt` for many seconds of one clip: the rude words and the spoken ones are listed once for all of them. */
export function saidFinder(facts: FactsFile, knows: Knows): (atSec: number) => Said {
    let lists: { rude: Said[]; words: ReturnType<typeof spokenWords> } | undefined;

    return (atSec) => {
        lists ??= { rude: saidRudely(facts, knows), words: spokenWords(facts) };
        const rude = lists.rude.find(({ word }) => word.fromSec <= atSec + 0.02 && word.toSec > atSec);

        if (rude) {
            return rude;
        }

        const word =
            lists.words.find((item) => item.fromSec <= atSec + 0.001 && item.toSec > atSec) ??
            lists.words.find((item) => item.fromSec <= atSec + 0.15 && item.toSec >= atSec - 0.05);
        const text = word?.text.trim() ?? "";
        return word
            ? { word: heardSpan(word, text.length), text, level: null, estimated: word.estimated, censored: false }
            : { word: { fromSec: atSec, toSec: atSec + 0.5 }, text, level: null, estimated: false, censored: false };
    };
}

const spokenWords = (facts: FactsFile) => factsOf(facts, "word").filter((item) => item.text.trim() !== "");
