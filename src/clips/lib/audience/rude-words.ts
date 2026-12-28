import { withoutBleeped } from "../caption-text";
import type { ClipState } from "../clip-state";
import { bleep, rudeCovers } from "../effects/bleep";
import { factsOf } from "../facts";
import type { Proposal, ProposalsFile } from "../proposals";
import type { SwearLevel } from "../swears";
import type { Said, Span } from "./cover";
import { type Audience, levelNamed } from "./levels";
import { saidAt } from "./said-rudely";

/**
 * The rude words of a clip as a person sees them: each by itself, whether it is hidden now, and who said so. What is
 * hidden is read from what the clip really mutes, so the list never says something that nobody hears.
 */

/** A word and a choice about it are the same place when they are this close: scans of one word differ by a frame. */
export const SAME_PLACE_SEC = 0.06;

export interface RudeWord {
    /** From the hundredth of a second at which it is said. */
    id: string;
    fromSec: number;
    toSec: number;
    /** Empty: YouTube left it out, or nobody speaks there. */
    text: string;
    /** What is read there now: the word, or what stands instead of it. */
    reads: string;
    level: SwearLevel | null;
    estimated: boolean;
    censored: boolean;
    hidden: boolean;
    /** When it is hidden, with the room around it; null for a word that is heard. */
    cover: Span | null;
    /** What the level of the clip says about it. */
    wanted: boolean;
    /** "hand": he turned it over, and it is not as the level wants it. */
    by: "level" | "hand";
    /** The hidden word (an accepted proposal of `bleep`) that covers it. Null: heard, or muted in the editor. */
    proposal: string | null;
}

export const wordId = (fromSec: number) => `word-${Math.round(fromSec * 100)}`;
const middleOf = ({ fromSec, toSec }: Span) => (fromSec + toSec) / 2;
const holds = (span: Span, atSec: number) => span.fromSec <= atSec && atSec < span.toSec;

export const isBleep = (item: Pick<Proposal, "effect">) => item.effect === bleep.id;
/** What he changed or put there himself is his, and no level takes it out. */
export const isHis = (item: Proposal) => Boolean(item.byHand || item.changedInEditor || item.apart);

/** The seconds that a hidden word mutes. */
export const mutedBy = ({ ops }: Pick<Proposal, "ops">): Span[] =>
    ops.flatMap((op) => (op.op === "audioMute" ? [{ fromSec: Number(op.from), toSec: Number(op.to) }] : []));

export const hiddenIn = ({ proposals }: Pick<ProposalsFile, "proposals">): Proposal[] =>
    proposals.filter((item) => isBleep(item) && item.state === "accepted");

export const overWord = (hidden: readonly Proposal[], word: Span): Proposal | undefined =>
    hidden.find((item) => mutedBy(item).some((span) => holds(span, middleOf(word))));

/** What he said about a word himself, or undefined. */
export function saidByHand(file: ProposalsFile, word: Span): boolean | undefined {
    const chosen = file.audience?.hand.find((item) => Math.abs(item.atSec - word.fromSec) < SAME_PLACE_SEC);
    // Before 2026-12-28 there was only "drop", and it was about this word when it had a proposal of its own.
    const dropped = file.proposals.some(
        (item) =>
            isBleep(item) &&
            item.state === "dropped" &&
            holds({ fromSec: item.atSec, toSec: item.toSec }, middleOf(word))
    );
    return chosen?.hidden ?? (dropped ? false : undefined);
}

/** Every rude word that plays, every word that a person chose, and every place that is hidden without a word. */
export function rudeWordsOf(
    { file, look, input }: Pick<ClipState, "file" | "look" | "input">,
    level?: Audience
): RudeWord[] {
    const { facts, context } = input;
    const { kept, muted = [] } = context;
    const row = levelNamed(level ?? look.audience);
    const hidden = hiddenIn(file);
    const plays = (word: Span) => kept.some((part) => part.fromSec < word.toSec && part.toSec > word.fromSec);
    const rude: Said[] = rudeCovers(facts, context);
    const isKnown = (word: Span) =>
        rude.some((item) => holds(item.word, middleOf(word)) || holds(word, middleOf(item.word)));
    const chosen = (file.audience?.hand ?? [])
        .map(({ atSec }) => saidAt(facts, atSec + 0.001, context))
        .filter(({ word }) => !isKnown(word));
    const places = hidden.flatMap((item): Said[] => {
        const spans = mutedBy(item);
        // An old sound that lies a little beside a word belongs to it, and it is no place of its own.
        const isOver = [...rude, ...chosen].some(({ word }) =>
            spans.some((span) => span.fromSec < word.toSec && span.toSec > word.fromSec)
        );
        return isOver || spans.length === 0 ? [] : [saidAt(facts, middleOf(spans[0]), context)];
    });
    return [...rude, ...chosen, ...places.filter(({ word }) => !isKnown(word))]
        .filter(({ word }) => plays(word))
        .sort((a, b) => a.word.fromSec - b.word.fromSec)
        .map((said): RudeWord => {
            const { word, text, estimated, censored } = said;
            const own = overWord(hidden, word);
            const cover = own ? mutedBy(own).find((span) => holds(span, middleOf(word))) : undefined;
            const inEditor = muted.find((span) => holds(span, middleOf(word)));
            const wanted =
                said.level !== null && row.hides({ level: said.level, playedSec: playedAt(kept, word.fromSec) });
            const isHidden = own !== undefined || inEditor !== undefined;
            const [shown] = withoutBleeped([{ ...word, text }], context);
            const hand = saidByHand(file, word) ?? ((own && isHis(own)) || inEditor ? true : undefined);
            return {
                ...{ id: wordId(word.fromSec), fromSec: word.fromSec, toSec: word.toSec, text, level: said.level },
                ...{ estimated, censored, hidden: isHidden, cover: cover ?? inEditor ?? null, wanted },
                reads: isHidden ? shown.text : text,
                by: hand !== undefined && hand !== wanted ? "hand" : "level",
                proposal: own?.id ?? null,
            };
        });
}

/** How long the clip has played when this second comes: a cut before it brings it nearer to the start. */
function playedAt(kept: readonly Span[], atSec: number): number {
    return kept.reduce((sum, part) => sum + Math.max(0, Math.min(atSec, part.toSec) - part.fromSec), 0);
}

/** Whether somebody reads or hears words here at all, so that a page can say "no words yet" and not "nothing rude". */
export const hasWordsIn = ({ input }: Pick<ClipState, "input">): boolean =>
    factsOf(input.facts, "word").length > 0 || factsOf(input.facts, "censored").length > 0;
