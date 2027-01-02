import type { EditOp } from "@genesiscz/utils/recording-editor/project";
import { cleanOps } from "./audience/clean-texts";
import type { Condition, Moment, ReadNumber, Scene } from "./conditions";
import type { EffectGroup } from "./effect-groups";
import { proposalOf } from "./effects/make";
import type { FactsFile } from "./facts";
import { CAPTION_EFFECTS, limitsOf } from "./look";
import { BUDGET, type ByMode, inMode } from "./modes";
import { NEEDS, type Need } from "./needs";
import type { EffectParam, ParamOption, ParamValues, ValuesOf } from "./params";
import type { ClipContext, Proposal, Variant } from "./proposals";

export interface EffectLimits {
    /** How many of it a clip carries. */
    perClip: ByMode;
    /** The least time between two of it. */
    apartSec: ByMode;
    /** Effects that say the same thing in another way: a clip has one of them. */
    notWith: readonly string[];
    /** Two of it may stand at one time, because each has its own thing to be about. */
    overlap?: boolean;
}

/** What an effect makes of a moment. */
export interface Built {
    ops: EditOp[];
    /** What it does, for the reason: "Zoom on the face at 12.3 s". The moment gives the "because". */
    does: string;
    /** One more sentence that the person has to know. */
    note?: string;
    /** It never comes by itself; a person can still take it. */
    held?: Proposal["held"];
    /** Set when the reason is no "because". */
    reason?: string;
    /** When it shows. Absent: the time of the moment. */
    fromSec?: number;
    toSec?: number;
    /** What the effect decided for the controls that nobody set. */
    values?: ParamValues;
    options?: Record<string, readonly ParamOption[]>;
    variants?: Variant[];
    variant?: string;
    /** 0..1: how well it came out here, such as a text that found room only when it was small. */
    quality?: number;
}

/** Why an effect cannot stand at a moment, in words that go after "no zoom at 12.3 s: ". */
export interface Refused {
    refused: string;
}

export const refuse = (why: string): Refused => ({ refused: why });

export interface ConsideredMoment {
    moment: Moment;
    state: "came" | "refused" | "weaker";
    /** For one that did not come. */
    why: string | null;
    proposal: Proposal | null;
}

export interface Considered {
    moments: ConsideredMoment[];
    /** Why nothing came, or null. */
    why: string | null;
}

/** Why an effect stands where a person put it. Its condition may say nothing about that place. */
export const BY_HAND = "you put it there";
const IN_EVERY_CLIP = "you want it in every clip";
/** A moment that a person chose is this close to what the condition finds when it is the same one. */
export const SAME_SEC = 0.75;
/** A thing that a person wants somewhere else comes from the nearest place where it was found. */
const BORROW_SEC = 1e9;

/**
 * An effect: what it does (`build`), when it comes by itself (`when`), how often (`limits`), and what a person can
 * change (`params`). The base class does the rest: it finds the moments, scores and limits them, writes the reason,
 * keeps the identity of a proposal and says why an effect did not come.
 */
export abstract class ClipEffect<P extends readonly EffectParam[] = readonly EffectParam[]> {
    abstract readonly id: string;
    /** The name a person reads. */
    abstract readonly title: string;
    /** One line: what it does to the clip. */
    abstract readonly about: string;
    abstract readonly group: EffectGroup;
    abstract readonly params: P;
    abstract readonly when: Condition;
    readonly limits: EffectLimits = { perClip: 1, apartSec: 0, notWith: [] };
    readonly size: Proposal["size"] = "small";
    /** It opens or closes the clip by design, so the rules about a calm start and a calm end are not about it. */
    readonly stands?: "start" | "end";
    /** 0..1: what it adds to a clip when its condition holds fully. */
    readonly worth: number = 0.7;
    /** What a clip must have at all. */
    readonly needs: readonly Need[] = [];
    /** The frame formats that it can stand in. A layout is made for some; everything else finds its place in each. */
    readonly formats: "all" | readonly string[] = "all";
    /** A warning that protects the clip: drops do not silence it. */
    readonly guard?: true;
    /** Its operations go into the edit when proposals are made, once; `undo` takes them back. */
    readonly acceptsItself?: true;
    /** Off until a person switches it on: for an effect whose mistakes can harm somebody. */
    readonly offAtFirst?: true;
    /** Only a suggestion in the list: no draft and no style takes it, unless a person wants it in every clip. */
    readonly onlyOffered?: true;
    /** It is about one certain thing (a swear word, a number that changes), so nobody can have it in every clip. */
    readonly needsItsMoment?: true;
    /** Its moments have a list of their own (the rude words of a clip), so the director never offers one as an idea. */
    readonly hasOwnList?: true;
    /** Two moments of it that are closer than this are one: scans of the same thing differ by a frame or two. */
    readonly sameSec: number = SAME_SEC;
    /** One sentence for the settings: why it is off at first. Absent: nobody has checked it on real clips yet. */
    readonly whyOff?: string;
    /**
     * Controls that a person sets on one clip and never for all of them or for a streamer, because they take a part of
     * the video away.
     */
    readonly onlyHere?: readonly string[];
    /** Why there is nothing to change, for the rare effect without a control. */
    readonly nothingToChange?: string;

    /** The operations for one moment, with these values. */
    abstract build(moment: Moment, values: ValuesOf<P>, scene: Scene): Built | Refused;

    /** The numbers of the condition as controls, so that a person can move when it comes. */
    get numbers(): EffectParam[] {
        return this.when.numbers().map(({ param }) => param);
    }

    /** What the numbers of the condition are in this clip: a person's choice, else what the mode makes of them. */
    reader({ context }: Scene): ReadNumber {
        const chosen: ParamValues = context.values(this.id, this.numbers);
        const own = new Map(
            this.when.numbers().map((number) => {
                const value = chosen[number.param.id];
                return [number.param.id, typeof value === "number" ? value : inMode(number.value, context.look.mode)];
            })
        );
        return (id) => {
            const value = own.get(id);

            if (value === undefined) {
                throw new Error(`The condition of ${this.id} reads ${id}, which is none of its numbers`);
            }

            return value;
        };
    }

    /** Why the clip cannot have it at all, or null. */
    lacks(scene: Scene): string | null {
        return this.needs.map((need) => NEEDS[need](scene)).find((why) => why !== null) ?? null;
    }

    /** Every moment of its condition, and what became of each. */
    consider(scene: Scene): Considered {
        const lacks = this.lacks(scene);

        if (lacks) {
            return { moments: [], why: lacks };
        }

        const found = this.when.find(scene, this.reader(scene));
        const { kept: parts, look } = scene.context;
        const seconds = parts.reduce((sum, part) => sum + part.toSec - part.fromSec, 0);
        const isShort = seconds < BUDGET.shortClipSec && !this.guard && !this.limits.overlap;
        const { most, apart } = limitsOf(look, this.id, this.limits, { isShort });
        const kept: Proposal[] = [];
        const tried = [...found.moments]
            .sort((a, b) => b.score - a.score || a.peakSec - b.peakSec)
            .map((moment): ConsideredMoment => {
                const proposal = this.at(moment, scene);

                if ("refused" in proposal) {
                    return { moment, state: "refused", why: proposal.refused, proposal: null };
                }

                const near = kept.some(
                    (other) =>
                        Math.abs(proposal.atSec - other.atSec) < apart ||
                        (!this.limits.overlap && proposal.atSec < other.toSec && other.atSec < proposal.toSec)
                );

                if (kept.length >= most || near) {
                    const why = near
                        ? `a stronger one stands ${apart > 0 ? `less than ${apart} s away` : "there"}`
                        : most > 0
                          ? `the clip has ${most} stronger already`
                          : `it does not come by itself in the ${scene.context.look.mode} mode`;
                    return { moment, state: "weaker", why, proposal };
                }

                kept.push(proposal);
                return { moment, state: "came", why: null, proposal };
            });
        const why = found.why ?? tried.find((item) => item.why !== null)?.why ?? null;
        return {
            moments: tried.sort((a, b) => a.moment.peakSec - b.moment.peakSec),
            why: kept.length > 0 ? null : why,
        };
    }

    propose(facts: FactsFile, context: ClipContext): Proposal[] {
        return this.consider({ facts, context }).moments.flatMap((item) =>
            item.state === "came" && item.proposal ? [item.proposal] : []
        );
    }

    /** The moments with every number of the condition as loose as it goes. */
    private anyMoments(scene: Scene): Moment[] {
        const loosest = new Map(
            this.when
                .numbers()
                .map(({ param, loosest }) => [param.id, loosest === "most" ? param.max : param.min] as const)
        );
        return this.when.find(scene, (id) => loosest.get(id) ?? 0).moments;
    }

    /**
     * Every place that a clip which has to have the effect can give it, the best first: the moments that its condition
     * finds at all, the strongest first, else `places`.
     */
    placesIn(scene: Scene, places: readonly number[]): Proposal[] {
        if (this.lacks(scene)) {
            return [];
        }

        const found = this.anyMoments(scene).sort((a, b) => b.score - a.score || a.peakSec - b.peakSec);
        const tried = [
            ...found.map((moment) => this.at(moment, scene)),
            ...places.map((atSec) => this.byHand(atSec, scene, IN_EVERY_CLIP)),
        ];
        return tried.flatMap((proposal) => ("refused" in proposal ? [] : [proposal]));
    }

    /**
     * The effect at a second that a person named, whatever its numbers say: the moment that the condition finds there,
     * else a place of his own.
     */
    byHand(atSec: number, scene: Scene, say = BY_HAND): Proposal | Refused {
        const lacks = this.lacks(scene);

        if (lacks) {
            return refuse(lacks);
        }

        const all = this.anyMoments(scene).sort((a, b) => Math.abs(a.peakSec - atSec) - Math.abs(b.peakSec - atSec));
        const [nearest] = all;
        const away = nearest ? Math.abs(nearest.peakSec - atSec) : BORROW_SEC;

        if (nearest && away < this.sameSec) {
            return this.at(nearest, scene);
        }

        const fromSec = Math.min(Math.max(0, atSec), scene.facts.durationSec);
        return this.at(
            {
                fromSec,
                toSec: fromSec,
                peakSec: fromSec,
                score: 1,
                sure: 1,
                say,
                parts: nearest ? [nearest, ...nearest.parts] : [],
            },
            scene
        );
    }

    /** No text of an effect shows a word that is hidden. The captions write word by word and do it themselves. */
    private clean(ops: EditOp[], context: ClipContext): EditOp[] {
        return CAPTION_EFFECTS.has(this.id) && this.id !== "speech-bubble" ? ops : cleanOps(ops, context);
    }

    private at(moment: Moment, scene: Scene): Proposal | Refused {
        const { facts, context } = scene;
        const built = this.build(moment, context.values(this.id, this.params), scene);

        if ("refused" in built) {
            return built;
        }

        const atSec = Math.max(0, built.fromSec ?? moment.fromSec);
        const toSec = Math.max(built.toSec ?? moment.toSec, atSec + 0.05);
        // Some of its own seconds have to play: a part that is kept later does not show what stands in a cut. A guard may
        // have cut these seconds itself, and it has to stay in the list so that a person can take that back.
        const until = this.guard ? facts.durationSec : Math.min(toSec, facts.durationSec);
        const plays = context.kept.some((part) => part.fromSec < until && part.toSec > atSec);

        if (!plays) {
            return refuse("that part is cut away");
        }

        return proposalOf({
            effect: this.id,
            momentSec: moment.peakSec,
            atSec,
            toSec,
            size: this.size,
            score: this.worth * (0.4 + 0.6 * moment.score) * (0.6 + 0.4 * moment.sure) * (built.quality ?? 1),
            reason: `${built.reason ?? `${built.does}, because ${moment.say}.`}${built.note ? ` ${built.note}` : ""}`,
            ops: this.clean(built.ops, context),
            ...(built.held ? { held: built.held } : {}),
            ...(built.values ? { values: built.values } : {}),
            ...(built.options
                ? { options: Object.fromEntries(Object.entries(built.options).map(([id, list]) => [id, [...list]])) }
                : {}),
            ...(built.variants
                ? {
                      variants: built.variants.map((item) => ({ ...item, ops: this.clean(item.ops, context) })),
                      variant: built.variant ?? built.variants[0]?.id,
                  }
                : {}),
        });
    }
}
