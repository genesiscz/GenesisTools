import { CHAT_DELAY_SEC } from "../chat-signal";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import type { FactOf, FactsFile } from "../facts";
import { factsOf } from "../facts";
import { defineParams, type ValuesOf } from "../params";
import type { ClipContext, Variant } from "../proposals";
import { wordMatcher } from "../words";
import { sec } from "./make";

/** What a hook may take of the clip's start: the versions differ in these seconds and in nothing else. */
const HOOK_SEC = 3;

const PARAMS = defineParams([
    {
        id: "when",
        label: "The part that comes first",
        kind: "span",
        minSec: 0.6,
        maxSec: 6,
        default: null,
        main: true,
        help: "Your own choice stands beside the versions that were found",
    },
]);

const MIN_SEC = 0.8;
const BEFORE_PEAK_SEC = 1.2;
const LOUD_Z = 2;
const PAUSE_SEC = 0.45;
const MIN_WORDS = 3;
const ENDS_SENTENCE = /[.!?…]["“”'»)]*$/u;

interface Range {
    fromSec: number;
    toSec: number;
    why: string;
}

const overlaps = (a: Range, b: Range) => a.fromSec < b.toSec && b.fromSec < a.toSec;

/** The seconds around a moment, moved to the edges of words where the length allows it. */
function around(facts: FactsFile, atSec: number, why: string): Range {
    const words = factsOf(facts, "word");
    const from = Math.max(0, atSec - BEFORE_PEAK_SEC);
    const cutWord = words.find((word) => word.fromSec < from && word.toSec > from && from - word.fromSec < 0.6);
    const fromSec = cutWord?.fromSec ?? from;
    const toSec = Math.min(facts.durationSec, fromSec + HOOK_SEC);
    const lastWord = words.find((word) => word.fromSec < toSec && word.toSec > toSec && word.fromSec > atSec + 0.4);
    return { fromSec, toSec: lastWord?.fromSec ?? toSec, why };
}

function loudest(facts: FactsFile): Range[] {
    return factsOf(facts, "loudness")
        .filter((fact) => fact.z >= LOUD_Z)
        .sort((a, b) => b.z - a.z)
        .map((fact) => around(facts, fact.atSec, `the loudest moment, at ${clockAt(fact.atSec)}`));
}

/** Where most people laugh in the chat within three seconds, dated back to what they laugh at. */
function mostLaughs(facts: FactsFile, context: ClipContext): Range[] {
    const matcher = wordMatcher(context.streamer?.words);
    const laughs = (text: string) => matcher.kindsOf(text, []).includes("laugh");
    return factsOf(facts, "chat-spike")
        .map((spike: FactOf<"chat-spike">) => {
            const times = (spike.messages ?? [])
                .filter((message) => laughs(message.text))
                .map((message) => message.atSec);
            const windows = times.map((atSec) => ({
                atSec: Math.max(0, atSec - CHAT_DELAY_SEC),
                count: times.filter((other) => other >= atSec && other < atSec + HOOK_SEC).length,
            }));
            const best = windows.sort((a, b) => b.count - a.count)[0];
            return best ?? { atSec: spike.fromSec, count: spike.sample.filter(laughs).length };
        })
        .filter((spike) => spike.count > 0)
        .sort((a, b) => b.count - a.count)
        .map(({ atSec, count }) =>
            around(facts, atSec, `the moment with most laughs in chat (${count}), at ${clockAt(atSec)}`)
        );
}

/** Whole sentences that fit. Captions without full stops end a sentence at a pause. */
function sentences(facts: FactsFile): Range[] {
    const words = factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);
    const punctuated = words.some((word) => ENDS_SENTENCE.test(word.text));
    const found: Array<FactOf<"word">[]> = [[]];

    for (const [index, word] of words.entries()) {
        const next = words[index + 1];
        found.at(-1)?.push(word);

        if (!next || (punctuated ? ENDS_SENTENCE.test(word.text) : next.fromSec - word.toSec >= PAUSE_SEC)) {
            found.push([]);
        }
    }

    return found
        .filter((sentence) => sentence.length >= MIN_WORDS)
        .map((sentence) => ({
            fromSec: Math.max(0, sentence[0].fromSec - 0.05),
            toSec: Math.min(facts.durationSec, (sentence.at(-1)?.toSec ?? 0) + 0.1),
            why: `the shortest whole sentence, "${sentence.map((word) => word.text.trim()).join(" ")}"`,
        }))
        .sort((a, b) => a.toSec - a.fromSec - (b.toSec - b.fromSec));
}

interface Start {
    id: string;
    title: string;
    range: Range;
}

/** The strong parts that can stand first, each once: the loudest, the one with most laughs, the shortest sentence. */
function startsOf({ facts, context }: Scene): Start[] {
    const start = Math.min(...context.kept.map((part) => part.fromSec));
    const taken: Range[] = [];
    const sources = [
        { id: "loudest", title: "The loudest moment first", ranges: loudest(facts) },
        { id: "laughs", title: "Most laughs in chat first", ranges: mostLaughs(facts, context) },
        { id: "sentence", title: "The shortest sentence first", ranges: sentences(facts) },
    ];
    return sources.flatMap(({ id, title, ranges }): Start[] => {
        const range = ranges.find((item) => {
            const length = item.toSec - item.fromSec;
            return (
                length >= MIN_SEC &&
                length <= HOOK_SEC + 0.001 &&
                // What the clip starts with anyway is no hook, and what the edit cut away cannot play.
                item.fromSec >= start + HOOK_SEC &&
                context.kept.some((part) => part.fromSec <= item.fromSec && part.toSec >= item.toSec) &&
                !taken.some((other) => overlaps(item, other))
            );
        });

        if (!range) {
            return [];
        }

        taken.push(range);
        return [{ id, title, range }];
    });
}

const strongStarts = defineFact<Start[]>({
    id: "strong-starts",
    phrase: "two or more strong parts come later than three seconds after the start",
    none: "fewer than two parts of the clip are strong enough to stand first",
    find(scene) {
        const found = startsOf(scene);
        const say = `${found.length} strong parts come late, and the first seconds decide who stays`;
        const start = Math.min(...scene.context.kept.map((part) => part.fromSec));
        return found.length >= 2
            ? [
                  {
                      fromSec: start,
                      toSec: start + HOOK_SEC,
                      peakSec: start,
                      score: found.length / 3,
                      sure: 0.8,
                      say,
                      data: found,
                  },
              ]
            : [];
    },
});

export class ThreeHooks extends ClipEffect<typeof PARAMS> {
    readonly id = "three-hooks";
    readonly title = "Three hooks";
    readonly about =
        "The clip in up to three versions that start with another strong moment. Export each and let the views decide.";
    readonly group = "words";
    readonly size = "star";
    // It asks for work, one export for each version, so a single strong effect goes before it.
    readonly worth = 0.65;
    readonly stands = "start";
    readonly params = PARAMS;
    readonly when = strongStarts;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, { context }: Scene): Built | Refused {
        const chosen = own.when && { ...own.when, why: "the part that you chose" };
        const found = [
            ...(chosen ? [{ id: "own", title: "Your own part first", range: chosen }] : []),
            ...(strongStarts.of(moment) ?? []),
        ];
        const variants = found.map(({ id, title, range }): Variant => {
            const when = { fromSec: sec(range.fromSec), toSec: sec(range.toSec) };
            return {
                id,
                title,
                reason: `Starts with ${range.why}.`,
                ops: [{ op: "speed", from: when.fromSec, to: when.toSec, factor: 1, replayAt: 0 }],
                values: { when },
            };
        });
        const [first] = variants;

        if (!first) {
            return refuse("no part of the clip is strong enough to stand first");
        }

        const start = Math.min(...context.kept.map((part) => part.fromSec));
        const count = ["One start", "Two starts", "Three starts", "Four starts"][Math.min(3, variants.length - 1)];
        return {
            ops: first.ops,
            does: `Try ${count.toLowerCase()} for this clip`,
            note: `Only the first ${HOOK_SEC} seconds differ, so the views show which start keeps people.`,
            fromSec: start,
            toSec: start + HOOK_SEC,
            values: first.values,
            variants,
        };
    }
}

export const threeHooks = new ThreeHooks();
