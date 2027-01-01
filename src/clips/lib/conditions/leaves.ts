import { factsOf } from "../facts";
import { type LayoutSpan, layoutAt } from "../layout";
import { type ByMode, inMode, STRONG, SURE } from "../modes";
import { saidTogether } from "../phrases";
import { foldChat } from "../words";
import { type SignalId, type SignalSource, type SignalSpan, signalSource } from "./signal-adapters";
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

const percent = (value: number) => `${Math.round(value * 100)}%`;
const seconds = (value: number) => `${Number(value.toFixed(1))} s`;
/** Two things that are this close happen at once: a laugh starts a little after the word that caused it. */
const AT_ONCE_SEC = 0.75;

/** A condition that happens holds at a moment when one of its own moments is there. */
function holdsAt(found: FoundMoments, moment: Moment, withinSec = AT_ONCE_SEC): Check {
    const near = found.moments
        .filter((item) => apartSec(item, moment) <= withinSec)
        .sort((a, b) => b.score - a.score)[0];
    return near ? yes(near.say, near.score, near.parts) : no(found.why ?? "it does not happen at that moment");
}

interface Wanted {
    over: ByMode;
    lasting: ByMode | null;
}

/** `signal("laugh").over(0.6).lasting(1.2)` */
export class SignalCondition extends Condition {
    readonly kind = "signal";
    readonly happens = true;

    constructor(
        readonly signal: SignalId,
        private readonly wanted: Wanted = { over: STRONG, lasting: null },
        /** Another name for its numbers, when a condition asks for the same signal twice. */
        private readonly name: string = signal,
        /** It only helps another signal, so its numbers are no control: nobody wants ten of them for one zoom. */
        private readonly isHelper: boolean = false
    ) {
        super();
    }

    /** How strong it has to be, 0..1. Without it: what the mode asks of every signal. */
    over(share: ByMode): SignalCondition {
        return new SignalCondition(this.signal, { ...this.wanted, over: share }, this.name, this.isHelper);
    }

    lasting(sec: ByMode): SignalCondition {
        return new SignalCondition(this.signal, { ...this.wanted, lasting: sec }, this.name, this.isHelper);
    }

    as(name: string): SignalCondition {
        return new SignalCondition(this.signal, this.wanted, `${this.signal}-${name}`, this.isHelper);
    }

    /** The same as a helper of another signal, without numbers for a person. */
    helping(): SignalCondition {
        return new SignalCondition(this.signal, this.wanted, this.name, true);
    }

    private get source(): SignalSource {
        return signalSource(this.signal);
    }

    numbers(): ConditionNumber[] {
        if (this.isHelper) {
            return [];
        }

        const { noun } = this.source;
        return [
            {
                param: {
                    id: `${this.name}-over`,
                    label: `How strong the ${noun} must be`,
                    kind: "number",
                    min: 0.05,
                    max: 1,
                    step: 0.05,
                    unit: "percent",
                    default: null,
                },
                value: this.wanted.over,
                loosest: "least",
            },
            ...(this.wanted.lasting !== null
                ? [
                      {
                          param: {
                              id: `${this.name}-lasting`,
                              label: `How long the ${noun} must last`,
                              kind: "number" as const,
                              min: 0.2,
                              max: 8,
                              step: 0.1,
                              unit: "seconds" as const,
                              default: null,
                          },
                          value: this.wanted.lasting,
                          loosest: "least" as const,
                      },
                  ]
                : []),
        ];
    }

    private needs(read: ReadNumber): { over: number; lasting: number } {
        const { over, lasting } = this.wanted;

        if (this.isHelper) {
            return { over: inMode(over, "normal"), lasting: inMode(lasting ?? 0, "normal") };
        }

        return { over: read(`${this.name}-over`), lasting: lasting !== null ? read(`${this.name}-lasting`) : 0 };
    }

    find({ facts, context }: Scene, read: ReadNumber): FoundMoments {
        const { over, lasting } = this.needs(read);
        const { noun, none } = this.source;
        const { mode } = context.look;
        const measured: SignalSpan[] = this.source.spans(facts);
        const all = measured.filter((span) => span.sure >= SURE[mode]);
        const strong = all.filter((span) => span.score >= over);
        const found = strong.filter((span) => span.toSec - span.fromSec >= lasting);

        if (found.length > 0) {
            return { moments: found.map((span) => ({ ...span, parts: [] })), why: null };
        }

        if (all.length === 0) {
            const why = measured.length > 0 ? `the ${noun} is not certain enough for the ${mode} mode` : none;
            return { moments: [], why };
        }

        if (strong.length === 0) {
            const best = Math.max(...all.map((span) => span.score));
            return { moments: [], why: `the strongest ${noun} has ${percent(best)} and it needs ${percent(over)}` };
        }

        const longest = Math.max(...strong.map((span) => span.toSec - span.fromSec));
        return {
            moments: [],
            why: `the longest ${noun} lasts ${seconds(longest)} and it needs ${seconds(lasting)}`,
        };
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        return holdsAt(this.find(scene, read), moment);
    }

    say(read: ReadNumber): string {
        const { over, lasting } = this.needs(read);
        const long = lasting > 0 ? ` for at least ${seconds(lasting)}` : "";
        return this.isHelper
            ? `${this.source.phrase}${long}`
            : `${this.source.phrase}${long} (${percent(over)} or stronger)`;
    }
}

/** `word("wasted", "game over")`: somebody says one of them. */
export class WordCondition extends Condition {
    readonly kind = "word";
    readonly happens = true;

    constructor(readonly words: readonly string[]) {
        super();
    }

    numbers(): ConditionNumber[] {
        return [];
    }

    find({ facts }: Scene): FoundMoments {
        // Both sides lose their punctuation: "can't" is heard as "cant".
        const bareOf = (text: string) => foldChat(text).replace(/[^\p{L}\p{N}]/gu, "");
        const wanted = this.words
            .map((text) => text.split(/\s+/).map(bareOf).filter(Boolean))
            .filter((parts) => parts.length > 0);
        const heard = factsOf(facts, "word").sort((a, b) => a.fromSec - b.fromSec);
        const plain = heard.map((word) => bareOf(word.text));
        const moments = heard.flatMap((word, index): Moment[] => {
            const found = wanted.find(
                (text) =>
                    text.every((part, step) => plain[index + step] === part) && saidTogether(heard, index, text.length)
            );
            const last = found && heard[index + found.length - 1];
            return last
                ? [
                      {
                          fromSec: word.fromSec,
                          toSec: last.toSec,
                          peakSec: word.fromSec,
                          score: 1,
                          sure: word.estimated ? 0.5 : 0.9,
                          say: `somebody says "${heard
                              .slice(index, index + found.length)
                              .map((item) => item.text)
                              .join(" ")}"`,
                          parts: [],
                      },
                  ]
                : [];
        });
        const why = heard.length === 0 ? "this clip has no words" : `nobody says ${this.listed()}`;
        return { moments, why: moments.length > 0 ? null : why };
    }

    check(moment: Moment, scene: Scene): Check {
        return holdsAt(this.find(scene), moment);
    }

    say(): string {
        return `somebody says ${this.listed()}`;
    }

    private listed(): string {
        return this.words.map((text) => `"${text}"`).join(" or ");
    }
}

/** Something that one effect looks for, with data of its own: a repeated word, a line that is read aloud. */
export interface FactDefinition<T> {
    id: string;
    /** When it holds: "a word is said {least} times". A name in braces is one of its numbers. */
    phrase: string;
    /** Why it does not come: "no word is said often enough". */
    none: string | ((scene: Scene, read: ReadNumber) => string);
    numbers?: readonly ConditionNumber[];
    find(scene: Scene, read: ReadNumber): Array<Omit<Moment, "parts"> & { data: T }>;
}

/** `const excuses = defineFact({…})`: `excuses` is the condition, and `excuses.of(moment)` the data that it found. */
export class FactCondition<T> extends Condition {
    readonly kind = "fact";
    readonly happens = true;
    private readonly data = new WeakMap<Moment, { value: T }>();

    constructor(private readonly definition: FactDefinition<T>) {
        super();
    }

    get id(): string {
        return this.definition.id;
    }

    numbers(): ConditionNumber[] {
        return [...(this.definition.numbers ?? [])];
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        const moments = this.definition.find(scene, read).map(({ data, ...found }): Moment => {
            const own: Moment = { ...found, parts: [] };
            this.data.set(own, { value: data });
            return { ...found, parts: [own] };
        });

        if (moments.length > 0) {
            return { moments, why: null };
        }

        const { none } = this.definition;
        return { moments, why: typeof none === "string" ? none : none(scene, read) };
    }

    /** What it found for this moment; undefined for a moment that a person put there by hand. */
    of(moment: Moment): T | undefined {
        for (const part of [moment, ...moment.parts]) {
            const known = this.data.get(part);

            if (known) {
                return known.value;
            }
        }

        return undefined;
    }

    check(moment: Moment, scene: Scene, read: ReadNumber): Check {
        return holdsAt(this.find(scene, read), moment);
    }

    say(read: ReadNumber): string {
        return withNumbers(this.definition.phrase, this.numbers(), read);
    }
}

/** A condition that only says yes or no to a moment. Alone it holds for the whole clip. */
abstract class StateCondition extends Condition {
    readonly happens = false;

    numbers(): ConditionNumber[] {
        return [];
    }

    find(scene: Scene, read: ReadNumber): FoundMoments {
        const whole = wholeClip(scene, this.say(read));
        const answer = this.check(whole, scene, read);
        return answer.ok
            ? { moments: [{ ...whole, say: answer.say ?? whole.say }], why: null }
            : { moments: [], why: answer.why };
    }
}

const LAYOUT_WORDS: Record<LayoutSpan["kind"], string> = {
    stack: "the face stands apart from the game",
    head: "the camera follows the head",
    parts: "the layout has its own places",
    source: "the picture is shown whole",
};

/** `layout("stack")`: how the picture is laid out at that moment. */
export class LayoutCondition extends StateCondition {
    readonly kind = "layout";

    constructor(readonly layouts: ReadonlyArray<LayoutSpan["kind"]>) {
        super();
    }

    check(moment: Moment, { context }: Scene): Check {
        const now = layoutAt(context.layout, moment.peakSec)?.kind ?? "source";
        return this.layouts.includes(now) ? yes() : no(`${LAYOUT_WORDS[now]} there`);
    }

    say(): string {
        return this.layouts.map((kind) => LAYOUT_WORDS[kind]).join(" or ");
    }
}

/** `inside(0.5)`: not at the very start or the very end of what plays. */
export class InsideCondition extends StateCondition {
    readonly kind = "inside";

    constructor(readonly sec: number) {
        super();
    }

    check({ peakSec }: Moment, { facts }: Scene): Check {
        return peakSec >= this.sec && peakSec <= facts.durationSec - this.sec
            ? yes()
            : no(`it is less than ${seconds(this.sec)} from an end of the clip`);
    }

    say(): string {
        return `at least ${seconds(this.sec)} from both ends of the clip`;
    }
}

/** `holds("…", (moment, scene) => null | "why not")`: a rule that no signal covers. */
export class RuleCondition extends StateCondition {
    readonly kind = "rule";

    constructor(
        readonly words: string,
        private readonly why: (moment: Moment, scene: Scene) => string | null
    ) {
        super();
    }

    check(moment: Moment, scene: Scene): Check {
        const why = this.why(moment, scene);
        return why === null ? yes() : no(why);
    }

    say(): string {
        return this.words;
    }
}
