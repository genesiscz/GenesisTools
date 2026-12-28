import { mergeById, planBetween } from "../clip-plan";
import type { ClipState, Plan } from "../clip-state";
import { withFile } from "../clip-state";
import { decidedNow } from "../director";
import { bleep } from "../effects/bleep";
import { sec } from "../effects/make";
import { MOVIE_SOUND } from "../effects/music-out";
import { CAPTION_EFFECTS, type ClipLook } from "../look";
import { spanSchema } from "../params";
import type { Proposal, ProposalsFile } from "../proposals";
import { momentOfEntry, sameMoment, setStage } from "../stage";
import type { Span } from "./cover";
import { type Audience, levelNamed } from "./levels";
import { hiddenIn, isBleep, isHis, mutedBy, type RudeWord, rudeWordsOf, SAME_PLACE_SEC } from "./rude-words";
import { saidAt } from "./said-rudely";

/** What a level, a click on one word or a new way to hide it changes about a clip. Each is one step of the undo. */

type Hand = NonNullable<ProposalsFile["audience"]>["hand"];

const middleOf = ({ fromSec, toSec }: Span) => (fromSec + toSec) / 2;
const covers = (item: Proposal, word: Span) =>
    mutedBy(item).some((span) => span.fromSec <= middleOf(word) && middleOf(word) < span.toSec);
/** It is about this word, also when it covers only a piece of it: an old sound can lie a little beside its word. */
const meets = (item: Proposal, word: Span) =>
    mutedBy(item).some((span) => span.fromSec < word.toSec && span.toSec > word.fromSec);
const isAt = (atSec: number, word: Span) => Math.abs(atSec - word.fromSec) < SAME_PLACE_SEC;

/** Whether the word has to be hidden: what he said about it, else what the level says. */
function isDue(word: RudeWord, hand: Hand): boolean {
    return hand.find((item) => isAt(item.atSec, word))?.hidden ?? (word.by === "hand" ? word.hidden : word.wanted);
}

/**
 * The list in which exactly the words are hidden that have to be. `only`: the others stay as they are now, also when the
 * level says something else about them, because a click on one word is about this word.
 */
function hideDue(state: ClipState, only?: (word: RudeWord) => boolean): ProposalsFile {
    const { file } = state;
    const words = rudeWordsOf(state);
    const hand = file.audience?.hand ?? [];
    const due = (word: RudeWord) => (only && !only(word) ? word.hidden : isDue(word, hand));
    const known = hiddenIn(file);
    const out = new Set(
        known
            .filter((item) => {
                const inside = words.filter((word) => covers(item, word));
                const beside = words.filter((word) => !inside.includes(word) && meets(item, word));
                const isTouched = !only || [...inside, ...beside].some(only);
                const isWrong = inside.some((word) => !due(word)) || (inside.length === 0 && beside.length > 0);
                return isTouched && isWrong && (only !== undefined || !isHis(item));
            })
            .map((item) => item.id)
    );
    const stays = known.filter((item) => !out.has(item.id));
    const stage = setStage(state.input);
    /** A time that he drew, or that an old list had, can hold a word that is heard now: then it was about more than one. */
    const holdsHeard = (span: Span) =>
        words.some((word) => !due(word) && span.fromSec <= middleOf(word) && middleOf(word) < span.toSec);
    const tuned = (file.tuned ?? []).map((entry) => {
        const { span, ...values } = entry.values;
        const drawn = isBleep(entry) && spanSchema.safeParse(span);
        return drawn && drawn.success && holdsHeard(drawn.data) ? { ...entry, values } : entry;
    });
    const fresh = words
        .filter((word) => due(word) && !stays.some((item) => covers(item, word)) && !(word.hidden && !word.proposal))
        .flatMap((word): Proposal[] => {
            const own = tuned.find((entry) => entry.effect === bleep.id && isAt(entry.momentSec, word));
            const made = stage.one(bleep, { effect: bleep.id, momentSec: word.fromSec, values: own?.values ?? {} });
            return "refused" in made ? [] : [{ ...made, byHand: undefined, state: "accepted" }];
        });
    const isGone = (item: Proposal) =>
        isBleep(item) && (out.has(item.id) || fresh.some((other) => sameMoment(other, item)));
    return {
        ...file,
        // One that he added by hand is gone when he takes it out; the way in which he hid it is kept for the next time.
        ...(file.tuned
            ? {
                  tuned: tuned.map((entry) =>
                      isBleep(entry) && known.some((item) => out.has(item.id) && sameMoment(momentOfEntry(entry), item))
                          ? { ...entry, added: undefined }
                          : entry
                  ),
              }
            : {}),
        proposals: [...file.proposals.filter((item) => !isGone(item)), ...fresh],
    };
}

/** The captions write what is heard, so they are written again. Lines that he changed by hand stay as he left them. */
export function withCaptions(state: ClipState): ProposalsFile {
    const refresh = new Set(
        state.file.proposals
            .filter(
                (item) =>
                    item.state === "accepted" &&
                    CAPTION_EFFECTS.has(item.effect) &&
                    !item.changedInEditor &&
                    !item.apart
            )
            .map((item) => item.id)
    );

    if (refresh.size === 0) {
        return state.file;
    }

    const input = { ...state.input, refresh };
    return { ...state.file, proposals: mergeById(state.file.proposals, decidedNow(setStage(input), input)) };
}

/** `wish`: what is chosen now, written into the list before the words are hidden. */
function planWith(
    state: ClipState,
    wish: Partial<ProposalsFile>,
    say: string,
    only?: (word: RudeWord) => boolean
): Plan {
    const wished = withFile(state, wish);
    const hidden = withFile(wished, hideDue(wished, only));
    return planBetween(state, withCaptions(hidden), say);
}

/** Every word as the level of the clip wants it, which nobody chose for this clip: a new clip, or one that was corrected. */
export const planDue = (state: ClipState): Plan => planWith(state, {}, levelNamed(state.look.audience).title);

/** The clip on another level. What he turned over himself stays. */
export function planAudience(state: ClipState, audience: Audience): Plan {
    const look: Partial<ClipLook> = { ...state.file.look, audience };
    return planWith(state, { look }, levelNamed(audience).title);
}

const nameOf = ({ text }: Pick<RudeWord, "text">) => (text ? `“${text}”` : "a word");

/**
 * Turns single words over: `hidden` null gives them back to the level. A second where nobody says something rude is
 * the word that is said there, because any word can be hidden.
 */
export function planTurn(state: ClipState, at: readonly number[], hidden: boolean | null): Plan {
    const { facts, context } = state.input;
    const words = rudeWordsOf(state);
    const chosen = at.map((atSec) => {
        const known =
            words.find((word) => word.fromSec <= atSec + 0.001 && atSec < word.toSec) ??
            words.find((word) => word.cover && word.cover.fromSec <= atSec && atSec < word.cover.toSec);

        if (known) {
            return known;
        }

        const { word, text } = saidAt(facts, atSec, context);

        if (!context.kept.some((part) => part.fromSec < word.toSec && part.toSec > word.fromSec)) {
            throw new Error(`${text ? `"${text}"` : "This second"} is cut out of the clip, so nobody hears it`);
        }

        return { ...word, text, wanted: false, level: null, hidden: false, cover: null, proposal: null };
    });
    const isChosen = (word: Span) => chosen.some((item) => isAt(item.fromSec, word));
    const before = state.file.audience?.hand ?? [];
    const others = before.filter((item) => !isChosen({ fromSec: item.atSec, toSec: item.atSec }));
    // A rude word that is as the level wants it follows the level again. A harmless one keeps its place in the lane.
    const own = chosen.flatMap((word) =>
        hidden === null || (word.level !== null && word.wanted === hidden) ? [] : [{ atSec: word.fromSec, hidden }]
    );
    const hand = [...others, ...own].sort((a, b) => a.atSec - b.atSec);
    // A drop of before 2026-12-28 said "heard" about a word; from now on the list of his choices says it.
    const proposals = state.file.proposals
        .filter(
            (item) =>
                !(
                    isBleep(item) &&
                    item.state === "dropped" &&
                    chosen.some((word) => item.atSec <= middleOf(word) && middleOf(word) < item.toSec)
                )
        )
        .map((item) =>
            isBleep(item) && item.state === "accepted" && hidden === null && chosen.some((word) => covers(item, word))
                ? { ...item, byHand: undefined }
                : item
        );
    const say =
        hidden === null
            ? "Back to the level"
            : `${hidden ? "Hide" : "Hear"} ${chosen.length === 1 ? nameOf(chosen[0]) : `${chosen.length} words`}`;
    const plan = planWith(state, { proposals, audience: { ...state.file.audience, hand } }, say, isChosen);
    // A part that he muted in the editor belongs to no effect, so it is given its sound back there.
    const inEditor = hidden === false ? chosen.filter((word) => word.hidden && !word.proposal) : [];
    return inEditor.length === 0
        ? plan
        : {
              ...plan,
              before: inEditor.map((word) => ({
                  ...{ op: "audioUnmute", id: MOVIE_SOUND },
                  ...{ from: sec(word.cover?.fromSec ?? word.fromSec), to: sec(word.cover?.toSec ?? word.toSec) },
              })),
          };
}

/** Everything that he turned over goes back to the level. */
export function planGiveBack(state: ClipState): Plan {
    const words = rudeWordsOf(state).filter((word) => word.by === "hand");
    const plan = planTurn(
        state,
        words.map((word) => word.fromSec),
        null
    );
    return { ...plan, file: { ...plan.file, audience: { ...plan.file.audience, hand: [] } } };
}
