import { median } from "@genesiscz/utils/math";
import type { ChatEvent } from "./chat-signal";
import type { Loudness } from "./loudness";
import type { Told } from "./reader/reader-check";
import type { Why } from "./reasons";
import { baselineFor, robustZ } from "./signal";
import { REACTION_KINDS, type ReactionKind } from "./words";

const STEP_SEC = 5;
const WINDOW_SEC = 20;
/** One hour of windows: what "usual" means on a stream. */
const BASELINE_WINDOWS = 3600 / STEP_SEC;
/** Neighbouring windows share their messages, so they are not part of a window's own baseline. */
const SKIP_WINDOWS = WINDOW_SEC / STEP_SEC;
export const MIN_REACTING = 4;
export const MIN_REACTION_Z = 3;
export const MIN_LOUD_Z = 3.5;
const MIN_CLIP_ASKS = 2;
/** Below this a window is silence (a waiting screen), which says nothing about how loud the stream usually is. */
export const SILENT_DB = -60;
const MIN_AUDIBLE_WINDOWS = 60;
const LEAD_SEC = 20;
const TAIL_SEC = 25;
const MAX_CLIP_SEC = 75;
const MERGE_GAP_SEC = 30;

const against = (usual: number) => (usual > 0 ? `against ${usual} usually` : "usually nobody does");

const PHRASES: Record<ReactionKind, (people: number, usual: number) => string> = {
    laugh: (people, usual) => `${people} people laughed in chat, ${against(usual)}`,
    shock: (people, usual) => `${people} people reacted with surprise, ${against(usual)}`,
    hype: (people, usual) => `${people} people cheered, ${against(usual)}`,
    clip: (people) => `${people} people asked for a clip`,
};

export interface Moment {
    fromSec: number;
    toSec: number;
    /** The second it is about. */
    peakSec: number;
    /** The reaction that opened it, "chat" for a mix of them, "loud", or what another source calls it ("replayed", "clipped"). */
    kind: string;
    score: number;
    reasons: string[];
    /** The parts of the score with their numbers, the same order as the reasons. */
    why: Why[];
    /** So much stands around the peak, because a person chose it for this reason (moment-taste.ts). */
    around?: { beforeSec: number; afterSec: number };
    /** What most viewers cut out of it, when some made a clip of it. */
    clipped?: { fromSec: number; toSec: number };
    /** What the most seen of those clips is called. */
    title?: string;
    /** The story that a reader found in the words (reader/reader-check.ts). */
    told?: Told;
}

interface WindowStats {
    atSec: number;
    people: number;
    reacting: number;
    byKind: Record<ReactionKind, number>;
    loudDb: number | null;
}

function windowStats(events: readonly ChatEvent[], fromSec: number, toSec: number, loudness: Loudness | null) {
    const windows: WindowStats[] = [];
    let first = 0;

    for (let atSec = fromSec; atSec + WINDOW_SEC <= toSec + STEP_SEC; atSec += STEP_SEC) {
        while (first < events.length && events[first].atSec < atSec) {
            first++;
        }

        const people = new Set<string>();
        const reacting = new Set<string>();
        const kinds = REACTION_KINDS.map(() => new Set<string>());

        for (let i = first; i < events.length && events[i].atSec < atSec + WINDOW_SEC; i++) {
            const event = events[i];
            people.add(event.who);

            for (const kind of event.kinds) {
                reacting.add(event.who);
                kinds[REACTION_KINDS.indexOf(kind)].add(event.who);
            }
        }

        windows.push({
            atSec,
            people: people.size,
            reacting: reacting.size,
            byKind: {
                laugh: kinds[0].size,
                shock: kinds[1].size,
                hype: kinds[2].size,
                clip: kinds[3].size,
            },
            loudDb: loudestIn(loudness, atSec, atSec + WINDOW_SEC),
        });
    }

    return windows;
}

function loudestIn(loudness: Loudness | null, fromSec: number, toSec: number): number | null {
    if (!loudness) {
        return null;
    }

    const slice = loudness.db.slice(
        Math.max(0, Math.floor(fromSec - loudness.fromSec)),
        Math.max(0, Math.ceil(toSec - loudness.fromSec))
    );
    return slice.length > 0 ? Math.max(...slice) : null;
}

interface Hit {
    atSec: number;
    kind: string;
    score: number;
    why: Why[];
}

/** How much a full score of each part counts. */
const PART = { reaction: 12, volume: 3.2, loud: 4.8, clip: 6 } as const;

/** 0..1 of the most that counts. */
const share = (value: number, most: number) => Math.min(Math.max(value, 0), most) / most;

function scoreWindows(
    windows: readonly WindowStats[],
    { hasSound, hasChat }: { hasSound: boolean; hasChat: boolean }
): Hit[] {
    const series = {
        people: windows.map((w) => w.people),
        reacting: windows.map((w) => w.reacting),
        loud: windows.map((w) => w.loudDb ?? -90),
    };
    const hits: Hit[] = [];
    const shape = { span: BASELINE_WINDOWS, skip: SKIP_WINDOWS };

    for (let i = 0; i < windows.length; i++) {
        const window = windows[i];
        const reaction = robustZ(window.reacting, baselineFor(series.reacting, i, shape), 1.5);
        const volume = robustZ(window.people, baselineFor(series.people, i, shape), 3);
        const audible = hasSound ? baselineFor(series.loud, i, shape).filter((db) => db > SILENT_DB) : [];
        const loud = audible.length >= MIN_AUDIBLE_WINDOWS ? robustZ(series.loud[i], audible, 3) : null;
        const reacted = window.reacting >= MIN_REACTING && reaction.z >= MIN_REACTION_Z;
        const asked = window.byKind.clip >= MIN_CLIP_ASKS;
        const shouted = (loud?.z ?? 0) >= MIN_LOUD_Z && (window.reacting >= 2 || !hasChat);

        // Volume alone never opens a candidate: a raid or a giveaway fills the chat without anything to show.
        if (!reacted && !asked && !shouted) {
            continue;
        }

        const score =
            PART.reaction * share(reaction.z, 12) +
            PART.volume * share(volume.z, 8) +
            PART.loud * share(loud?.z ?? 0, 6) +
            PART.clip * share(window.byKind.clip, 4);
        const span = { fromSec: window.atSec, toSec: window.atSec + WINDOW_SEC };
        const why: Why[] = [];
        const top = [...REACTION_KINDS]
            .filter((kind) => window.byKind[kind] >= (kind === "clip" ? 1 : MIN_REACTING - 1))
            .sort((a, b) => window.byKind[b] - window.byKind[a])[0];

        // The requests for a clip have a part of the score of their own, below.
        if (top && top !== "clip") {
            const usual = Math.round(median(windows.slice(Math.max(0, i - 720), i + 1).map((w) => w.byKind[top])) ?? 0);
            const count = window.byKind[top];
            const weight = PART.reaction;
            const say = PHRASES[top](count, usual);
            why.push({
                signal: `chat-${top}`,
                reason: "chat",
                score: share(reaction.z, 12),
                weight,
                count,
                ...span,
                say,
            });
        }

        if (window.byKind.clip > 0) {
            const count = window.byKind.clip;
            const say = PHRASES.clip(count, 0);
            why.push({
                signal: "chat-clip",
                reason: "chat",
                score: share(count, 4),
                weight: PART.clip,
                count,
                ...span,
                say,
            });
        }

        // Enough people reacted, but in no one way, or most of all with requests for a clip: the reaction is still a part.
        if ((!top || top === "clip") && reacted) {
            const count = window.reacting;
            const usual = Math.round(reaction.usual);
            const say = `${count} people reacted in chat, ${against(usual)}`;
            const score = share(reaction.z, 12);
            why.push({ signal: "chat-reaction", reason: "chat", score, weight: PART.reaction, count, ...span, say });
        }

        if (volume.z >= MIN_REACTION_Z) {
            const count = window.people;
            const say = `the chat was busier than usual: ${count} people, against ${Math.round(volume.usual)}`;
            why.push({
                signal: "chat-busy",
                reason: "chat",
                score: share(volume.z, 8),
                weight: PART.volume,
                count,
                ...span,
                say,
            });
        }

        if ((loud?.z ?? 0) >= 2) {
            const score = share(loud?.z ?? 0, 6);
            const say = `the sound was ${(loud?.z ?? 0) >= 4 ? "much " : ""}louder than usual`;
            why.push({ signal: "loudness", reason: "sound", score, weight: PART.loud, count: null, ...span, say });
        }

        hits.push({ atSec: window.atSec, kind: top ?? (asked ? "clip" : reacted ? "chat" : "loud"), score, why });
    }

    return hits;
}

/** Joins the windows of one moment and keeps the best one's score and reasons. */
function mergeHits(hits: readonly Hit[], toSec: number): Moment[] {
    const groups: Array<{ first: number; last: number; best: Hit }> = [];

    for (const hit of hits) {
        const group = groups.at(-1);

        if (group && hit.atSec - group.last <= MERGE_GAP_SEC && hit.atSec - group.first <= MAX_CLIP_SEC) {
            group.last = hit.atSec;

            if (hit.score > group.best.score) {
                group.best = hit;
            }
        } else {
            groups.push({ first: hit.atSec, last: hit.atSec, best: hit });
        }
    }

    return groups.map(({ first, last, best }) => {
        let from = first - LEAD_SEC;
        const to = last + TAIL_SEC;

        // The end stays: a moment ends after its last reaction. What is too long loses its start, never the part
        // just before the strongest reaction, and so it may run over the usual length: at most MAX_CLIP_SEC, LEAD_SEC and TAIL_SEC together.
        if (to - from > MAX_CLIP_SEC) {
            from = Math.max(from, Math.min(best.atSec - LEAD_SEC, to - MAX_CLIP_SEC));
        }

        return {
            fromSec: Math.max(0, Math.round(from)),
            toSec: Math.min(toSec, Math.round(to)),
            peakSec: Math.round(best.atSec + WINDOW_SEC / 2),
            kind: best.kind,
            score: Math.round(best.score * 10) / 10,
            reasons: best.why.map((part) => part.say),
            why: best.why,
        };
    });
}

/** The moments of `fromSec`..`toSec`, best first. The events and levels may start an hour earlier, for the baseline. */
export function findMoments({
    events,
    loudness,
    fromSec,
    toSec,
    baselineFromSec,
    limit,
    isLeftOut = () => false,
}: {
    /** A second that may not be a moment. It takes no place under the limit and pushes no other moment out. */
    isLeftOut?: (peakSec: number) => boolean;
    /** Null while no chat is saved: then the sound alone decides. */
    events: readonly ChatEvent[] | null;
    loudness: Loudness | null;
    fromSec: number;
    toSec: number;
    baselineFromSec: number;
    limit: number;
}): Moment[] {
    const windows = windowStats(events ?? [], baselineFromSec, toSec, loudness);
    const signals = { hasSound: loudness !== null, hasChat: events !== null };
    const moments = mergeHits(scoreWindows(windows, signals), toSec);
    const chosen: Moment[] = [];

    const inRange = moments.filter((m) => m.toSec > fromSec && !isLeftOut(m.peakSec));

    for (const moment of inRange.sort((a, b) => b.score - a.score)) {
        if (chosen.length >= limit) {
            break;
        }

        if (chosen.every((other) => moment.toSec <= other.fromSec || moment.fromSec >= other.toSec)) {
            chosen.push(
                loudness
                    ? moment
                    : { ...moment, reasons: [...moment.reasons, "no sound was measured, so chat alone decides"] }
            );
        }
    }

    return chosen;
}
