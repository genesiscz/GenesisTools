import { mergeById, planBetween } from "../clip-plan";
import type { ClipState, Plan } from "../clip-state";
import { withFile } from "../clip-state";
import { decidedNow } from "../director";
import { bleep } from "../effects/bleep";
import { sec } from "../effects/make";
import { MOVIE_SOUND } from "../effects/music-out";
import { softerScream } from "../effects/softer-scream";
import type { ClipLook } from "../look";
import { checkValues, mergeValues, type ParamValues, spanSchema } from "../params";
import type { Proposal, ProposalsFile } from "../proposals";
import { momentOfEntry, sameMoment, setStage } from "../stage";
import type { Span } from "./cover";
import { withFollowers } from "./follow";
import { type Audience, levelNamed } from "./levels";
import {
    covers,
    handOf,
    hiddenIn,
    isBleep,
    isHis,
    middleOf,
    type RudeKind,
    type RudeWord,
    rudeWordsOf,
    SAME_PLACE_SEC,
    softerIn,
    touches,
} from "./rude-words";
import { saidFinder } from "./said-rudely";

/** What a level, a click on one word or a new way to hide it changes about a clip. Each is one step of the undo. */

type Hand = NonNullable<ProposalsFile["audience"]>["hand"];
type Only = (word: RudeWord) => boolean;

const EFFECT_OF = { word: bleep, scream: softerScream } as const;
const isAt = (atSec: number, word: Pick<Span, "fromSec">) => Math.abs(atSec - word.fromSec) < SAME_PLACE_SEC;

/** Whether the word has to be hidden: what he said about it, else what the level says. */
function isDue(word: RudeWord, hand: Hand): boolean {
    return handOf(hand, word.kind, word)?.hidden ?? (word.by === "hand" ? word.hidden : word.wanted);
}

/**
 * The list in which exactly the words of a kind are hidden that have to be. `only`: the others stay as they are now, also
 * when the level says something else about them, because a click on one word is about this word.
 */
function hideDue(state: ClipState, kind: RudeKind, only?: Only): ProposalsFile {
    const { file } = state;
    const effect = EFFECT_OF[kind];
    const words = rudeWordsOf(state).filter((word) => word.kind === kind);
    const hand = file.audience?.hand ?? [];
    const due = (word: RudeWord) => (only && !only(word) ? word.hidden : isDue(word, hand));
    const isOver = kind === "word" ? covers : touches;
    const known = kind === "word" ? hiddenIn(file) : softerIn(file);
    const out = new Set(
        known
            .filter((item) => {
                const inside = words.filter((word) => isOver(item, word));
                const beside = words.filter((word) => !inside.includes(word) && touches(item, word));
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
        const drawn = isBleep(entry) ? spanSchema.safeParse(span) : null;
        return drawn?.success && holdsHeard(drawn.data) ? { ...entry, values } : entry;
    });
    const fresh = words
        .filter((word) => due(word) && !stays.some((item) => isOver(item, word)) && !(word.hidden && !word.proposal))
        .flatMap((word): Proposal[] => {
            const own = tuned.find((entry) => entry.effect === effect.id && isAt(entry.momentSec, word));
            const made = stage.one(effect, { effect: effect.id, momentSec: word.fromSec, values: own?.values ?? {} });
            return "refused" in made ? [] : [{ ...made, byHand: undefined, state: "accepted" }];
        });
    const isGone = (item: Proposal) =>
        item.effect === effect.id && (out.has(item.id) || fresh.some((other) => sameMoment(other, item)));
    return {
        ...file,
        // One that he added by hand is gone when he takes it out; the way in which he hid it is kept for the next time.
        ...(file.tuned
            ? {
                  tuned: tuned.map((entry) =>
                      known.some((item) => out.has(item.id) && sameMoment(momentOfEntry(entry), item))
                          ? { ...entry, added: undefined }
                          : entry
                  ),
              }
            : {}),
        proposals: [...file.proposals.filter((item) => !isGone(item)), ...fresh],
    };
}

/** `wish`: what is chosen now, written into the list before the words are hidden. */
function planWith(state: ClipState, wish: Partial<ProposalsFile>, say: string, only?: Only): Plan {
    const wished = withFile(state, wish);
    const words = withFile(wished, hideDue(wished, "word", only));
    const both = withFile(words, hideDue(words, "scream", only));
    return planBetween(state, withFollowers(state, both), say);
}

/** Every word as the level of the clip wants it, which nobody chose for this clip: a new clip, or one that was corrected. */
export const planDue = (state: ClipState): Plan => planWith(state, {}, levelNamed(state.look.audience).title);

/** The words that begin at these seconds as the level wants them, after somebody corrected what is said there. */
export const planDueAt = (state: ClipState, at: readonly number[], say: string): Plan =>
    planWith(state, {}, say, (word) => at.some((atSec) => isAt(atSec, word)));

/** The clip on another level. What he turned over himself stays. */
export function planAudience(state: ClipState, audience: Audience): Plan {
    const look: Partial<ClipLook> = { ...state.file.look, audience };
    return planWith(state, { look }, levelNamed(audience).title);
}

type Chosen = Pick<
    RudeWord,
    "kind" | "fromSec" | "toSec" | "text" | "level" | "hidden" | "cover" | "proposal" | "wanted"
>;

const nameOf = ({ kind, text }: Chosen) => (kind === "scream" ? "a scream" : text ? `“${text}”` : "a word");

/** Which words are meant: the ones of the list by their ids, and any other word by a second inside it. */
export interface Which {
    ids?: readonly string[];
    at?: readonly number[];
}

function chosenOf(state: ClipState, { ids = [], at = [] }: Which): Chosen[] {
    const { facts, context } = state.input;
    const words = rudeWordsOf(state);
    const named = ids.map((id) => {
        const word = words.find((item) => item.id === id);

        if (!word) {
            throw new Error("This word is not in the clip any more. Look at the list again.");
        }

        return word;
    });
    const saidThere = saidFinder(facts, context);
    const said = at.map((atSec): Chosen => {
        const spoken = words.filter(({ kind }) => kind === "word");
        const known =
            spoken.find((word) => word.fromSec <= atSec + 0.001 && atSec < word.toSec) ??
            spoken.find((word) => word.cover && word.cover.fromSec <= atSec && atSec < word.cover.toSec);

        if (known) {
            return known;
        }

        const { word, text } = saidThere(atSec);

        if (!context.kept.some((part) => part.fromSec < word.toSec && part.toSec > word.fromSec)) {
            throw new Error(`${text ? `"${text}"` : "This second"} is cut out of the clip, so nobody hears it`);
        }

        return { ...word, kind: "word", text, wanted: false, level: null, hidden: false, cover: null, proposal: null };
    });
    return [...named, ...said];
}

/**
 * Turns single words over: `hidden` null gives them back to the level. A second where nobody says something rude is
 * the word that is said there, because any word can be hidden.
 */
export function planTurn(state: ClipState, which: Which, hidden: boolean | null): Plan & { words: Chosen[] } {
    const chosen = chosenOf(state, which);
    const isChosen = (word: { kind?: RudeKind; fromSec: number }) =>
        chosen.some((item) => item.kind === (word.kind ?? "word") && isAt(item.fromSec, word));
    const before = state.file.audience?.hand ?? [];
    const others = before.filter(({ kind, atSec }) => !isChosen({ kind, fromSec: atSec }));
    // What is as the level wants it follows the level again. A harmless word keeps its place in the lane.
    const own = chosen.flatMap((word) => {
        const isUsual = (word.kind === "scream" || word.level !== null) && word.wanted === hidden;
        const kind = word.kind === "scream" ? { kind: word.kind } : {};
        return hidden === null || isUsual ? [] : [{ atSec: word.fromSec, hidden, ...kind }];
    });
    const hand = [...others, ...own].sort((a, b) => a.atSec - b.atSec);
    const inside = (item: Proposal) =>
        chosen.some((word) => item.atSec <= middleOf(word) && middleOf(word) < item.toSec);
    const proposals = state.file.proposals
        // A drop of before 2026-12-28 said "heard" about a word; from now on the list of his choices says it.
        .filter((item) => !(isBleep(item) && item.state === "dropped" && inside(item)))
        .map((item) =>
            isBleep(item) && item.state === "accepted" && hidden === null && chosen.some((word) => covers(item, word))
                ? { ...item, byHand: undefined }
                : item
        );
    const what = chosen.length === 1 ? nameOf(chosen[0]) : `${chosen.length} words`;
    const say = hidden === null ? "Back to the level" : `${hidden ? "Hide" : "Hear"} ${what}`;
    const audience = { ...state.file.audience, hand };
    const plan = { ...planWith(state, { proposals, audience }, say, isChosen), words: chosen };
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
    const ids = rudeWordsOf(state).flatMap((word) => (word.by === "hand" ? [word.id] : []));
    const plan = planTurn(state, { ids }, null);
    return { ...plan, file: { ...plan.file, audience: { ...plan.file.audience, hand: [] } } };
}

/** What a mix is made of. The time of a word is about one word and never about all of them. */
export const mixOf = ({ span: _span, wider: _wider, ...values }: ParamValues): ParamValues => values;

/**
 * How words are hidden: the sound, the letters, the picture. For the named words, or for every word of the clip, also the ones
 * that are hidden later. Null takes one value back. A named word that is heard is hidden with it, because a person who
 * chooses a duck wants to hear it.
 */
export function planHow(
    state: ClipState,
    which: Which | null,
    values: ParamValues,
    say = "How words are hidden"
): Plan {
    const checked = checkValues(bleep.params, values);
    const hiddenNow = which ? withFile(state, planTurn(state, which, true).file) : state;
    const chosen = which ? chosenOf(state, which) : null;
    const { file } = hiddenNow;
    const isMeant = (item: Pick<Proposal, "momentSec" | "atSec">) =>
        !chosen || chosen.some((word) => isAt(item.momentSec ?? item.atSec, word));
    const meant = hiddenIn(file).filter((item) => isMeant(item) && !item.apart);
    const entries = file.tuned ?? [];
    const others = entries.filter((entry) => !meant.some((item) => sameMoment(momentOfEntry(entry), item)));
    const tuned = meant.flatMap((item) => {
        const known = entries.find((entry) => sameMoment(momentOfEntry(entry), item));
        // One mix for all words: what single words had of it goes.
        const kept = chosen ? known?.values : withoutKeys(known?.values ?? {}, Object.keys(checked));
        const own = mergeValues(kept, chosen ? checked : {});
        const momentSec = known?.momentSec ?? item.momentSec ?? item.atSec;
        return Object.keys(own).length > 0 ? [{ effect: bleep.id, momentSec, values: own }] : [];
    });
    const how = chosen ? file.audience?.how : mergeValues(file.audience?.how, checked);
    const audience = {
        hand: [],
        ...file.audience,
        ...(how && Object.keys(how).length > 0 ? { how } : { how: undefined }),
    };
    const wished = withFile(hiddenNow, { tuned: [...others, ...tuned], audience });
    const input = { ...wished.input, refresh: new Set(meant.map(({ id }) => id)) };
    const fresh = decidedNow(setStage(input), input).filter(({ id }) => input.refresh.has(id));
    const after = withFile(wished, { proposals: mergeById(file.proposals, fresh) });
    return planBetween(state, withFollowers(state, after), say);
}

const withoutKeys = (values: ParamValues, keys: readonly string[]): ParamValues =>
    Object.fromEntries(Object.entries(values).filter(([key]) => !keys.includes(key)));
