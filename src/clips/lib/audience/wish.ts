import { planBetween } from "../clip-plan";
import type { ClipState, Plan } from "../clip-state";
import { withFile } from "../clip-state";
import { factsOf } from "../facts";
import type { ParamValues } from "../params";
import { bare } from "../swears";
import type { Audience } from "./levels";
import { planAudience, planGiveBack, planHow, planTurn, type Which } from "./plan";
import { rudeWordsOf } from "./rude-words";
import { setNamed, valuesOfSet } from "./sets";

/** One change of who may watch a clip, in the words of the command line and of an agent. Everything in it is one step. */
export interface AudienceWish {
    level?: Audience;
    /** Words: a second of the clip, an id of the list, or the word itself, which means every place where he says it. */
    hide?: ReadonlyArray<string | number>;
    hear?: ReadonlyArray<string | number>;
    /** Everything that somebody turned over goes back to the level. */
    back?: boolean;
    /** A ready mix or an own one, for `only` these words or for all. */
    mix?: string;
    values?: ParamValues;
    only?: ReadonlyArray<string | number>;
}

export function whichOf(state: ClipState, names: ReadonlyArray<string | number>): Which {
    const listed = rudeWordsOf(state);
    const ids = new Set<string>();
    const at: number[] = [];

    for (const name of names) {
        const second = typeof name === "number" ? name : /^\d+(?:\.\d+)?$/u.test(name) ? Number(name) : null;

        if (second !== null) {
            at.push(second);
            continue;
        }

        const word = bare(String(name));
        const own = listed.filter((item) => item.id === name || (item.kind === "word" && bare(item.text) === word));
        const said = factsOf(state.input.facts, "word").filter(({ text }) => bare(text) === word);
        const plays = said.filter(({ fromSec, toSec }) =>
            state.input.context.kept.some((part) => part.fromSec < toSec && part.toSec > fromSec)
        );

        if (own.length > 0) {
            for (const { id } of own) {
                ids.add(id);
            }
        } else if (plays.length > 0) {
            at.push(...plays.map(({ fromSec, toSec }) => (fromSec + toSec) / 2));
        } else {
            throw new Error(
                `Nobody says “${name}” in this clip. Name a word that is said, a second, or an id of the list`
            );
        }
    }

    return { ids: [...ids], at };
}

/** The change that a wish is. Throws in words for a person when there is nothing in it. */
export function planWish(state: ClipState, wish: AudienceWish): Plan {
    const { level, hide = [], hear = [], back, mix, values, only } = wish;
    const steps: Array<(now: ClipState) => Plan> = [
        ...(level ? [(now: ClipState) => planAudience(now, level)] : []),
        ...(back ? [planGiveBack] : []),
        ...(hide.length > 0 ? [(now: ClipState) => planTurn(now, whichOf(now, hide), true)] : []),
        ...(hear.length > 0 ? [(now: ClipState) => planTurn(now, whichOf(now, hear), false)] : []),
        ...(mix || values
            ? [
                  (now: ClipState) => {
                      const wanted = { ...(mix ? valuesOfSet(setNamed(mix)) : {}), ...values };
                      return planHow(now, only ? whichOf(now, only) : null, wanted, mix && setNamed(mix).title);
                  },
              ]
            : []),
    ];

    if (steps.length === 0) {
        throw new Error("Nothing to change: name a level, words to hide or to hear, or a mix");
    }

    let now = state;
    const says: string[] = [];
    const before: NonNullable<Plan["before"]>[number][] = [];

    for (const step of steps) {
        const plan = step(now);
        says.push(plan.say);
        before.push(...(plan.before ?? []));
        now = withFile(now, plan.file);
    }

    return { ...planBetween(state, now.file, says.join(", ")), ...(before.length > 0 ? { before } : {}) };
}
