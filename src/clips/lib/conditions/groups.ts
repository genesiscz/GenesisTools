import { type ByMode, inMode } from "../modes";
import {
    apartSec,
    type Check,
    Condition,
    type ConditionNumber,
    type FoundMoments,
    type Moment,
    no,
    type ReadNumber,
    type Scene,
    wholeClip,
    withNumbers,
    yes,
} from "./types";

/** "a, b and c" */
function listed(parts: readonly string[]): string {
    // A part with a comma of its own would run into the next one.
    const and = parts.some((part) => part.includes(",")) ? ", and " : " and ";
    return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")}${and}${parts.at(-1)}`;
}

/** What was seen or heard, each thing once: two conditions can rest on the same laugh. */
function sayOf(moments: readonly Moment[]): string {
    const single = (moment: Moment): string[] =>
        moment.parts.length > 0 ? moment.parts.flatMap(single) : [moment.say];
    const says = [...new Set(moments.flatMap(single))];
    // A signal that others make up tells of them too.
    return listed(says.filter((say) => !says.some((other) => other !== say && other.includes(say))));
}

/** A moment with what else holds there. The first condition says where it is; each part counts the same. */
function joined(lead: Moment, others: ReadonlyArray<Extract<Check, { ok: true }>>): Moment {
    // Two conditions can rest on the same laugh, and nobody wants to read of it twice.
    const told = others.filter((other) => other.say !== null && !lead.say.includes(other.say));
    const scores = [lead.score, ...told.map((other) => other.score)];
    // What is not told again still holds data that an effect asks for.
    const untold = others.filter((other) => !told.includes(other));
    return {
        ...lead,
        score: scores.reduce((sum, score) => sum + score, 0) / scores.length,
        say: sayOf([lead, ...told.map((other): Moment => ({ ...lead, say: other.say ?? "", parts: other.parts }))]),
        parts: [lead, ...lead.parts, ...[...told, ...untold].flatMap((other) => other.parts)],
    };
}

abstract class GroupCondition extends Condition {
    abstract readonly conditions: readonly Condition[];

    get happens(): boolean {
        return this.conditions.some((part) => part.happens);
    }

    numbers(): ConditionNumber[] {
        return this.conditions.flatMap((part) => part.numbers());
    }
}

/** All of them at the same moment. The first one that happens says where. */
export class AllCondition extends GroupCondition {
    readonly kind = "all";

    constructor(readonly conditions: readonly Condition[]) {
        super();
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        const lead = this.conditions.find((part) => part.happens);
        const first = lead ? lead.find(scene, read) : { moments: [wholeClip(scene, this.say(read))], why: null };
        const others = this.conditions.filter((part) => part !== lead);
        const failed: Array<{ why: string; score: number }> = [];
        const moments = first.moments.flatMap((moment) => {
            const answers = others.map((part) => part.check(moment, scene, read));
            const missing = answers.find((answer) => !answer.ok);

            if (missing && !missing.ok) {
                failed.push({ why: missing.why, score: moment.score });
                return [];
            }

            return [
                joined(
                    moment,
                    answers.filter((answer) => answer.ok)
                ),
            ];
        });
        // The strongest moment is the one that a person asks about.
        const nearest = failed.sort((a, b) => b.score - a.score)[0]?.why ?? null;
        return { moments, why: moments.length > 0 ? null : (first.why ?? nearest) };
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        const answers = this.conditions.map((part) => part.check(moment, scene, read));
        const missing = answers.find((answer) => !answer.ok);

        if (missing) {
            return missing;
        }

        const all = joined(
            moment,
            answers.filter((answer) => answer.ok)
        );
        return yes(all.say, all.score, all.parts);
    }

    /** What happens. That the face is in the picture, or that the clip has not ended, goes without saying. */
    say(read: ReadNumber): string {
        const told = this.conditions.filter((part) => part.happens || part.kind === "not");
        return listed((told.length > 0 ? told : this.conditions).map((part) => part.say(read)));
    }
}

/** Signals of one reaction come within this time: he shouts, and then he laughs about it. */
const ONE_REACTION_SEC = 1.5;

/** What a signal is worth that nothing else confirms. */
const ALONE = 0.8;

/** One of them is enough. Several at the same time make the moment stronger. */
export class AnyCondition extends GroupCondition {
    readonly kind = "any";

    constructor(
        readonly conditions: readonly Condition[],
        private readonly agree: ByMode = 1,
        /** What one of them is worth without the others. */
        private readonly alone = ALONE
    ) {
        super();
    }

    /** So many of them have to hold at the same moment. */
    agreeing(least: ByMode): AnyCondition {
        return new AnyCondition(this.conditions, least, this.alone);
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        const found = this.conditions.map((part) => part.find(scene, read));
        const all = found.flatMap((part) => part.moments).sort((a, b) => a.fromSec - b.fromSec);
        const least = inMode(this.agree, scene.context.look.mode);
        // Three laughs in a row are one witness, and the strongest of them speaks for it.
        // Each moment knows its condition and its place there, so a group looks at nothing but itself.
        const origins = new Map<Moment, Array<{ part: number; at: number }>>();

        for (const [part, { moments }] of found.entries()) {
            for (const [at, moment] of moments.entries()) {
                const own = origins.get(moment);

                if (own) {
                    own.push({ part, at });
                } else {
                    origins.set(moment, [{ part, at }]);
                }
            }
        }

        const witnesses = (group: readonly Moment[]) => {
            const best = new Map<number, { moment: Moment; at: number }>();

            for (const moment of new Set(group)) {
                for (const { part, at } of origins.get(moment) ?? []) {
                    const now = best.get(part);
                    const isBetter =
                        !now || moment.score > now.moment.score || (moment.score === now.moment.score && at < now.at);

                    if (isBetter) {
                        best.set(part, { moment, at });
                    }
                }
            }

            return [...best].sort(([a], [b]) => a - b).map(([, { moment }]) => moment);
        };
        const agree = (group: readonly Moment[]) => witnesses(group).length >= least;
        const groups: Moment[][] = [];

        for (const moment of all) {
            const group = groups.at(-1);

            if (group?.some((other) => apartSec(other, moment) <= ONE_REACTION_SEC)) {
                group.push(moment);
            } else {
                groups.push([moment]);
            }
        }

        const moments = groups.filter(agree).map((group) => {
            const [top, ...rest] = witnesses(group).sort((a, b) => b.score - a.score);
            return {
                ...top,
                fromSec: Math.min(...group.map((moment) => moment.fromSec)),
                toSec: Math.max(...group.map((moment) => moment.toSec)),
                // One signal alone never reaches the top, or every loud second would be the best one of the clip. Each
                // further one takes away a third of the doubt that is left.
                score: rest.reduce(
                    (score, moment) => score + (1 - score) * moment.score * 0.35,
                    top.score * this.alone
                ),
                sure: Math.max(...group.map((moment) => moment.sure)),
                say: sayOf([top, ...rest]),
                parts: [top, ...rest].flatMap((moment) => [moment, ...moment.parts]),
            };
        });
        const alone =
            groups.length > 0
                ? `only one signal shows it, and the ${scene.context.look.mode} mode wants ${least}`
                : null;
        return { moments, why: moments.length > 0 ? null : (alone ?? listed(found.flatMap((part) => part.why ?? []))) };
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        const answers = this.conditions.map((part) => part.check(moment, scene, read));
        const held = answers.filter((answer) => answer.ok).sort((a, b) => b.score - a.score);
        const least = inMode(this.agree, scene.context.look.mode);
        const [best] = held;

        if (best && held.length >= least) {
            return best;
        }

        return no(
            best
                ? `only ${held.length === 1 ? "one signal shows" : `${held.length} signals show`} it, and the ${scene.context.look.mode} mode wants ${least}`
                : listed(answers.flatMap((answer) => (answer.ok ? [] : [answer.why])))
        );
    }

    say(read: ReadNumber): string {
        return this.conditions.map((part) => part.say(read)).join(", or ");
    }
}

export class NotCondition extends Condition {
    readonly kind = "not";
    readonly happens = false;

    constructor(readonly condition: Condition) {
        super();
    }

    /** What is strict for the thing itself lets its absence through. */
    numbers(): ConditionNumber[] {
        const turned = { least: "most", most: "least" } as const;
        return this.condition.numbers().map((number) => ({ ...number, loosest: turned[number.loosest] }));
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        const [found] = this.condition.find(scene, read).moments;
        return found
            ? { moments: [], why: `${found.say}, and then it stays away` }
            : { moments: [wholeClip(scene, this.say(read))], why: null };
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        const answer = this.condition.check(moment, scene, read);
        return answer.ok ? no(`${answer.say ?? this.condition.say(read)}, and then it stays away`) : yes();
    }

    say(read: ReadNumber): string {
        return `not when ${this.condition.say(read)}`;
    }
}

/** A group under one name, so that nobody has to read a list of signals. `{laugh-over}` in the words is that number. */
export class CalledCondition extends Condition {
    readonly kind = "called";

    constructor(
        readonly words: string,
        readonly condition: Condition
    ) {
        super();
    }

    get happens(): boolean {
        return this.condition.happens;
    }

    numbers(): ConditionNumber[] {
        return this.condition.numbers();
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        return this.condition.find(scene, read);
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        return this.condition.check(moment, scene, read);
    }

    say(read: ReadNumber): string {
        return withNumbers(this.words, this.numbers(), read);
    }
}

export type NearOrder = "either" | "after";

/** The first one, with the second one no more than so many seconds away. */
export class NearCondition extends GroupCondition {
    readonly kind = "near";
    readonly conditions: readonly Condition[];

    constructor(
        readonly lead: Condition,
        readonly other: Condition,
        readonly withinSec: number,
        readonly order: NearOrder = "either",
        /** False: the second one is no must, it only makes the moment stronger. */
        readonly must = true
    ) {
        super();
        this.conditions = [lead, other];
    }

    private beside(moment: Moment, others: readonly Moment[]): Moment | undefined {
        return others
            .filter(
                (other) =>
                    apartSec(moment, other) <= this.withinSec &&
                    (this.order === "either" || other.peakSec >= moment.peakSec - 1)
            )
            .sort((a, b) => b.score - a.score)[0];
    }

    private pair(moment: Moment, other: Moment): Moment {
        return {
            ...moment,
            score: this.must
                ? (moment.score + other.score) / 2
                : moment.score + (1 - moment.score) * other.score * 0.35,
            say: sayOf([moment, other]),
            parts: [moment, ...moment.parts, other, ...other.parts],
        };
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        const first = this.lead.find(scene, read);
        const second = this.other.find(scene, read);
        const moments = first.moments.flatMap((moment) => {
            const other = this.beside(moment, second.moments);
            return other ? [this.pair(moment, other)] : this.must ? [] : [moment];
        });
        const apart = `nothing of it is followed within ${this.withinSec} s by what it needs`;
        return { moments, why: moments.length > 0 ? null : (first.why ?? second.why ?? apart) };
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        const lead = this.lead.check(moment, scene, read);

        if (!lead.ok) {
            return lead;
        }

        const second = this.other.find(scene, read);
        const other = this.beside(moment, second.moments);

        if (!other) {
            return this.must ? no(second.why ?? `nothing follows within ${this.withinSec} s`) : lead;
        }

        const both = this.pair({ ...moment, score: lead.score, say: lead.say ?? moment.say }, other);
        // The data of the lead goes last, so that what is told stays as it was.
        return yes(both.say, both.score, [...both.parts, ...lead.parts]);
    }

    say(read: ReadNumber): string {
        const lead = this.lead.say(read);
        const other = this.other.say(read);
        return this.must
            ? `${lead}, and ${this.order === "after" ? "after that" : "close to it"}, within ${this.withinSec} s, ${other}`
            : `${lead}; stronger when ${other}`;
    }
}
