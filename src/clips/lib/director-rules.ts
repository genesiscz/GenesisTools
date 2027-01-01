import { timeToUs } from "@genesiscz/utils/recording-editor/plan";
import { fights } from "./claims";
import type { ClipShape } from "./clip-shape";
import { clockAt } from "./clock-text";
import { EFFECTS } from "./effects";
import { type ClipLook, OWNERS_LOOK } from "./look";
import { BUDGET, DRAFT, inMode } from "./modes";
import type { Proposal } from "./proposals";

/**
 * What may stand together in one clip. Each rule takes something away that an effect wanted, so each has its reason
 * beside it. The numbers stand in modes.ts.
 */

const LAYOUTS: ReadonlySet<string> = new Set([
    "face-over-game",
    "head-center",
    "whole-picture",
    "breathing-layout",
    "wide-layout",
    "square-layout",
]);
export const isLayout = (effect: string) => LAYOUTS.has(effect);
const DRAWS: ReadonlySet<string> = new Set(["text", "layerAdd", "zoom"]);

/**
 * The open layouts that have to go into the clip together with these proposals. What stands on the picture was placed
 * for the layout that the list offers: without it a closer picture of his face lies over another cut of the same face.
 */
export function layoutsUnder(list: readonly Proposal[], taken: readonly Proposal[]): Proposal[] {
    const hasLayout = list.some(({ effect, state }) => isLayout(effect) && state === "accepted");
    const needsOne = taken.some(({ effect, ops }) => !isLayout(effect) && ops.some(({ op }) => DRAWS.has(op)));
    return hasLayout || !needsOne
        ? []
        : list.filter(
              ({ id, effect, state, ops }) =>
                  isLayout(effect) && state === "proposed" && ops.length > 0 && !taken.some((item) => item.id === id)
          );
}

const SECONDS: ReadonlySet<string> = new Set(["good-part", "tell-it-short"]);
/** These stand before the rest: where things stand, and which seconds the clip has at all. */
export const goesFirst = (effect: string) => isLayout(effect) || SECONDS.has(effect);

/** What the rules know beside the proposals. */
export interface Hall {
    /** Effects that a person has just asked for with a switch. */
    prefer?: (effect: string) => boolean;
    look: ClipLook;
    shape: ClipShape | null;
}

interface Rule {
    /**
     * Why the proposal has to go, in words for the person, or null. `kept` are the ones that stand already, the more
     * important first.
     */
    why(proposal: Proposal, kept: readonly Proposal[], hall: Hall): string | null;
}

const effectOf = (id: string) => EFFECTS.find((effect) => effect.id === id);
/** A proposal in the words of a person: its title and where it stands. */
export const named = (proposal: Proposal) =>
    `"${effectOf(proposal.effect)?.title ?? proposal.effect}" at ${clockAt(proposal.atSec)}`;

/** An effect that takes the eye. The rules about calm are about these; captions and a counter do not count. */
export const isStrong = ({ size }: Pick<Proposal, "size">) => size !== "small";
/** At the start or at the end by design, so the rules about a calm start and a calm end are not about it. */
const standsAt = (proposal: Proposal, side: "start" | "end") => effectOf(proposal.effect)?.stands === side;
const overlaps = (proposal: Proposal, span: { fromSec: number; toSec: number }, room = 0) =>
    proposal.atSec < span.toSec + room && proposal.toSec > span.fromSec - room;
/** Whether it is about the reaction that the clip is about. A replay comes after it and belongs to it all the same. */
function isOnBest(proposal: Proposal, { shape }: Hall): boolean {
    const at = proposal.momentSec ?? proposal.atSec;
    return Boolean(
        shape?.best &&
            (overlaps(proposal, shape.best, 1) || (at >= shape.best.fromSec - 1 && at <= shape.best.toSec + 1))
    );
}

const notWith = (a: string, b: string) => {
    const effect = effectOf(a);
    return effect?.limits.notWith.includes(b) ?? false;
};

/** The edit cannot hold both: two zooms at one time, two texts on one place. Nobody can want that, so it is always asked. */
const SAME_PLACE: Rule = {
    why(proposal, kept) {
        const other = kept.find((item) => fights(proposal, item));
        return other ? `${named(other)} needs the same place at the same time` : null;
    },
};

/** The seconds at which a replay comes in: what stands there is cut in two by it. */
const breaksOf = ({ ops }: Proposal) =>
    ops.flatMap((op) => (op.op === "speed" && op.replayAt !== undefined ? [timeToUs(op.replayAt) / 1e6] : []));
/** Longer than this something stands for a part of the clip, as the captions do, and a replay between is no harm. */
const SHORT_SEC = 8;
const isBrokenBy = (shown: Proposal, other: Proposal) =>
    shown.toSec - shown.atSec < SHORT_SEC &&
    breaksOf(other).some((atSec) => atSec > shown.atSec + 0.1 && atSec < shown.toSec - 0.1);

/** What a teaser or a replay plays a second time. An effect in it would come twice too. */
const twiceOf = ({ ops }: Proposal) =>
    ops.flatMap((op) =>
        op.op === "speed" && op.replayAt !== undefined
            ? [{ fromSec: timeToUs(op.from) / 1e6, toSec: timeToUs(op.to) / 1e6 }]
            : []
    );
const isTwiceIn = (shown: Proposal, other: Proposal) =>
    shown.toSec - shown.atSec < SHORT_SEC && twiceOf(other).some((part) => overlaps(shown, part, -0.3));

/** The seconds that a proposal takes out of the clip. */
const cutBy = ({ ops }: Proposal) =>
    ops.flatMap((op) => (op.op === "cut" ? [{ fromSec: timeToUs(op.from) / 1e6, toSec: timeToUs(op.to) / 1e6 }] : []));

const RULES: readonly Rule[] = [
    SAME_PLACE,
    {
        why(proposal, kept) {
            const other = kept.find((item) =>
                cutBy(item).some((part) => proposal.atSec >= part.fromSec && proposal.toSec <= part.toSec)
            );
            // A person has to know what is said there, also when it may go.
            const stays = standsAt(proposal, "start") || effectOf(proposal.effect)?.guard;
            return other && !stays ? `${named(other)} takes that part out of the clip` : null;
        },
    },
    {
        why(proposal, kept) {
            const other = kept.find((item) => isTwiceIn(proposal, item));
            return other ? `${named(other)} plays that part twice, and so it would come twice` : null;
        },
    },
    {
        // A text that goes away for a replay and comes back afterwards looks like a mistake.
        why(proposal, kept) {
            const other = kept.find((item) => isBrokenBy(proposal, item) || isBrokenBy(item, proposal));
            return other ? `${named(other)} comes in the middle of it` : null;
        },
    },
    {
        // Two ways to say the same thing.
        why(proposal, kept) {
            const other = kept.find(
                (item) => notWith(proposal.effect, item.effect) || notWith(item.effect, proposal.effect)
            );
            return other ? `${named(other)} does the same job already` : null;
        },
    },
    {
        // A clip has one moment that people tell their friends about. Two of them halve each other.
        why(proposal, kept, { look }) {
            const stars = kept.filter((item) => item.size === "star");
            return proposal.size === "star" && stars.length >= inMode(BUDGET.starsPerClip, look.mode)
                ? `the clip has its big moment already: ${named(stars[0])}`
                : null;
        },
    },
    {
        // After something strong the eye needs time. Side by side, two strong effects are noise.
        why(proposal, kept, { look }) {
            const apart = inMode(BUDGET.strongApartSec, look.mode);
            const other = kept.find((item) => isStrong(item) && Math.abs(item.atSec - proposal.atSec) < apart);
            return isStrong(proposal) && other
                ? `${named(other)} is stronger and stands less than ${apart} s away`
                : null;
        },
    },
    {
        // The laugh about the big moment belongs to the viewer.
        why(proposal, kept) {
            const star = kept.find(
                (item) =>
                    item.size === "star" &&
                    proposal.atSec >= item.toSec &&
                    proposal.atSec < item.toSec + BUDGET.quietAfterStarSec
            );
            return isStrong(proposal) && star ? `after ${named(star)} the clip needs a moment of calm` : null;
        },
    },
    {
        // In the first second nobody knows yet what he sees, and an effect at the very end is cut off by the next clip.
        why(proposal, _kept, { look, shape }) {
            if (!shape || !isStrong(proposal)) {
                return null;
            }

            const start = shape.fromSec + inMode(BUDGET.quietStartSec, look.mode);
            const end = shape.toSec - inMode(BUDGET.quietEndSec, look.mode);

            if (proposal.atSec < start && !standsAt(proposal, "start")) {
                return "the clip has just begun, and nobody knows yet what he sees";
            }

            return proposal.atSec > end && !standsAt(proposal, "end") ? "the clip is over there" : null;
        },
    },
    {
        // The words that lead to the joke are the joke. An effect over them says that something is coming.
        why(proposal, _kept, hall) {
            const setup = hall.shape?.setup;
            const isOver = setup && proposal.atSec >= setup.fromSec - 0.1 && proposal.atSec < setup.toSec - 0.4;
            return isStrong(proposal) && isOver && !isOnBest(proposal, hall) && !standsAt(proposal, "start")
                ? "he says the words there that lead to the best moment, and an effect would give it away"
                : null;
        },
    },
    {
        // The best moment gets the strongest effect. What comes before it has to be weaker, or the clip goes downhill.
        why(proposal, kept, hall) {
            const best = hall.shape?.best;
            const isBefore = best && proposal.toSec <= best.fromSec && !standsAt(proposal, "start");
            const onBest = kept.find((item) => isStrong(item) && isOnBest(item, hall));
            return isBefore && proposal.size === "star" && onBest && onBest.size !== "star"
                ? `it is larger than ${named(onBest)}, and that is the best moment of the clip`
                : null;
        },
    },
    {
        // Few and good. In a short clip even fewer.
        why(proposal, kept, { look, shape }) {
            const strong = kept.filter(isStrong);
            const isShort = shape !== null && shape.toSec - shape.fromSec < BUDGET.shortClipSec;
            const most = Math.max(1, Math.floor(inMode(BUDGET.strongPerClip, look.mode) / (isShort ? 2 : 1)));
            const near = strong.filter((item) => Math.abs(item.atSec - proposal.atSec) < 15);

            if (!isStrong(proposal)) {
                return null;
            }

            return strong.length >= most || near.length >= inMode(BUDGET.strongPer30Sec, look.mode)
                ? `the clip has ${strong.length >= most ? most : near.length} strong effects ${strong.length >= most ? "" : "there "}already`
                : null;
        },
    },
];

/** What a person made his own only gives way to what cannot stand beside it. */
const isOwn = (proposal: Proposal) => Boolean(proposal.tuned ?? proposal.byHand);

export function blockedBy(proposal: Proposal, kept: readonly Proposal[], hall: Hall): string | null {
    const isWanted = isOwn(proposal) || proposal.always || hall.prefer?.(proposal.effect);

    for (const rule of isWanted ? [SAME_PLACE] : RULES) {
        const why = rule.why(proposal, kept, hall);

        if (why) {
            return why;
        }
    }

    return null;
}

/**
 * Accepted ones are in the clip and stay; then what a person made his own; then the best moment, which gets the
 * strongest effect that is sure of itself; then the best score.
 */
function rank(proposal: Proposal, hall: Hall): number {
    const whose = proposal.state === "accepted" ? 1000 : isOwn(proposal) ? 100 : 0;
    const isBig = proposal.size === "star" && proposal.score >= DRAFT.sure.star;
    // What the clip consists of is settled before what stands in it.
    const first = goesFirst(proposal.effect) ? 20 : 0;
    const place = isStrong(proposal) && isOnBest(proposal, hall) ? (isBig ? 2 : 1) : 0;
    const wanted = proposal.always || hall.prefer?.(proposal.effect) ? 10 : 0;
    return whose + first + wanted + place + proposal.score;
}

export interface Judged {
    kept: Proposal[];
    lost: Array<{ proposal: Proposal; why: string }>;
}

/** Which proposals may stand together. */
export function judge(proposals: readonly Proposal[], hall: Hall = { look: OWNERS_LOOK, shape: null }): Judged {
    const kept: Proposal[] = [];
    const lost: Judged["lost"] = [];

    for (const proposal of [...proposals].sort((a, b) => rank(b, hall) - rank(a, hall) || a.atSec - b.atSec)) {
        if (proposal.state === "dropped") {
            continue;
        }

        const why = proposal.state === "accepted" ? null : blockedBy(proposal, kept, hall);

        if (why) {
            lost.push({ proposal, why });
        } else {
            kept.push(proposal);
        }
    }

    return { kept: inOrder(kept), lost };
}

export const withinBudget = (proposals: readonly Proposal[], hall?: Hall): Proposal[] => judge(proposals, hall).kept;

/** What stays for the whole clip comes first, because the rest is placed on it. */
export function inOrder(proposals: readonly Proposal[]): Proposal[] {
    const layout = (proposal: Proposal) => (isLayout(proposal.effect) ? 0 : 1);
    return [...proposals].sort((a, b) => layout(a) - layout(b) || a.atSec - b.atSec);
}
