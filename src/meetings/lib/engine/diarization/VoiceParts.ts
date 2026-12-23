import { dotOf, unitOf } from "../identity/GroupNaming";
import { lineVoiceLimits } from "../identity/LineVoice";
import type { TurnVoice } from "./Diarizer";
import type { AnonymousTurn } from "./turns";

/** A turn of the grouping with the voice of its own sound, when it is long enough to have one. */
export interface HeardVoiceTurn extends AnonymousTurn {
    readonly vector?: readonly number[];
}

export interface VoicePartsRule {
    /** From this many seconds on a turn says whose voice it is, and the model hears the first `hearSec` of it. */
    readonly turnSec: number;
    readonly hearSec: number;
    /** A voice with fewer such turns stays as it is. */
    readonly turns: number;
    /**
     * The two halves of one person's voice are nearer to each other than this. Of 155 long voices of the owner's
     * meetings 22 were under it; ear-named lines judged ten of them, and eight held two people (ADR 0130).
     */
    readonly apart: number;
    /** The smaller half: at least this part of the voice's turns, and this many. */
    readonly share: number;
    readonly least: number;
    /** A half this near to another voice of the recording, and nearer than to its own other half by `lead`, is that voice. */
    readonly joins: number;
    readonly lead: number;
    /** The halves may be this near when the smaller one is another voice of the recording. */
    readonly apartFromKnown: number;
    /** The turns of one person are this near to their mean. Less is noise, or several people at once. */
    readonly holds: number;
    /** A turn too short for the model follows the nearest turn of its voice within this time. */
    readonly followSec: number;
}

export const voicePartsRule: VoicePartsRule = Object.freeze({
    turnSec: 2.5,
    hearSec: 6,
    turns: 24,
    apart: 0.65,
    share: 0.1,
    least: 5,
    joins: 0.6,
    lead: 0.05,
    apartFromKnown: 0.7,
    holds: 0.65,
    followSec: 10,
});

type Vector = readonly number[];

function meanOf(vectors: readonly Vector[]): number[] | undefined {
    const [first] = vectors;
    if (!first) {
        return undefined;
    }

    const sum = new Array<number>(first.length).fill(0);
    for (const vector of vectors) {
        for (let i = 0; i < sum.length; i++) {
            sum[i]! += vector[i]!;
        }
    }

    return unitOf(sum);
}

interface Halves {
    /** Whether each vector is in the smaller half. */
    readonly inSmaller: readonly boolean[];
    readonly smaller: number[];
    readonly larger: number[];
    /** The cosine between the two halves. */
    readonly apart: number;
    /** How near the vectors of the smaller half are to their mean. */
    readonly holds: number;
}

const ROUNDS = 25;
/** The vectors farthest from the mean that a split starts from, beside the first and the last one. */
const STARTS = 6;

/** The best split of the vectors into two groups. It always finds one: whether it means anything is `apart`. */
function halvesOf(vectors: readonly Vector[], rule: VoicePartsRule): Halves | undefined {
    const whole = meanOf(vectors);
    if (!whole) {
        return undefined;
    }

    const farthestFrom = (from: Vector) =>
        vectors.reduce((far, vector, i) => (dotOf(vector, from) < dotOf(vectors[far]!, from) ? i : far), 0);
    const outer = vectors
        .map((vector, index) => ({ index, near: dotOf(vector, whole) }))
        .sort((a, b) => a.near - b.near || a.index - b.index)
        .slice(0, STARTS)
        .map(({ index }) => [index, farthestFrom(vectors[index]!)] as const);
    let best: { fit: number; halves: Halves } | undefined;
    for (const [first, second] of [[0, vectors.length - 1] as const, ...outer]) {
        let means = [vectors[first]!, vectors[second]!] as [Vector, Vector];
        let sides: boolean[] = [];
        for (let round = 0; round < ROUNDS; round++) {
            const next = vectors.map((vector) => dotOf(vector, means[1]) > dotOf(vector, means[0]));
            if (next.every((side, i) => side === sides[i])) {
                break;
            }

            sides = next;
            const left = meanOf(vectors.filter((_, i) => !sides[i]));
            const right = meanOf(vectors.filter((_, i) => sides[i]));
            if (!left || !right) {
                break;
            }

            means = [left, right];
        }

        const count = sides.filter(Boolean).length;
        const small = Math.min(count, vectors.length - count);
        if (small < Math.max(rule.least, rule.share * vectors.length)) {
            continue;
        }

        const fit = vectors.reduce(
            (sum, vector) => sum + Math.max(dotOf(vector, means[0]), dotOf(vector, means[1])),
            0
        );
        if (best && fit <= best.fit) {
            continue;
        }

        const flip = count > vectors.length - count;
        const inSmaller = sides.map((side) => side !== flip);
        const [smaller, larger] = (flip ? means : [means[1], means[0]]).map((mean) => [...mean]) as [
            number[],
            number[],
        ];
        const own = vectors.filter((_, i) => inSmaller[i]);
        best = {
            fit,
            halves: {
                inSmaller,
                smaller,
                larger,
                apart: dotOf(smaller, larger),
                holds: own.reduce((sum, vector) => sum + dotOf(vector, smaller), 0) / own.length,
            },
        };
    }

    return best?.halves;
}

/**
 * The voices of a recording after a look at the sound of every turn. The grouping joins windows of ten seconds, so a
 * person who says a few sentences can end up inside the voice of somebody else, and the whole of it then has one name.
 * A turn that is clearly nearer to another voice goes to that voice. A voice whose turns fall into two halves that sound
 * like two people becomes two: the smaller half joins the voice of the recording that it is, or becomes one of its own.
 *
 * Undefined when nothing changes. Nobody is named here.
 */
export function sortVoices(input: {
    turns: readonly HeardVoiceTurn[];
    voices: readonly TurnVoice[];
    sampleRate: number;
    /** The most voices that the seats allow. No new voice goes past it. */
    maxVoices?: number;
    rule?: VoicePartsRule;
}): { turns: AnonymousTurn[]; voices: TurnVoice[] } | undefined {
    const { rule = voicePartsRule, sampleRate } = input;
    const { other } = lineVoiceLimits;
    const turns = input.turns.map((turn) => ({ ...turn, vector: turn.vector && unitOf(turn.vector) }));
    const voices = new Map(
        input.voices.flatMap((voice) => {
            const vector = unitOf(voice.vector);
            return vector ? [[voice.group, { ...voice, vector }] as const] : [];
        })
    );
    const secondsOf = (rows: readonly AnonymousTurn[]) =>
        rows.reduce((sum, row) => sum + row.toSample - row.fromSample, 0) / sampleRate;
    const nearest = (vector: Vector, except: string) =>
        [...voices.values()]
            .filter((voice) => voice.group !== except && voice.seconds >= other.minSec)
            .map((voice) => ({ group: voice.group, cosine: dotOf(vector, voice.vector) }))
            .sort((a, b) => b.cosine - a.cosine)[0];
    let changed = false;
    const move = (turn: (typeof turns)[number], group: string) => {
        turn.group = group;
        changed = true;
    };

    for (const turn of turns) {
        const own = voices.get(turn.group);
        const near = turn.vector && own && nearest(turn.vector, turn.group);
        if (near && near.cosine >= other.cosine && near.cosine - dotOf(turn.vector!, own.vector) >= other.gap) {
            move(turn, near.group);
        }
    }

    for (const { group, seconds } of [...voices.values()]) {
        const own = turns.filter((turn) => turn.group === group);
        const heard = own.filter((turn) => turn.vector);
        const halves =
            heard.length >= rule.turns
                ? halvesOf(
                      heard.map((turn) => turn.vector!),
                      rule
                  )
                : undefined;
        if (!halves) {
            continue;
        }

        const known = nearest(halves.smaller, group);
        const joins =
            known && known.cosine >= rule.joins && known.cosine - halves.apart >= rule.lead ? known.group : "";
        const isNew =
            halves.apart <= rule.apart &&
            halves.holds >= rule.holds &&
            (input.maxVoices === undefined || voices.size < input.maxVoices);
        if (joins ? halves.apart > rule.apartFromKnown : !isNew) {
            continue;
        }

        const target = joins || String(Math.max(...[...voices.keys()].map(Number)) + 1);
        const leaving = new Set(heard.filter((_, i) => halves.inSmaller[i]));
        const middle = (turn: AnonymousTurn) => (turn.fromSample + turn.toSample) / 2;
        for (const turn of own) {
            const guide = turn.vector
                ? turn
                : heard.reduce((a, b) =>
                      Math.abs(middle(b) - middle(turn)) < Math.abs(middle(a) - middle(turn)) ? b : a
                  );
            if (leaving.has(guide) && Math.abs(middle(guide) - middle(turn)) <= rule.followSec * sampleRate) {
                move(turn, target);
            }
        }

        const part = secondsOf(own.filter((turn) => turn.group === target)) / Math.max(1e-9, secondsOf(own));
        voices.set(group, { group, vector: halves.larger, seconds: seconds * (1 - part) });
        if (!joins) {
            voices.set(target, { group: target, vector: halves.smaller, seconds: seconds * part });
        }
    }

    return changed
        ? {
              turns: turns.map(({ fromSample, toSample, group }) => ({ fromSample, toSample, group })),
              voices: [...voices.values()],
          }
        : undefined;
}
