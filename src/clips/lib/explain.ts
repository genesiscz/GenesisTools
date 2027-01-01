import type { ClipEffect, ConsideredMoment } from "./clip-effect";
import { CLIP_FORMAT, worksIn } from "./clip-format";
import { candidates, decidedNow, EFFECTS } from "./director";
import { judge } from "./director-rules";
import type { EffectParam, ParamValues } from "./params";
import { type ProposeInput, type Stage, sameMoment, setStage } from "./stage";

/** One effect in one clip: what it waits for, where that happens, and why it came or not. */
export interface EffectReport {
    effect: string;
    title: string;
    came: boolean;
    /** One sentence. */
    why: string;
    when: { say: string; params: EffectParam[]; values: ParamValues };
    moments: Array<{
        fromSec: number;
        toSec: number;
        peakSec: number;
        score: number;
        say: string;
        came: boolean;
        /** Why it did not come at this one. */
        why: string | null;
    }>;
    /** Null: a person can put it into the clip by hand. Else why not. */
    notByHand: string | null;
}

const capital = (text: string) => text.charAt(0).toLocaleUpperCase("en") + text.slice(1);

/** The condition of an effect in words, and the numbers in it as this clip has them. */
export function whenOf(effect: ClipEffect, stage: Stage, values?: ParamValues): EffectReport["when"] {
    const read = effect.reader(stage.scene(effect.id, values));
    return {
        say: effect.when.say(read),
        params: effect.numbers,
        values: Object.fromEntries(effect.numbers.map(({ id }) => [id, read(id)])),
    };
}

/** Where the condition of an effect holds, with other numbers when they are given. No edit and no picture. */
export function whereItComes(effect: ClipEffect, stage: Stage, values?: ParamValues): ConsideredMoment[] {
    return effect.consider(stage.scene(effect.id, values)).moments;
}

export function explain(input: ProposeInput, only?: string): EffectReport[] {
    const stage = setStage(input);
    const decided = decidedNow(stage, input);
    const { kept, lost } = judge([...decided, ...candidates(stage, input)], stage);
    // Nobody waits for an effect that is made for another shape of the picture. Asked for by name, it says why.
    const { format = CLIP_FORMAT } = input.context;
    return EFFECTS.filter((effect) => (only ? effect.id === only : worksIn(effect, format))).map((effect) => {
        const mine = kept.filter((proposal) => proposal.effect === effect.id);
        const beaten = lost.filter(({ proposal }) => proposal.effect === effect.id);
        const silent = stage.silent(effect);
        const own = effect.consider(stage.scene(effect.id));
        const reason = silent ?? own.why ?? beaten[0]?.why ?? "nothing in this clip fits it";
        return {
            effect: effect.id,
            title: effect.title,
            came: mine.length > 0,
            why: mine.length > 0 ? mine[0].reason : `${capital(reason)}.`,
            when: whenOf(effect, stage),
            moments: own.moments.map(({ moment, why, proposal }) => {
                const beatenBy = proposal && beaten.find((item) => sameMoment(item.proposal, proposal));
                const came = Boolean(proposal && mine.some((item) => sameMoment(item, proposal)));
                const { fromSec, toSec, peakSec, score, say } = moment;
                return {
                    fromSec,
                    toSec,
                    peakSec,
                    score,
                    say,
                    came,
                    why: came ? null : (why ?? beatenBy?.why ?? silent),
                };
            }),
            notByHand: effect.lacks(stage.scene(effect.id)),
        };
    });
}
