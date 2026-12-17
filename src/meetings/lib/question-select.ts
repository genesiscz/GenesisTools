import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { type NewQuestion, questionRank } from "./questions";

/** Questions with the same choices closer than this become one cluster question. */
const CLUSTER_GAP_SEC = 30;
/** A coarse range whose time finer evidence items cover this much is not asked: the finer items are. */
const COVERED_SHARE = 0.8;

export function numberOf(question: NewQuestion, key: string): number {
    const value = question.evidence?.[key];
    return typeof value === "number" ? value : 0;
}

export function labelsOf(question: NewQuestion): string[] {
    const value = question.evidence?.labels;
    return Array.isArray(value) ? value.filter((label): label is string => typeof label === "string") : [];
}

/** The seconds of `[fromSec, toSec]` that the given spans cover together. */
function coveredSec(fromSec: number, toSec: number, spans: Array<{ fromSec: number; toSec: number }>): number {
    const clipped = spans
        .map((span) => ({ fromSec: Math.max(fromSec, span.fromSec), toSec: Math.min(toSec, span.toSec) }))
        .filter((span) => span.toSec > span.fromSec)
        .sort((a, b) => a.fromSec - b.fromSec);
    let covered = 0;
    let reached = fromSec;

    for (const span of clipped) {
        covered += Math.max(0, span.toSec - Math.max(reached, span.fromSec));
        reached = Math.max(reached, span.toSec);
    }

    return covered;
}

/**
 * A question about a transcript-level range (a goodbye range of R1/R5, an attendance range of RA) is coarse: when
 * finer items of the audio evidence (E1) on the same label cover 80 % of its time, they are asked instead.
 */
function isCoarse(question: NewQuestion, items: MeetingItem[]): boolean {
    const decided = items.filter((item) => question.decides.includes(item.id) && item.kind === "speaker-range");
    const transcriptLevel = (item: MeetingItem) =>
        item.rules.includes(MeetingRule.LeavePhrase) || item.rules.includes(MeetingRule.Attendance);
    const span = question.toSec - question.fromSec;

    if (decided.length === 0 || !decided.every(transcriptLevel) || span <= 0) {
        return false;
    }

    const labels = new Set(decided.map((item) => (item.kind === "speaker-range" ? item.label : "")));
    const finer = items.flatMap((item) =>
        item.kind === "speaker-range" &&
        !question.decides.includes(item.id) &&
        item.rules.includes(MeetingRule.Channel) &&
        labels.has(item.label)
            ? [
                  {
                      fromSec: item.fromSec,
                      toSec: typeof item.evidence?.endSec === "number" ? item.evidence.endSec : item.toSec,
                  },
              ]
            : []
    );
    return coveredSec(question.fromSec, question.toSec, finer) / span >= COVERED_SHARE;
}

/** Only questions about the same labeled audio passage can share one answer. */
function clusterKey(question: NewQuestion): string | undefined {
    if (question.about !== "speaker" || !question.clip || labelsOf(question).length !== 1) {
        return undefined;
    }
    return `${labelsOf(question)[0]}|${question.fromSec}|${question.toSec}|${question.clip.fromSec}|${question.clip.toSec}|${[...question.choices].sort().join("|")}`;
}

function clipLength(question: NewQuestion): number {
    return question.clip ? question.clip.toSec - question.clip.fromSec : 0;
}

/** One question for the same labelled passage and clip with the same choices: it decides all their items. */
function merge(into: NewQuestion, next: NewQuestion): NewQuestion {
    const labels = [...new Set([...labelsOf(into), ...labelsOf(next)])];
    const ranges = into.decides.length + next.decides.length;
    const toSec = Math.max(into.toSec, next.toSec);
    // The cluster key holds one label, range and clip: the questions are about one spoken passage, whose words count
    // once however many targets it decides (the rank multiplies by the targets).
    const words = Math.max(numberOf(into, "words"), numberOf(next, "words"));
    return {
        ...into,
        toSec,
        question: `Who speaks under ${labels.map((label) => `"${label}"`).join(", ")} from ${formatClock(into.fromSec)} to ${formatClock(toSec)} (${ranges} ranges)?`,
        decides: [...into.decides, ...next.decides],
        confidence: Math.min(into.confidence ?? 1, next.confidence ?? 1),
        clip: clipLength(next) > clipLength(into) ? next.clip : into.clip,
        evidence: {
            ...into.evidence,
            words,
            impact: Math.max(numberOf(into, "impact"), numberOf(next, "impact")) + Math.log2(ranges),
            labels,
        },
    };
}

/**
 * From the candidate questions, the ones worth asking, each with its priority:
 * 1. a coarse question whose time finer items mostly cover is dropped;
 * 2. questions with the same single label, exact range, clip and choices become one cluster question;
 * 3. priority = (1 − confidence) × impact × reach. Impact is on the documented single-question scale; reach counts
 *    the findings this answer actually decides, never other passages with a matching candidate signature.
 */
export function selectQuestions(candidates: NewQuestion[], items: MeetingItem[]): NewQuestion[] {
    const kept = candidates.filter((question) => !isCoarse(question, items)).sort((a, b) => a.fromSec - b.fromSec);
    const clustered: NewQuestion[] = [];
    const lastOf = new Map<string, number>();

    for (const question of kept) {
        const key = clusterKey(question);
        const at = key === undefined ? undefined : lastOf.get(key);
        const last = at === undefined ? undefined : clustered[at];

        if (key !== undefined && at !== undefined && last && question.fromSec - last.toSec <= CLUSTER_GAP_SEC) {
            clustered[at] = merge(last, question);
            continue;
        }

        clustered.push(question);

        if (key !== undefined) {
            lastOf.set(key, clustered.length - 1);
        }
    }

    return clustered.map((question) => {
        const unsure = 1 - (question.confidence ?? 0);
        const impact = Math.max(1, numberOf(question, "impact") / 3);
        const shared = Math.max(1, new Set(question.decides).size);
        // The documented 1 to 3 scale holds for every question; the reach stays in `evidence.reach` and in the rank.
        const priority = Math.round(Math.min(3, Math.max(1, unsure * impact) * shared) * 100) / 100;
        // The rank as asked (`askedRank`): the review rows keep it when a later answer changes the live rank.
        return {
            ...question,
            priority,
            evidence: { ...question.evidence, reach: shared, rank: questionRank({ ...question, priority }) },
        };
    });
}
