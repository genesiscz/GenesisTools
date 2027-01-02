import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";
import type { Moment } from "./find-score";
import { likedChance, readMomentModel } from "./moment-learn";
import { byStep } from "./moment-order";
import { mainReason, REASONS, type Reason, type reasonChoiceSchema, type Why } from "./reasons";
import { changeStreamerMemory, readStreamerMemory, type StreamerMemory } from "./streamer-memory";
import { changeTaste, readTaste } from "./taste";
import { foldChat, REACTION_KINDS, type WordMatcher, wordMatcher } from "./words";

/** What counts as a moment: for every streamer, and for one. The later one wins: the app, all, the streamer. */

type Choice = z.infer<typeof reasonChoiceSchema>;
type Rated = Pick<Moment, "why" | "score">;
export type Layer = "app" | "all" | "streamer";
export type Speaker = "chat" | "he";
type Taste = Pick<StreamerMemory, "reasons" | "words" | "said" | "wordsOff" | "wordsOn">;

/** How much each reason counts before anybody chose, and what usually stands around its peak. */
const APP: Record<Reason, Choice & { title: string }> = {
    viewers: { title: "Viewers made a clip of it", dots: 3, beforeSec: 18, afterSec: 14 },
    chat: { title: "The chat reacts", dots: 3, beforeSec: 20, afterSec: 25 },
    laugh: { title: "He laughs", dots: 2, beforeSec: 18, afterSec: 14 },
    shout: { title: "He shouts", dots: 2, beforeSec: 18, afterSec: 14 },
    said: { title: "What he says is worth a clip", dots: 2, beforeSec: 30, afterSec: 8 },
    game: { title: "Something happens in the game", dots: 2, beforeSec: 18, afterSec: 14 },
    quiet: { title: "It gets quiet", dots: 1, beforeSec: 18, afterSec: 14 },
    sound: { title: "It gets loud", dots: 1, beforeSec: 18, afterSec: 14 },
};
/** What a number of dots is worth. Only the way from the app's own dots counts, so nobody's list changes by itself. */
const WORTH = [0, 0.5, 1, 1.6];

export interface ReasonRow extends Choice {
    reason: Reason;
    title: string;
    layer: Layer;
}

export function reasonRows(streamer: string | null): ReasonRow[] {
    const all = readTaste().reasons;
    const own = streamer ? readStreamerMemory(streamer).reasons : {};
    return REASONS.map((reason) => ({
        ...{ reason, ...APP[reason], ...all[reason], ...own[reason] },
        layer: own[reason] ? "streamer" : all[reason] ? "all" : "app",
    }));
}

function change(streamer: string | null, next: (now: Taste) => Partial<Taste>): void {
    if (streamer) {
        changeStreamerMemory(streamer, next);
    } else {
        changeTaste(next);
    }
}

export function chooseReason(streamer: string | null, reason: Reason, choice: Partial<Choice>): void {
    change(streamer, ({ reasons }) => ({ reasons: { ...reasons, [reason]: { ...reasons[reason], ...choice } } }));
}

/** The moments as this person wants them: what he gave no dot is gone, and his seconds stand around the peak. */
export function asChosen(moments: readonly Moment[], streamer: string | null): Moment[] {
    const rows = new Map(reasonRows(streamer).map((row) => [row.reason, row]));
    const raised = new Set([...rows.values()].flatMap(({ reason, dots }) => (dots > APP[reason].dots ? [reason] : [])));
    const factorOf = ({ reason }: Why) => {
        const dots = rows.get(reason)?.dots ?? APP[reason].dots;
        return WORTH[dots] / WORTH[APP[reason].dots];
    };
    const worth = (why: readonly Why[]) => why.reduce((sum, part) => sum + part.score * part.weight, 0);
    return moments
        .flatMap((moment): Moment[] => {
            const before = worth(moment.why);
            const why = moment.why
                .map((part) => ({ ...part, weight: Math.round(part.weight * factorOf(part) * 100) / 100 }))
                .filter(({ weight }) => weight > 0);

            // A moment of an older kind has no numbers, so nobody can weigh it.
            if (before === 0) {
                return [moment];
            }

            if (why.length === 0) {
                return [];
            }

            const score = Math.round(((moment.score * worth(why)) / before) * 10) / 10;
            const says = new Set(why.map(({ say }) => say));
            const gone = new Set(moment.why.map(({ say }) => say).filter((say) => !says.has(say)));
            const reasons = moment.reasons.filter((say) => !gone.has(say));
            const row = rows.get(mainReason(why) ?? why[0].reason);
            // Viewers and a reader know where it starts and where the joke is over; his seconds are for the others.
            const isChosen = row && row.layer !== "app" && !moment.clipped && !moment.told;
            return [
                {
                    ...{ ...moment, score, why, reasons },
                    ...(isChosen
                        ? {
                              fromSec: Math.max(0, Math.round(moment.peakSec - row.beforeSec)),
                              toSec: Math.round(moment.peakSec + row.afterSec),
                              around: { beforeSec: row.beforeSec, afterSec: row.afterSec },
                          }
                        : {}),
                },
            ];
        })
        .sort(momentOrder(raised));
}

/**
 * The order of a list. Once the levels of a person taught something, the chance that he likes a moment decides and the
 * score breaks a tie; a reason that he gave more dots keeps the usual order, which follows his dots.
 */
export function momentOrder(raised: ReadonlySet<Reason> = new Set()): (a: Moment | Rated, b: Moment | Rated) => number {
    const model = raised.size > 0 ? null : readMomentModel();
    return model
        ? (a, b) => likedChance(model, b.why) - likedChance(model, a.why) || b.score - a.score
        : byStep(raised);
}

const offKey = (who: Speaker, word: string) => `${who}:${foldChat(word.trim())}`;
/** A word that a person adds counts as a cheer, unless the app knows a better kind for it. */
const NEW_WORD = "hype";

const layersOf = (streamer: string | null): Taste[] => [
    readTaste(),
    ...(streamer ? [readStreamerMemory(streamer)] : []),
];

/** What the chat of a streamer reacts with: the lists of the languages, his own words, and without those that are off. */
export function matcherFor(streamer: string | null): WordMatcher {
    const layers = layersOf(streamer);
    const extra = Object.fromEntries(
        REACTION_KINDS.map((kind) => [kind, layers.flatMap(({ words }) => words[kind] ?? [])])
    );
    return wordMatcher(extra, offWords(layers, "chat"));
}

/** The later layer wins: what it switches on is on, whatever stands before it. */
function offKeys(layers: readonly Taste[]): Set<string> {
    const off = new Set<string>();

    for (const { wordsOff, wordsOn } of layers) {
        for (const key of wordsOn) {
            off.delete(key);
        }

        for (const key of wordsOff) {
            off.add(key);
        }
    }

    return off;
}

const offWords = (layers: readonly Taste[], who: Speaker): string[] =>
    [...offKeys(layers)].flatMap((key) => (key.startsWith(`${who}:`) ? [key.slice(who.length + 1)] : []));

/** Other ways in which he or his chat asks for a clip. */
export function clipPhrasesFor(streamer: string | null): string[] {
    const layers = layersOf(streamer);
    const off = new Set(offWords(layers, "he"));
    return layers
        .flatMap(({ words, said }) => [...(words.clip ?? []), ...said])
        .filter((word) => !off.has(foldChat(word)));
}

export interface OwnWord {
    word: string;
    who: Speaker;
    on: boolean;
}

/** The words that a person added, for all or for this streamer. */
export function ownWords(streamer: string | null): OwnWord[] {
    const layers = layersOf(streamer);
    const rows = (who: Speaker, words: readonly string[]): OwnWord[] => {
        const off = new Set(offWords(layers, who));
        return [...new Map(words.map((word) => [foldChat(word), word])).values()].map((word) => ({
            ...{ word, who },
            on: !off.has(foldChat(word)),
        }));
    };
    return [
        ...rows(
            "chat",
            layers.flatMap(({ words }) => Object.values(words).flat())
        ),
        ...rows(
            "he",
            layers.flatMap(({ said }) => said)
        ),
    ];
}

/** Switches a word on or off, or adds one. Null takes a word away that a person added. */
export function chooseWord(streamer: string | null, word: string, who: Speaker, on: boolean | null): void {
    const key = offKey(who, word);
    const isSame = (other: string) => foldChat(other) === foldChat(word.trim());
    const isKnown =
        who === "chat"
            ? wordMatcher().kindsOf(word, []).length > 0 ||
              ownWords(streamer).some((own) => own.who === who && isSame(own.word))
            : ownWords(streamer).some((own) => own.who === who && isSame(own.word));
    const isOffBelow = streamer !== null && offKeys(layersOf(null)).has(key);
    change(streamer, ({ words, said, wordsOff, wordsOn }) => {
        const others = wordsOff.filter((item) => item !== key);
        const forced = wordsOn.filter((item) => item !== key);

        if (on === null) {
            const gone =
                who === "he"
                    ? { said: said.filter((item) => !isSame(item)) }
                    : {
                          words: Object.fromEntries(
                              Object.entries(words).map(([kind, list]) => [kind, list.filter((item) => !isSame(item))])
                          ),
                      };
            return { ...gone, wordsOff: others, wordsOn: forced };
        }

        const added = isKnown
            ? {}
            : who === "he"
              ? { said: [...said, word.trim()] }
              : { words: { ...words, [NEW_WORD]: [...(words[NEW_WORD] ?? []), word.trim()] } };
        return {
            ...added,
            wordsOff: on ? others : [...others, key],
            wordsOn: on && isOffBelow ? [...forced, key] : forced,
        };
    });
}

/** Names what was chosen, so that a list of moments knows whether it was made with it. */
export function tasteStamp(streamer: string | null): string {
    // `wordsOn` only when it says something, so that a list made before it existed is not old now.
    const chosen = layersOf(streamer).map(({ reasons, words, said, wordsOff, wordsOn }) => [
        reasons,
        words,
        said,
        wordsOff,
        ...(wordsOn.length > 0 ? [wordsOn] : []),
    ]);
    return Bun.hash(SafeJSON.stringify(chosen)).toString(36);
}
