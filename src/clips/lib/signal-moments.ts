import type { Moment } from "./find-score";
import { gameEventUse, gamePacks } from "./games";
import { isFailureSay } from "./highlights";
import { readSignals, reasonOfSignal, type SignalsFile } from "./measure/results";
import type { Reason, Why } from "./reasons";
import { clamp } from "./signals/series";
import type { SignalSpan } from "./signals/types";
import { joinMoments } from "./viewer-moments";

/** Signals this close to the strongest one belong to the same moment. */
const TOGETHER_SEC = 8;
/** Each further signal of a moment counts a fifth less than the one before. */
const FADES = 0.8;
const LEAD_SEC = 18;
const TAIL_SEC = 14;
/** Below this a moment is not worth the look of a person. */
const LEAST_SCORE = 2.5;
const MOST_REASONS = 3;
/** A smile, a chin in the hand or a raised hand say something beside a voice and nothing alone: he may just think. */
const HELPS_ONLY: ReadonlySet<string> = new Set(["smile", "hand-face", "arms-up"]);
/** While he plays a slot machine its tones and its "BIG WIN" say nothing: only these do, and a voice only with his face. */
const COUNTS_WHILE_GAMBLING: ReadonlySet<string> = new Set(["big-win", "clip-that", "sub-gift"]);
const VOICES_WHILE_GAMBLING: ReadonlySet<string> = new Set(["laugh", "scream"]);

const FAILURE_BONUS = 1.4;

interface Weighed extends SignalSpan {
    id: string;
    reason: Reason;
    weight: number;
    /** 0..1: how sure and how strong it is by itself. */
    strength: number;
    /** What it counts for in the ranking, with the bonuses on top. */
    worth: number;
}

const round = (value: number) => Math.round(value * 10) / 10;

/** The signals that open candidates, each moment with what it is worth. */
function weighed({ signals }: Pick<SignalsFile, "signals">): Weighed[] {
    const isIn = (state: string, atSec: number) =>
        signals.find(({ id }) => id === state)?.spans.some((span) => atSec >= span.fromSec && atSec <= span.toSec) ??
        false;
    const counts = (id: string, { peakSec, isHis }: SignalSpan) =>
        !isIn("still-picture", peakSec) &&
        (!isIn("gambling", peakSec) ||
            COUNTS_WHILE_GAMBLING.has(id) ||
            (VOICES_WHILE_GAMBLING.has(id) && isHis === true));
    return signals
        .filter((signal) => signal.weight > 0 && signal.offBecause === null)
        .flatMap((signal) => {
            const { id, weight, spans } = signal;
            const reason = reasonOfSignal(signal);
            return spans
                .filter((span) => counts(id, span))
                .map((span) => {
                    const strength = span.score * clamp(span.sure + 0.2);
                    // A death or a lost round is what viewers want to see, more than any other line of a game.
                    const bonus = isFailureSay(span.say) ? FAILURE_BONUS : 1;
                    return { ...span, id, reason, weight, strength, worth: weight * strength * bonus };
                });
        });
}

const whyOf = ({ id, reason, weight, strength, count, counts, fromSec, toSec, say, isHis }: Weighed): Why => ({
    ...(isHis ? { isHis } : {}),
    signal: id,
    reason,
    score: weight > 0 ? Math.round(strength * 100) / 100 : 0,
    weight,
    count: count ?? null,
    ...(counts ? { counts } : {}),
    fromSec,
    toSec,
    say,
});

/** The strongest moment of each signal around a second, the most worth first. */
function around(all: readonly Weighed[], lead: Weighed): Weighed[] {
    const { peakSec } = lead;
    const best = new Map<string, Weighed>();

    for (const span of all) {
        const isNear = span.fromSec <= peakSec + TOGETHER_SEC && span.toSec >= peakSec - TOGETHER_SEC;

        const top = best.get(span.id)?.worth ?? 0;

        // Of two equal ones the lead itself speaks.
        if (isNear && (span.worth > top || (span === lead && span.worth === top))) {
            best.set(span.id, span);
        }
    }

    return [...best.values()].sort((a, b) => b.worth - a.worth);
}

/**
 * Beside a chat the people decide. On four recordings with 118 viewers' clips the ten best of the chat hit 20 times of
 * 40, the ten best of these signals 10 times, and both with their full scores 13 times. So a moment of the chat gets a
 * fifth of what the streamer did in it, and one that no chat noticed counts for less than a third.
 */
const BESIDE_CHAT = { adds: 0.2, alone: 0.3 };

/** The parts say what they really counted, or a card would name a laugh that the chat outvoted. */
const countingLess = (why: readonly Why[], share: number): Why[] =>
    why.map((part) => ({ ...part, weight: Math.round(part.weight * share * 100) / 100 }));

/** The moments that were heard (chat, loudness) together with what the streamer himself did. */
export function joinSignals({
    heard,
    shown,
    hasChat,
}: {
    heard: readonly Moment[];
    shown: readonly Moment[];
    hasChat: boolean;
}): Moment[] {
    if (!hasChat) {
        // The signals heard the same loud second, and they say it better: "it gets loud" and "he shouts" are not two.
        const isShown = ({ fromSec, toSec, why }: Moment) =>
            why.every((part) => part.signal === "loudness") &&
            shown.some(({ peakSec }) => peakSec >= fromSec && peakSec <= toSec);
        return joinMoments(
            heard.filter((moment) => !isShown(moment)),
            shown
        );
    }

    return joinBeside(heard, shown, BESIDE_CHAT);
}

/** One list from a strong sense and a weaker one that stands beside it: it adds a share, and alone it counts less. */
export function joinBeside(
    main: readonly Moment[],
    beside: readonly Moment[],
    { adds, alone }: { adds: number; alone: number }
): Moment[] {
    const left = [...beside];
    const joined = main.map((moment) => {
        const index = left.findIndex(({ peakSec }) => peakSec >= moment.fromSec && peakSec <= moment.toSec);

        if (index < 0) {
            return moment;
        }

        const [own] = left.splice(index, 1);
        return {
            ...moment,
            ...(own.told ? { told: own.told, title: moment.title ?? own.title } : {}),
            score: round(moment.score + adds * own.score),
            reasons: [...moment.reasons, ...own.reasons],
            why: [...moment.why, ...countingLess(own.why, adds)],
        };
    });
    const rest = left.map((moment) => ({
        ...moment,
        score: round(moment.score * alone),
        why: countingLess(moment.why, alone),
    }));
    return [...joined, ...rest].sort((a, b) => b.score - a.score);
}

/** What the streamer himself did, as moments that `find` can propose. No chat and no viewer is asked. */
export function momentsOfSignals(
    file: Pick<SignalsFile, "signals" | "vod">,
    { fromSec, toSec, limit }: { fromSec: number; toSec: number; limit: number }
): Moment[] {
    const all = weighed(file);
    const packs = gamePacks();
    const moments = all
        .filter((span) => span.peakSec >= fromSec && span.peakSec < toSec)
        .map((lead) => {
            const near = around(all, lead);
            return { lead, near, score: near.reduce((sum, span, i) => sum + span.worth * FADES ** i, 0) };
        })
        .filter(
            ({ lead, near, score }) =>
                // A weaker one of the same kind would lend its second to the words of the stronger one.
                near[0]?.id === lead.id &&
                near.includes(lead) &&
                score >= LEAST_SCORE &&
                near.some(({ id }) => !HELPS_ONLY.has(id))
        )
        .sort((a, b) => b.score - a.score);
    const chosen: Moment[] = [];

    for (const { lead, near, score } of moments) {
        // An event of a game knows how long its story is.
        const { leadSec = LEAD_SEC, tailSec = TAIL_SEC } = gameEventUse(lead.id, packs) ?? {};
        const first = Math.min(lead.peakSec, ...near.map((span) => span.fromSec));
        const last = Math.max(lead.peakSec, ...near.map((span) => Math.min(span.toSec, lead.peakSec + tailSec)));
        const moment: Moment = {
            fromSec: Math.max(0, Math.round(first - leadSec)),
            toSec: Math.min(file.vod.durationSec, Math.round(last + tailSec)),
            peakSec: Math.round(lead.peakSec),
            kind: lead.id,
            score: round(score),
            reasons: near.slice(0, MOST_REASONS).map((span) => span.say),
            why: near.map(whyOf),
        };

        if (chosen.every((other) => moment.toSec <= other.fromSec || moment.fromSec >= other.toSec)) {
            chosen.push(moment);
        }

        if (chosen.length >= limit) {
            break;
        }
    }

    return chosen;
}

interface Asked {
    fromSec?: number;
    toSec?: number;
    limit?: number;
}

/**
 * The moments of a recording that was measured, the best first, each with its reasons in `why`: for whoever finds moments
 * in another way and wants a second list. Null when nobody measured it, which is not the same as an empty list.
 */
export function savedSignalMoments(vodId: string, { fromSec = 0, toSec, limit = 30 }: Asked = {}): Moment[] | null {
    const file = readSignals(vodId);
    return file ? momentsOfSignals(file, { fromSec, toSec: toSec ?? file.vod.durationSec, limit }) : null;
}

/** What the streamer did in one stretch, the strongest first: a second opinion on a moment that somebody else found. */
export function signalsDuring(vodId: string, { fromSec, toSec }: { fromSec: number; toSec: number }): Why[] | null {
    const file = readSignals(vodId);

    if (!file) {
        return null;
    }

    const best = new Map<string, Weighed>();

    for (const span of weighed(file)) {
        const isInside = span.fromSec < toSec && span.toSec > fromSec;

        if (isInside && span.worth > (best.get(span.id)?.worth ?? 0)) {
            best.set(span.id, span);
        }
    }

    return [...best.values()].sort((a, b) => b.worth - a.worth).map(whyOf);
}

export interface Fact {
    signal: string;
    /** "he laughs for 3 s, and his face shows it". */
    say: string;
    /** Seconds from the start of the stretch that was asked for; a state that began before it starts at 0. */
    fromSec: number;
    toSec: number;
}

/** What is less sure than this is a guess, and a sentence about a clip is read as a fact. */
const SURE = 0.6;
const STATES: ReadonlySet<string> = new Set(["watching", "gambling", "still-picture"]);

/** What happened in a stretch, in the order of time, for a sentence about it: "he falls back in his chair, at 21 s". */
export function factsDuring(vodId: string, { fromSec, toSec }: { fromSec: number; toSec: number }): Fact[] | null {
    const file = readSignals(vodId);
    const facts = file?.signals
        .filter(({ id, weight, offBecause }) => offBecause === null && (weight > 0 || STATES.has(id)))
        .flatMap(({ id, spans }) =>
            spans
                .filter((span) => span.sure >= SURE && span.fromSec < toSec && span.toSec > fromSec)
                .map((span) => ({
                    signal: id,
                    say: span.say,
                    fromSec: round(Math.max(0, span.fromSec - fromSec)),
                    toSec: round(Math.min(toSec, span.toSec) - fromSec),
                }))
        );
    return facts?.sort((a, b) => a.fromSec - b.fromSec) ?? null;
}

export const factSentence = ({ signal, say, fromSec }: Fact): string =>
    STATES.has(signal) ? say : `${say}, at ${Math.round(fromSec)} s`;

/** So much of a recording is one still picture that the rest of it is its start and its end. */
const NOTHING_SHARE = 0.9;

/** Whether nothing moves at a second of the recording; a function, because a list asks it for each of its moments. */
export function stillAt(file: Pick<SignalsFile, "signals"> | undefined): (atSec: number) => boolean {
    const spans = file?.signals.find(({ id }) => id === "still-picture")?.spans ?? [];
    return (atSec) => spans.some(({ fromSec, toSec }) => atSec >= fromSec && atSec <= toSec);
}

/** Why a recording has no moments at all, for the person who opens it; null when it could have some. */
export function nothingBecause(vodId: string): string | null {
    const file = readSignals(vodId);
    const spans = file?.signals.find(({ id }) => id === "still-picture")?.spans ?? [];
    const stillSec = spans.reduce((sum, { fromSec, toSec }) => sum + toSec - fromSec, 0);
    return file && stillSec >= NOTHING_SHARE * file.vod.durationSec
        ? "Only a still picture, and nobody in it, so there is nothing to cut. Perhaps the stream was on another site."
        : null;
}
