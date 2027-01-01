import { type ChatLineFact, liveLines } from "../chat-lines";
import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { clockAt } from "../clock-text";
import { defineFact, type Moment, type Scene } from "../conditions";
import { defineParams, type ValuesOf } from "../params";
import { foldChat } from "../words";
import { TEXT_LOOK_LATER, WHEN, writeSeries } from "./text-parts";

/** What chat splits on. A new pair is one row. */
const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ["1", "2"],
    ["w", "l"],
    ["ano", "ne"],
    ["yes", "no"],
];
const WINDOW_SEC = 30;
const CELLS = 14;
/** How long the result stands after the last vote. */
const RESULT_SEC = 3;
interface VoteNeeds {
    /** So many people have to vote. */
    voters: number;
    /** With a smaller share on one side the chat agrees, which is no vote. */
    smaller: number;
}
const USUAL: VoteNeeds = { voters: 12, smaller: 0.25 };

const PARAMS = defineParams([
    { id: "left", label: "Name of the left side", kind: "text", maxChars: 18, default: null, main: true },
    { id: "right", label: "Name of the right side", kind: "text", maxChars: 18, default: null, main: true },
    { id: "numbers", label: "Show how many voted", kind: "switch", default: true },
    ...TEXT_LOOK_LATER,
    { ...WHEN, maxSec: 60 },
]);

export interface Vote {
    atSec: number;
    by: number;
    side: 0 | 1;
}

/** A vote is a message that says one side and nothing else: "1", "11111", "WWW", "ano ano". */
export function voteOf(text: string, pair: readonly [string, string]): 0 | 1 | null {
    const words = foldChat(text)
        .split(/\s+/)
        .filter(Boolean)
        .map((word) => (/^(\p{L}|\p{N})\1*$/u.test(word) ? word[0] : word));
    const side = words.length > 0 && words.every((word) => word === words[0]) ? pair.indexOf(words[0]) : -1;
    return side === 0 || side === 1 ? side : null;
}

/** Everybody counts once, with what they said last. */
export function standingAt(votes: readonly Vote[], atSec: number): [number, number] {
    const latest = new Map<number, 0 | 1>();

    for (const vote of votes) {
        if (vote.atSec <= atSec) {
            latest.set(vote.by, vote.side);
        }
    }

    const second = [...latest.values()].filter((side) => side === 1).length;
    return [latest.size - second, second];
}

export interface FoundVote {
    pair: readonly [string, string];
    votes: Vote[];
    voters: number;
}

/** The stretch of the clip with the most voters on a pair that the chat really splits on. */
export function findVote(lines: readonly ChatLineFact[], needs = USUAL): FoundVote | null {
    let best: FoundVote | null = null;

    for (const pair of PAIRS) {
        const votes = lines
            .flatMap((line): Vote[] => {
                const side = voteOf(line.text, pair);
                return side === null ? [] : [{ atSec: line.atSec, by: line.by, side }];
            })
            .sort((a, b) => a.atSec - b.atSec);
        // What each voter of the window said last, and how many of its votes the window holds.
        const voters = new Map<number, { side: 0 | 1; votes: number }>();
        const sides: [number, number] = [0, 0];
        let end = 0;

        for (const [index, first] of votes.entries()) {
            while (end < votes.length && votes[end].atSec < first.atSec + WINDOW_SEC) {
                const { by, side } = votes[end++];
                const voter = voters.get(by);

                if (voter) {
                    sides[voter.side]--;
                }

                voters.set(by, { side, votes: (voter?.votes ?? 0) + 1 });
                sides[side]++;
            }

            const [a, b] = sides;
            const splits = a + b >= needs.voters && Math.min(a, b) >= Math.max(2, (a + b) * needs.smaller);

            if (splits && a + b > (best?.voters ?? 0)) {
                best = { pair, votes: votes.slice(index, end), voters: a + b };
            }

            // The first vote leaves the window.
            const voter = voters.get(first.by);

            if (voter && --voter.votes === 0) {
                voters.delete(first.by);
                sides[voter.side]--;
            }
        }
    }

    return best;
}

export function barText(pair: readonly [string, string], [a, b]: [number, number], numbers = true): string {
    const filled = a + b === 0 ? CELLS / 2 : Math.round((a / (a + b)) * CELLS);
    const names = pair.map((name) => name.toUpperCase());
    const bar = `${names[0]} ${"█".repeat(filled)}${"░".repeat(CELLS - filled)} ${names[1]}`;
    return numbers ? `${bar}\n${a} : ${b}` : bar;
}

const split = defineFact<FoundVote>({
    id: "chat-splits",
    phrase: "{voters} people or more answer in two ways within 30 s, and {smaller} or more of them take the smaller side",
    none: "the chat does not split on two answers",
    numbers: [
        {
            param: {
                id: "voters",
                label: "How many people must vote",
                kind: "number",
                min: 4,
                max: 100,
                step: 1,
                unit: "count",
                default: null,
            },
            value: { careful: 20, normal: USUAL.voters, wild: 8 },
            loosest: "least",
        },
        {
            param: {
                id: "smaller",
                label: "How large the smaller side must be",
                kind: "number",
                min: 0.05,
                max: 0.5,
                step: 0.05,
                unit: "percent",
                default: null,
            },
            value: USUAL.smaller,
            loosest: "least",
        },
    ],
    find({ facts }, read) {
        const found = findVote(liveLines(facts), { voters: read("voters"), smaller: read("smaller") });

        if (!found) {
            return [];
        }

        const { pair, votes, voters } = found;
        const [a, b] = standingAt(votes, Number.POSITIVE_INFINITY);
        const fromSec = votes[0].atSec;
        return [
            {
                fromSec,
                toSec: Math.min(facts.durationSec, (votes.at(-1)?.atSec ?? fromSec) + RESULT_SEC),
                peakSec: fromSec,
                score: Math.min(1, 0.6 + voters / 125),
                sure: 0.95,
                say: `${a} people write "${pair[0]}" and ${b} write "${pair[1]}"`,
                data: found,
            },
        ];
    },
});

export class VoteBar extends ClipEffect<typeof PARAMS> {
    readonly id = "vote-bar";
    readonly title = "Vote bar";
    readonly about = "When chat splits on two answers, a bar fills with the real votes, one for each person.";
    readonly group = "chat";
    readonly size = "large";
    readonly worth = 0.9;
    readonly needs = ["chat"] as const;
    readonly limits = { perClip: 1, apartSec: 0, notWith: ["chat-storm", "mood-line"] };
    readonly params = PARAMS;
    readonly when = split;

    build(moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const found = split.of(moment) ?? findVote(liveLines(scene.facts), { voters: 2, smaller: 0 });

        if (!found) {
            return refuse("nobody votes in this clip");
        }

        const { votes } = found;
        const during = own.when ?? {
            fromSec: votes[0].atSec,
            toSec: Math.min(scene.facts.durationSec, (votes.at(-1)?.atSec ?? votes[0].atSec) + RESULT_SEC),
        };
        const pair = [own.left ?? found.pair[0], own.right ?? found.pair[1]] as const;
        const texts = Array.from({ length: Math.ceil(during.toSec - during.fromSec) }, (_, index) => {
            const fromSec = during.fromSec + index;
            return {
                text: barText(pair, standingAt(votes, fromSec + 1), own.numbers),
                during: { fromSec, toSec: Math.min(during.toSec, fromSec + 1) },
            };
        });
        const last = texts.at(-1);
        const series = writeSeries({
            scene,
            own,
            texts,
            ...(last ? { probe: { text: last.text, during } } : {}),
            sizes: [0.05, 0.042],
            wanted: { x: 0.5, y: 0.66 },
            wrap: 0.94,
            animate: { kind: "fade", ms: 100 },
        });
        return "refused" in series
            ? series
            : {
                  ops: series.ops,
                  does: `A bar with the votes of the chat from ${clockAt(during.fromSec)}`,
                  ...during,
                  values: { ...series.values, left: pair[0], right: pair[1], when: during },
              };
    }
}

export const voteBar = new VoteBar();
