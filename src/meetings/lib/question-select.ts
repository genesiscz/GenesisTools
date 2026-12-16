import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import {
    consequentialQuestion,
    linesOf,
    type NewQuestion,
    type QuestionContext,
    questionRank,
    type ReviewQuestionEvidence,
    reviewEvidenceOf,
    reviewTargetBounds,
} from "./questions";
import { speakerScoresOf } from "./speaker-scores";

/** Questions with the same choices closer than this become one cluster question. */
const CLUSTER_GAP_SEC = 30;
/** A coarse range whose time finer evidence items cover this much is not asked: the finer items are. */
const COVERED_SHARE = 0.8;

function numberOf(question: NewQuestion, key: string): number {
    const value = question.evidence?.[key];
    return typeof value === "number" ? value : 0;
}

function labelsOf(question: NewQuestion): string[] {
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

export const REVIEW_DEFERRAL_REASONS = ["budget", "priority", "low-consequence", "already-resolved"] as const;
export type ReviewDeferralReason = (typeof REVIEW_DEFERRAL_REASONS)[number];

export interface ReviewDeferral {
    reason: ReviewDeferralReason;
    targetIds: string[];
}

interface ReviewQueueEntry {
    question: NewQuestion;
    evidence: ReviewQuestionEvidence;
    cluster?: string;
    hypothesis?: string;
}

/** A confidence-only refresh does not create independent evidence or justify another interruption. */
function reviewTargetVersion(item: MeetingItem): string {
    const address = [
        "fromSec" in item ? [item.fromSec, item.toSec] : "atSec" in item ? item.atSec : null,
        item.evidence?.endSec,
        item.evidence?.transcriptLine,
        item.evidence?.sourceRevision,
        item.evidence?.trackId,
    ];
    const support = [item.evidence?.reason, item.evidence?.reviewOnly, [...item.rules].sort()];
    const claim =
        item.kind === "speaker-range"
            ? [
                  item.label,
                  item.speaker,
                  item.voices,
                  item.segments,
                  [...(item.candidates ?? [])].sort(),
                  speakerScoresOf(item)
                      .map(({ speaker, evidence }) => sha256Json([speaker, evidence.map(sha256Json).sort()]))
                      .sort(),
              ]
            : item.kind === "term"
              ? [item.heard, item.proposed, item.meaning, item.quote, item.scope, item.reach, item.evidence?.context]
              : [];
    return sha256Json([item.kind, address, support, claim]);
}

/** Keep live and unchanged questions covered. A retired or skipped opt-in question can ask on new evidence. */
export function previouslyAskedReviewTargets(items: readonly MeetingItem[]): Set<string> {
    const targets = new Map(items.map((item) => [item.id, item]));
    const versions = new Map<string, string>();
    const covered = new Set<string>();
    for (const question of items) {
        if (question.kind !== "question" || question.evidence?.retired === "speaker-eligibility") {
            continue;
        }

        const prior = reviewEvidenceOf(question)?.versions;
        for (const id of question.decides) {
            const target = targets.get(id);
            if (question.status !== "rejected" || !prior?.[id] || target?.status !== "suggested" || target.decision) {
                covered.add(id);
                continue;
            }

            const current = versions.get(id) ?? reviewTargetVersion(target);
            versions.set(id, current);
            if (prior[id] === current) {
                covered.add(id);
            }
        }
    }

    return covered;
}

function reviewCluster(question: NewQuestion, targets: readonly MeetingItem[]): string | undefined {
    const label = labelsOf(question);
    if (question.about !== "speaker" || label.length !== 1 || targets.some((item) => item.kind !== "speaker-range")) {
        return undefined;
    }

    const addresses = targets.map((item) =>
        sha256Json([reviewTargetBounds(item, question), item.evidence?.transcriptLine, item.evidence?.trackId])
    );
    return sha256Json([label, question.fromSec, question.toSec, [...new Set(addresses)].sort()]);
}

function reviewHypothesis(question: NewQuestion, targets: readonly MeetingItem[]): string {
    const hypotheses = targets.flatMap((item) =>
        item.kind === "speaker-range"
            ? [
                  sha256Json([
                      item.speaker,
                      item.voices,
                      item.segments,
                      [...(item.candidates ?? [])].sort(),
                      item.evidence?.reason,
                      item.evidence?.reviewOnly,
                  ]),
              ]
            : []
    );
    return sha256Json([[...new Set(hypotheses)].sort(), [...question.choices].sort()]);
}

function rankReview(question: NewQuestion, consequential: boolean, representative?: NewQuestion["clip"]): number {
    const seconds = representative ? representative.toSec - representative.fromSec : question.toSec - question.fromSec;
    const impact = Math.max(1, numberOf(question, "impact"));
    const uncertainty = 1 - (question.confidence ?? 0.5);
    const reach = 1 + Math.log2(Math.max(1, question.decides.length));
    const benefit = (uncertainty * impact * reach) / Math.max(1, seconds);
    return Number(consequential) + benefit / (1 + benefit);
}

/** Ordinary review picks shared, source-addressed questions from already computed suggestions. */
export function selectReviewQuestions(
    candidates: readonly NewQuestion[],
    items: readonly MeetingItem[],
    options: { budget?: number; minPriority?: number; context?: QuestionContext } = {}
): { questions: NewQuestion[]; deferred: ReviewDeferral[]; deferredCounts: Record<ReviewDeferralReason, number> } {
    const byId = new Map(items.map((item) => [item.id, item]));
    const deferred: ReviewDeferral[] = [];
    const queue: ReviewQueueEntry[] = [];
    const equivalents = new Map<string, ReviewQueueEntry>();
    const byCluster = new Map<string, ReviewQueueEntry[]>();
    const lines = options.context && linesOf(options.context.transcript);
    const transcriptEnd = lines?.entries.reduce((end, _, index) => Math.max(end, lines.end(index) ?? 0), 0);

    for (const candidate of candidates) {
        const targets = [...new Set(candidate.decides)].flatMap((id) => {
            const item = byId.get(id);
            return item && item.status === "suggested" && !item.decision && item.kind !== "question" ? [item] : [];
        });
        if (targets.length === 0) {
            deferred.push({ reason: "already-resolved", targetIds: [...new Set(candidate.decides)] });
            continue;
        }

        const { signature: _signature, ...question } = candidate;
        question.decides = targets.map((item) => item.id);
        const consequential = consequentialQuestion(question, options.context);
        if (question.about === "speaker" && !consequential && lines) {
            const spoken = lines.startingBetween(question.fromSec, question.toSec).filter(({ entry }) => {
                const start = entry.startSec!;
                return (
                    (start < question.toSec || start === question.fromSec) &&
                    targets.some((target) => target.kind === "speaker-range" && entry.speaker === target.label)
                );
            });
            if (spoken.length > 0 && spoken.every(({ entry }) => importanceOf(entry.text).fillersOnly)) {
                deferred.push({ reason: "low-consequence", targetIds: question.decides });
                continue;
            }
        }

        const scope = { fromSec: question.fromSec, toSec: question.toSec };
        const representative =
            question.clip ??
            (scope.toSec > scope.fromSec ? { ...scope, toSec: Math.min(scope.toSec, scope.fromSec + 8) } : undefined);
        const contextTo = Math.min(transcriptEnd ?? 0, scope.toSec + 2);
        const context =
            contextTo >= scope.toSec && contextTo > scope.fromSec
                ? { fromSec: Math.max(0, scope.fromSec - 2), toSec: contextTo }
                : undefined;
        const evidence: ReviewQuestionEvidence = {
            consequential,
            rank: rankReview(question, consequential, representative),
            ...(representative ? { representative } : {}),
            ...(context ? { context } : {}),
        };
        const cluster = reviewCluster(question, targets);
        const hypothesis = cluster && reviewHypothesis(question, targets);
        // Only co-addressed, compatible hypotheses can be resolved by a single answer.
        const key = cluster && sha256Json([cluster, hypothesis, consequential]);
        const existing = key ? equivalents.get(key) : undefined;
        if (existing) {
            existing.question.decides = [...new Set([...existing.question.decides, ...question.decides])];
            existing.evidence.rank = rankReview(existing.question, consequential, existing.evidence.representative);
            continue;
        }

        const entry = { question, evidence, cluster, hypothesis };
        queue.push(entry);
        if (key && cluster) {
            equivalents.set(key, entry);
            const clusterEntries = byCluster.get(cluster);
            if (clusterEntries) {
                clusterEntries.push(entry);
            } else {
                byCluster.set(cluster, [entry]);
            }
        }
    }

    queue.sort((a, b) => b.evidence.rank - a.evidence.rank || a.question.fromSec - b.question.fromSec);
    const questions: NewQuestion[] = [];
    const covered = new Set<string>();
    let remaining = Math.max(0, options.budget ?? Infinity);
    for (const { question, evidence, cluster, hypothesis } of queue) {
        const targetIds = question.decides.filter((id) => !covered.has(id));
        if (targetIds.length === 0) {
            continue;
        }

        const priority = Math.min(3, Math.max(1, Math.ceil(evidence.rank * 3)));
        if (!evidence.consequential && (priority < (options.minPriority ?? 0) || remaining <= 0)) {
            deferred.push({ reason: priority < (options.minPriority ?? 0) ? "priority" : "budget", targetIds });
            continue;
        }

        remaining -= 1;
        for (const id of targetIds) {
            covered.add(id);
        }
        const contrary = (cluster ? byCluster.get(cluster) : undefined)?.find(
            (entry) =>
                entry.hypothesis !== hypothesis &&
                entry.evidence.representative &&
                !Bun.deepEquals(entry.evidence.representative, evidence.representative)
        );
        const counterexample = contrary?.evidence.representative;
        questions.push({
            ...question,
            decides: targetIds,
            priority,
            ...(evidence.representative ? { clip: evidence.representative } : {}),
            evidence: {
                ...question.evidence,
                rank: evidence.rank,
                reach: targetIds.length,
                review: {
                    ...evidence,
                    versions: Object.fromEntries(targetIds.map((id) => [id, reviewTargetVersion(byId.get(id)!)])),
                    ...(counterexample
                        ? { counterexample: { ...counterexample, targetIds: contrary.question.decides } }
                        : {}),
                },
            },
        });
    }

    // Multiple candidates may cover an occurrence. Count each deferred target once, only if still open.
    const deferredCounts = { budget: 0, priority: 0, "low-consequence": 0, "already-resolved": 0 };
    const pending = deferred.flatMap(({ reason, targetIds }) => {
        const ids = targetIds.filter((id) => !covered.has(id));
        for (const id of ids) {
            covered.add(id);
        }
        deferredCounts[reason] += ids.length;
        return ids.length ? [{ reason, targetIds: ids }] : [];
    });
    return { questions, deferred: pending, deferredCounts };
}
