import { withoutBleeped } from "../caption-text";
import type { ClipState } from "../clip-state";
import { bleep, rudeCovers } from "../effects/bleep";
import { softerScream } from "../effects/softer-scream";
import { factsOf } from "../facts";
import type { Proposal, ProposalsFile } from "../proposals";
import type { SwearLevel } from "../swears";
import type { Said, Span } from "./cover";
import { type Audience, levelNamed } from "./levels";
import { saidFinder } from "./said-rudely";
import { screamsIn } from "./screams";

/**
 * The rude words and the screams of a clip as a person sees them: each by itself, whether it is hidden now, and who said so.
 * What is hidden is read from what the clip really mutes, so the list never says something that nobody hears.
 */

/** A word and a choice about it are the same place when they are this close: scans of one word differ by a frame. */
export const SAME_PLACE_SEC = 0.06;

/** "scream": it is not hidden and only made softer. */
export type RudeKind = "word" | "scream";

export interface RudeWord {
    /** From the hundredth of a second at which it is said. */
    id: string;
    kind: RudeKind;
    fromSec: number;
    toSec: number;
    /** Empty: YouTube left it out, nobody speaks there, or it is a scream. */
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
    /** The accepted proposal that hides it. Null: heard, or muted in the editor. */
    proposal: string | null;
}

const idOf = (kind: RudeKind, fromSec: number) => `${kind}-${Math.round(fromSec * 100)}`;
export const middleOf = ({ fromSec, toSec }: Span) => (fromSec + toSec) / 2;
const holds = (span: Span, atSec: number) => span.fromSec <= atSec && atSec < span.toSec;
const meet = (a: Span, b: Span) => a.fromSec < b.toSec && a.toSec > b.fromSec;

export const isBleep = (item: Pick<Proposal, "effect">) => item.effect === bleep.id;
export const isSofter = (item: Pick<Proposal, "effect">) => item.effect === softerScream.id;
/** The effects that take something from the voice for the sake of who listens. */
export const isHiding = (item: Pick<Proposal, "effect">) => isBleep(item) || isSofter(item);
/** What he changed or put there himself is his, and no level takes it out. */
export const isHis = (item: Proposal) => Boolean(item.byHand || item.changedInEditor || item.apart);

/** The seconds that an effect mutes. */
export const mutedBy = ({ ops }: Pick<Proposal, "ops">): Span[] =>
    ops.flatMap((op) => (op.op === "audioMute" ? [{ fromSec: Number(op.from), toSec: Number(op.to) }] : []));

/** It covers the middle of the word, so nobody understands it. */
export const covers = (item: Pick<Proposal, "ops">, word: Span) =>
    mutedBy(item).some((span) => holds(span, middleOf(word)));
/** It is about this word, also when it covers only a piece of it: an old sound can lie a little beside its word. */
export const touches = (item: Pick<Proposal, "ops">, word: Span) => mutedBy(item).some((span) => meet(span, word));

type List = Pick<ProposalsFile, "proposals">;
const acceptedOf = ({ proposals }: List, isOf: (item: Proposal) => boolean) =>
    proposals.filter((item) => isOf(item) && item.state === "accepted");
/** The hidden words of a list. */
export const hiddenIn = (list: List): Proposal[] => acceptedOf(list, isBleep);
export const softerIn = (list: List): Proposal[] => acceptedOf(list, isSofter);

type Hand = NonNullable<ProposalsFile["audience"]>["hand"];
export const handOf = (hand: Hand, kind: RudeKind, word: Pick<Span, "fromSec">) =>
    hand.find((item) => (item.kind ?? "word") === kind && Math.abs(item.atSec - word.fromSec) < SAME_PLACE_SEC);

/** What he said about a word himself, or undefined. */
function saidByHand(file: ProposalsFile, word: Span): boolean | undefined {
    const chosen = handOf(file.audience?.hand ?? [], "word", word);
    // Before 2026-12-28 there was only "drop", and it was about this word when it had a proposal of its own.
    const dropped = file.proposals.some(
        (item) =>
            isBleep(item) &&
            item.state === "dropped" &&
            holds({ fromSec: item.atSec, toSec: item.toSec }, middleOf(word))
    );
    return chosen?.hidden ?? (dropped ? false : undefined);
}

type Reads = Pick<ClipState, "file" | "look" | "input">;

/**
 * Every rude word that plays, every word that a person chose, every place that is hidden without a word, and the screams.
 * `level`: as if the clip stood on this one.
 */
export function rudeWordsOf(state: Reads, level?: Audience): RudeWord[] {
    return [...wordsIn(state, level), ...screamWords(state, level)].sort((a, b) => a.fromSec - b.fromSec);
}

function wordsIn({ file, look, input }: Reads, level?: Audience): RudeWord[] {
    const { facts, context } = input;
    const { kept, muted = [] } = context;
    const row = levelNamed(level ?? look.audience);
    const hidden = hiddenIn(file);
    const rude: Said[] = rudeCovers(facts, context);
    const isKnown = (word: Span) =>
        rude.some((item) => holds(item.word, middleOf(word)) || holds(word, middleOf(item.word)));
    const saidAt = saidFinder(facts, context);
    const chosen = (file.audience?.hand ?? [])
        .filter(({ kind }) => kind !== "scream")
        .map(({ atSec }) => saidAt(atSec + 0.001))
        .filter(({ word }) => !isKnown(word));
    const places = hidden.flatMap((item): Said[] => {
        const [span] = mutedBy(item);
        // An old sound that lies a little beside a word belongs to it, and it is no place of its own.
        const isOver = [...rude, ...chosen].some(({ word }) => touches(item, word));
        return isOver || !span ? [] : [saidAt(middleOf(span))];
    });
    return [...rude, ...chosen, ...places.filter(({ word }) => !isKnown(word))]
        .filter(({ word }) => kept.some((part) => meet(part, word)))
        .map((said): RudeWord => {
            const { word, text, estimated, censored } = said;
            const own = hidden.find((item) => covers(item, word));
            const cover = own && mutedBy(own).find((span) => holds(span, middleOf(word)));
            const inEditor = muted.find((span) => holds(span, middleOf(word)));
            const wanted =
                said.level !== null && row.hides({ level: said.level, playedSec: playedAt(kept, word.fromSec) });
            const isHidden = own !== undefined || inEditor !== undefined;
            const [shown] = withoutBleeped([{ ...word, text }], context);
            const hand = saidByHand(file, word) ?? ((own && isHis(own)) || inEditor ? true : undefined);
            return {
                ...{ id: idOf("word", word.fromSec), kind: "word", fromSec: word.fromSec, toSec: word.toSec, text },
                ...{ level: said.level, estimated, censored, hidden: isHidden, wanted },
                cover: cover ?? inEditor ?? null,
                reads: isHidden ? shown.text : text,
                by: hand !== undefined && hand !== wanted ? "hand" : "level",
                proposal: own?.id ?? null,
            };
        });
}

function screamWords({ file, look, input }: Reads, level?: Audience): RudeWord[] {
    const { facts, context } = input;
    const { softens } = levelNamed(level ?? look.audience);
    const softer = softerIn(file);
    return screamsIn(facts)
        .filter((span) => context.kept.some((part) => meet(part, span)))
        .map((span): RudeWord => {
            const own = softer.find((item) => touches(item, span));
            const hand = handOf(file.audience?.hand ?? [], "scream", span)?.hidden;
            const said = hand ?? (own && isHis(own) ? true : undefined);
            return {
                ...{ id: idOf("scream", span.fromSec), kind: "scream", ...span, text: "", reads: "", level: null },
                ...{ estimated: false, censored: false, hidden: own !== undefined, wanted: softens },
                cover: own ? span : null,
                by: said !== undefined && said !== softens ? "hand" : "level",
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
