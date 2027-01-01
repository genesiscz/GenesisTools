import { type Built, ClipEffect, type Refused, refuse } from "../clip-effect";
import { defineFact, type FactCondition, type Moment, type Scene } from "../conditions";
import type { FactsFile } from "../facts";
import { type Heard, heardIn, mentionsOf } from "../heard";
import { defineParams, type ValuesOf } from "../params";
import type { ClipContext } from "../proposals";
import { foldChat } from "../words";
import { sec } from "./make";

const PARAMS = defineParams([
    {
        id: "words",
        label: "Listen for these words too",
        kind: "text",
        maxChars: 300,
        default: null,
        main: true,
        help: "Write commas between them.",
    },
    {
        id: "never",
        label: "Never mind these words",
        kind: "text",
        maxChars: 300,
        default: null,
        main: true,
        help: "Write commas between them.",
    },
    {
        id: "action",
        label: "What to do about it",
        kind: "choice",
        options: [
            { id: "tell", title: "Only tell me" },
            { id: "cut", title: "Cut these seconds out" },
        ],
        default: "tell",
        main: true,
    },
    {
        id: "room",
        label: "Seconds to cut before and after",
        kind: "number",
        min: 0,
        max: 10,
        step: 0.1,
        unit: "seconds",
        default: 1.5,
        after: "action",
    },
]);

/** A word takes about a second. */
const untilOf = ({ atSec, toSec }: Pick<Heard, "atSec" | "toSec">) => toSec ?? atSec + 1;
/** One mention with every place of it, so that a cut takes all of them. */
export interface Mention extends Heard {
    places: readonly Heard[];
}
const endOf = ({ places }: Mention) => Math.max(...places.map(untilOf));
/** With more than this gone, there is no clip left. */
const MOST_CUT = 0.85;

export interface HeardWarningWords {
    id: string;
    title: string;
    about: string;
    /** Written for folded text: no accents, small letters. */
    pattern: RegExp;
    where?: Heard["where"];
    /** A line that says this too means something else. */
    unless?: RegExp;
    /** Somebody has looked at what it finds in real clips, so it works without being switched on. */
    isOn?: true;
    /** What shows the same without one of the words. */
    seen?: (facts: FactsFile) => Heard[];
    phrase: string;
    none: string;
    /** What a person reads about the places. */
    reason: (hits: readonly Heard[], context: ClipContext) => string;
}

const listOf = (text: string | null) =>
    (text ?? "")
        .split(",")
        .map((word) => foldChat(word).trim())
        .filter(Boolean);
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Warns when some words are said or show on the screen. A person can add words, and take away what is none. */
export class HeardWarning extends ClipEffect<typeof PARAMS> {
    readonly id: string;
    readonly title: string;
    readonly about: string;
    readonly group = "guards";
    readonly worth = 1;
    readonly guard = true;
    readonly offAtFirst?: true;
    readonly onlyHere = ["action"];
    readonly params = PARAMS;
    readonly when: FactCondition<Mention[]>;

    constructor(private readonly words: HeardWarningWords) {
        super();
        this.id = words.id;
        this.title = words.title;
        this.about = words.about;
        this.offAtFirst = words.isOn ? undefined : true;
        this.when = defineFact<Mention[]>({
            id: "words-of-it",
            phrase: `${words.phrase}, {times} times or more`,
            none: words.none,
            numbers: [
                {
                    param: {
                        id: "times",
                        label: "How many mentions it takes",
                        kind: "number",
                        min: 1,
                        max: 10,
                        step: 1,
                        unit: "count",
                        default: null,
                    },
                    value: 1,
                    loosest: "least",
                },
            ],
            find: (scene, read) => {
                const hits = this.hits(scene);
                return hits.length >= read("times")
                    ? [
                          {
                              fromSec: hits[0].atSec,
                              toSec: Math.min(scene.facts.durationSec, Math.max(...hits.map(endOf))),
                              peakSec: hits[0].atSec,
                              score: 1,
                              sure: 1,
                              say: words.phrase,
                              data: hits,
                          },
                      ]
                    : [];
            },
        });
    }

    private hits({ facts, context }: Scene, own = context.values(this.id, PARAMS)): Mention[] {
        const more = listOf(own.words).map(escaped);
        const never = listOf(own.never);
        const keep = (hits: readonly Heard[]) =>
            hits
                .filter((hit) => !this.words.where || hit.where === this.words.where)
                .filter((hit) => !never.some((word) => foldChat(hit.text).includes(word)));
        const listed = heardIn(facts, this.words.pattern).filter((hit) => !this.words.unless?.test(foldChat(hit.text)));
        const added = more.length > 0 ? heardIn(facts, new RegExp(more.join("|"))) : [];
        // A picture that was seen has its own span already, so it is no part of a row of words.
        const groups = [
            ...mentionsOf(keep(listed)),
            ...mentionsOf(keep(added)),
            ...keep(this.words.seen?.(facts) ?? []).map((hit) => [hit]),
        ].sort((a, b) => a[0].atSec - b[0].atSec);
        // The same place found twice is one mention, with the places of both.
        const mentions: Array<Heard & { places: Heard[] }> = [];

        for (const places of groups) {
            const last = mentions.at(-1);

            if (last && places[0].atSec - last.atSec <= 0.01) {
                last.places.push(...places);
            } else {
                mentions.push({ ...places[0], places: [...places] });
            }
        }

        return mentions;
    }

    build(_moment: Moment, own: ValuesOf<typeof PARAMS>, scene: Scene): Built | Refused {
        const hits = this.hits(scene, own);

        if (hits.length === 0) {
            return refuse(this.words.none);
        }

        const { durationSec } = scene.facts;
        const parts: Array<{ from: number; to: number }> = [];

        // A thing on the screen stays between two looks at it, so its mention goes whole. Words go one by one.
        const spoken = hits.flatMap(({ places }) => places.filter(({ where }) => where === "said"));
        const shown = hits.flatMap((hit) => {
            const read = hit.places.filter(({ where }) => where === "on screen");
            return read.length > 0 ? [{ atSec: read[0].atSec, toSec: Math.max(...read.map(untilOf)) }] : [];
        });

        for (const place of [...spoken, ...shown].sort((a, b) => a.atSec - b.atSec)) {
            const part = {
                from: sec(place.atSec - own.room),
                to: sec(Math.min(durationSec, untilOf(place) + own.room)),
            };
            const last = parts.at(-1);

            if (last && part.from <= last.to) {
                last.to = Math.max(last.to, part.to);
            } else {
                parts.push(part);
            }
        }

        const cut = parts.reduce((sum, part) => sum + part.to - part.from, 0);

        if (own.action === "cut" && cut > durationSec * MOST_CUT) {
            return refuse("that would cut nearly the whole clip");
        }

        return {
            ops: own.action === "cut" ? parts.map((part) => ({ op: "cut", ...part })) : [],
            does: "",
            reason: this.words.reason(hits, scene.context),
            fromSec: hits[0].atSec,
            toSec: Math.min(durationSec, Math.max(...hits.map(endOf))),
        };
    }
}

export const mentions = (hits: readonly Heard[]) => `${hits.length} mention${hits.length === 1 ? "" : "s"}`;
/** What the streamer's profile says about it already. */
export function noted({ risks }: ClipContext, about: RegExp): string {
    const found = risks?.find((risk) => about.test(risk));
    return found ? ` The profile notes: ${found}` : "";
}
