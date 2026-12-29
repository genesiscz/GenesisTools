import { factsOf } from "../facts";
import type { LayoutSpan } from "../layout";
import { AGREE, inMode, QUIET_FACE, STRONG, strong } from "../modes";
import { AllCondition, AnyCondition, CalledCondition, NearCondition, NotCondition } from "./groups";
import {
    FactCondition,
    type FactDefinition,
    InsideCondition,
    LayoutCondition,
    RuleCondition,
    SignalCondition,
    WordCondition,
} from "./leaves";
import { type SignalId, signalSource } from "./signal-adapters";
import type { Condition, Moment, Scene } from "./types";

export { type Happening, itHappened } from "./happening";
export { FactCondition, type FactDefinition } from "./leaves";
export { Condition, type ConditionNumber, type Moment, type ReadNumber, type Scene } from "./types";

/** The words of a condition: `all(signal("laugh").over(0.6).lasting(1.2), layout("stack"))`. */
export const signal = (id: SignalId) => new SignalCondition(id);
export const word = (...words: string[]) => new WordCondition(words);
export const defineFact = <T>(definition: FactDefinition<T>) => new FactCondition(definition);
export const layout = (...kinds: Array<LayoutSpan["kind"]>) => new LayoutCondition(kinds);
export const inside = (sec: number) => new InsideCondition(sec);
export const rule = (words: string, why: (moment: Moment, scene: Scene) => string | null) =>
    new RuleCondition(words, why);
export const all = (...conditions: Condition[]) => new AllCondition(conditions);
export const any = (...conditions: Condition[]) => new AnyCondition(conditions);
/** Two ways to come to the same effect. Each is whole by itself, while `any` counts how many signs agree. */
export const either = (...conditions: Condition[]) => new AnyCondition(conditions, 1, 1);
export const not = (condition: Condition) => new NotCondition(condition);
/** `near(a, b, 2)`: a, with b no more than 2 s away on either side. */
export const near = (lead: Condition, other: Condition, sec: number) => new NearCondition(lead, other, sec);
/** `after(a, b, 3)`: a, and then b within 3 s. */
export const after = (lead: Condition, other: Condition, sec: number) => new NearCondition(lead, other, sec, "after");
/** `helped(a, b, 8)`: a alone is enough, and b within 8 s after it makes it stronger. */
export const helped = (lead: Condition, by: Condition, sec: number) => new NearCondition(lead, by, sec, "after", false);

export const called = (words: string, condition: Condition) => new CalledCondition(words, condition);

/** Chat answers late: a spike belongs to the voice up to this many seconds before it. */
export const CHAT_DELAY_SEC = 8;

const FACE_NEAR_SEC = 2;
/**
 * What his face and his body show, of the signals that were right when a person looked at their strongest moments
 * (2026-12-28, two streamers). They make a moment stronger that something else has found.
 */
const SEEN = ["smile", "hand-face", "arms-up", "shoulder-shake", "fall-back", "meeting"] as const;
export const heShows = (over = 0.4) => any(...SEEN.map((id) => signal(id).over(over).helping()));

/** So many heads have to be measured before a quiet face says anything. */
const HEADS = 20;
const FACE_SHOWS = 0.35;
/** The lips alone say little: speech opens them too. */
const MOUTH_SHOWS = 0.7;
/** A laugh and a scream were his in every moment that was looked at. A shout was not in two of ten. */
const SURELY_HIS = ["laugh", "scream"] as const;

/** His face shows it too, or the sound is so clear that it needs no second sign. */
export const itIsHim = rule("his face shows it too", ({ fromSec, toSec, peakSec }, { facts, context }) => {
    const { mode } = context.look;
    const measured = factsOf(facts, "head").filter((head) => head.mouthOpen !== null).length;

    if (mode === "wild" || measured < HEADS) {
        return null;
    }

    const until = Math.min(toSec, peakSec + FACE_NEAR_SEC) + 0.5;
    const isThere = (ids: readonly SignalId[], least: number) =>
        ids
            .flatMap((id) => signalSource(id).spans(facts))
            .some(
                (span) => span.score >= least && span.toSec >= Math.min(fromSec, peakSec) - 1 && span.fromSec <= until
            );
    const isClear = isThere(SURELY_HIS, inMode(STRONG, mode)) || isThere(["shout"], inMode(QUIET_FACE, mode));
    return isClear || isThere(SEEN, FACE_SHOWS) || isThere(["mouth"], MOUTH_SHOWS)
        ? null
        : "his face stays as it is, so the sound can come from the game";
});

/** A moment that the chat answers, or that shows in his face, is a stronger one. */
export const withWitnesses = (lead: Condition) =>
    new NearCondition(
        helped(lead, signal("chat").over(0.2).helping(), CHAT_DELAY_SEC),
        heShows(),
        FACE_NEAR_SEC,
        "either",
        false
    );

/**
 * Somebody can laugh without a sound: with a hand on the face, while the chat writes that it is funny. That is enough for
 * something soft on the face. A replay or a stopped picture needs a reaction that is heard.
 */
export const seenAndWritten = () =>
    near(
        any(...SEEN.filter((id) => id !== "meeting").map((id) => signal(id).over(0.6).helping())),
        signal("chat").over(0.3).helping(),
        CHAT_DELAY_SEC
    );

/**
 * The reaction that most effects wait for: a laugh, a shout, a scream or a voice that jumps, and stronger when the chat
 * answers or his face shows it. `more` is what an effect asks beyond the usual.
 */
export const reaction = (more = 0) =>
    called(
        "somebody laughs, shouts or gets much louder than usual ({laugh-over} or stronger)",
        withWitnesses(
            any(
                signal("laugh").over(strong(more)),
                signal("shout").over(strong(more)),
                signal("scream").over(strong(more)).helping(),
                signal("loud").over(strong(more))
            ).agreeing(AGREE)
        )
    );
