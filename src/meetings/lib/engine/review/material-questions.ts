import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import { labelsOf, numberOf } from "../../question-select";
import {
    consequentialQuestion,
    linesOf,
    type NewQuestion,
    type QuestionContext,
    type ReviewQuestionEvidence,
    rangeLines,
    reviewEvidenceOf,
    reviewTargetBounds,
} from "../../questions";
import { RecurringReview, reviewTargetVersion, voiceReviewScope } from "./RecurringReview";

export const REVIEW_DEFERRAL_REASONS = ["budget", "priority", "low-consequence", "already-resolved"] as const;
export type ReviewDeferralReason = (typeof REVIEW_DEFERRAL_REASONS)[number];

export interface ReviewDeferral {
    reason: ReviewDeferralReason;
    targetIds: string[];
}

export interface ReviewQueueEntry {
    targets: Set<string>;
    question: NewQuestion;
    evidence: ReviewQuestionEvidence;
    cluster?: string;
    hypothesis?: string;
}

/** Keep live and unchanged questions covered. A retired or skipped opt-in question can ask on new evidence. */
export function previouslyAskedReviewTargets(items: readonly MeetingItem[], record?: MeetingRecord): Set<string> {
    let scope: string | undefined;
    const targets = new Map(items.map((item) => [item.id, item]));
    const versions = new Map<string, string>();
    const covered = new Set<string>();
    for (const question of items) {
        if (question.kind !== "question" || question.evidence?.retired === "speaker-eligibility") {
            continue;
        }

        const review = reviewEvidenceOf(question);
        const prior = review?.versions;
        for (const [id, version] of Object.entries(review?.parents ?? {})) {
            const parent = targets.get(id);
            if (parent && reviewTargetVersion(parent) === version) {
                covered.add(id);
            }
        }
        if (record && review?.voice) {
            scope ??= voiceReviewScope(record);
        }
        if (review?.voice && review.voice.scope === scope) {
            for (const peer of review.voice.related) {
                const target = targets.get(peer.targetId);
                if (
                    target?.status === "suggested" &&
                    target.kind === "speaker-range" &&
                    target.fromSec === target.toSec &&
                    !target.decision &&
                    reviewTargetVersion(target) === peer.version
                ) {
                    covered.add(peer.targetId);
                }
            }
        }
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

function rankReview(question: NewQuestion, evidence: ReviewQuestionEvidence): number {
    const { consequential, representative } = evidence;
    const seconds = representative ? representative.toSec - representative.fromSec : question.toSec - question.fromSec;
    const impact = Math.max(1, numberOf(question, "impact"));
    const uncertainty = 1 - (question.confidence ?? 0.5);
    const reach = 1 + Math.log2(Math.max(1, question.decides.length + (evidence.voice?.related.length ?? 0)));
    const benefit = (uncertainty * impact * reach) / Math.max(1, seconds);
    return Number(consequential) + benefit / (1 + benefit);
}

/** A single low-impact point with no linked evidence can be corrected in place.
 * Missing measurements, multiple voices, competing accounts and actions still need review. */
function optionalPoint(row: ReviewQueueEntry, item: MeetingItem | undefined, context?: QuestionContext) {
    if (
        !context?.materialReview ||
        !context.recording ||
        row.question.about !== "speaker" ||
        row.evidence.consequential ||
        row.evidence.voice ||
        row.targets.size !== 1 ||
        item?.kind !== "speaker-range" ||
        item.fromSec !== item.toSec ||
        item.evidence?.channelConflict ||
        item.evidence?.labelConflict ||
        item.evidence?.strangerStretch !== undefined ||
        item.evidence?.exclusionStretch !== undefined ||
        item.voices ||
        item.segments
    ) {
        return false;
    }
    const [line, second] = rangeLines(context, item);
    if (!line || second) {
        return false;
    }
    const clip = context.recording.heard.get(line.index);
    return clip?.verified && clip.kind === "single" && clip.fromSec === line.startSec && clip.toSec === line.endSec;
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
        const consequential = consequentialQuestion(question, options.context, targets);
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
            rank: 0,
            ...(representative ? { representative } : {}),
            ...(context ? { context } : {}),
        };
        const cluster = reviewCluster(question, targets);
        const hypothesis = cluster && reviewHypothesis(question, targets);
        // Only co-addressed, compatible hypotheses can be resolved by a single answer.
        const key = cluster && sha256Json([cluster, hypothesis, consequential]);
        const existing = key ? equivalents.get(key) : undefined;
        if (existing) {
            for (const id of question.decides) {
                existing.targets.add(id);
            }
            continue;
        }

        const entry = { question, evidence, cluster, hypothesis, targets: new Set(question.decides) };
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

    // Finalize once per group. Rebuilding the whole list for each duplicate is quadratic.
    const represented = options.context && new RecurringReview(options.context, byId).arrange(queue);
    for (const { question, evidence, targets } of queue) {
        question.decides = [...targets];
        evidence.rank = rankReview(question, evidence);
    }
    queue.sort((a, b) => b.evidence.rank - a.evidence.rank || a.question.fromSec - b.question.fromSec);
    const questions: NewQuestion[] = [];
    const covered = new Set<string>();
    let remaining = Math.max(0, options.budget ?? Infinity);
    const selected = new Map<ReviewQueueEntry, number>();
    for (const row of queue) {
        const { question, evidence } = row;
        if (represented?.has(row)) {
            deferred.push({ reason: "priority", targetIds: question.decides });
            continue;
        }
        if (
            optionalPoint(row, byId.get(question.decides[0]!), options.context) &&
            (!row.cluster || (byCluster.get(row.cluster)?.length ?? 0) <= 1)
        ) {
            deferred.push({ reason: "low-consequence", targetIds: question.decides });
            continue;
        }
        const targetIds = question.decides.filter((id) => !covered.has(id));
        if (targetIds.length === 0) {
            question.decides = [];
            continue;
        }

        // A consumed occurrence cannot lend its playback address, reach or priority
        // to the next question. Word clips can start later than the line timestamp.
        const ranges = targetIds.flatMap((id) => reviewTargetBounds(byId.get(id)!, question) ?? []);
        const prior = evidence.representative;
        const firstOccurrence = targetIds.includes(question.decides[0]!);
        const stillCovered =
            prior &&
            ranges.some((r) => r.fromSec < prior.toSec && (r.toSec > prior.fromSec || r.fromSec === prior.fromSec));
        if (
            ranges.length &&
            (!stillCovered || !firstOccurrence) &&
            !(question.about === "term" && firstOccurrence && question.clip)
        ) {
            const fresh = ranges.find((r) => r.toSec > r.fromSec);
            delete question.clip;
            delete evidence.representative;
            delete evidence.context;
            question.fromSec = Math.min(...ranges.map((r) => r.fromSec));
            question.toSec = Math.max(...ranges.map((r) => r.toSec));
            if (fresh) {
                evidence.representative = { fromSec: fresh.fromSec, toSec: Math.min(fresh.toSec, fresh.fromSec + 8) };
            }
            if (transcriptEnd !== undefined && transcriptEnd >= question.toSec) {
                evidence.context = {
                    fromSec: Math.max(0, question.fromSec - 2),
                    toSec: Math.min(transcriptEnd, question.toSec + 2),
                };
            }
        }
        question.decides = targetIds;
        evidence.rank = rankReview(question, evidence);
        const priority = Math.min(3, Math.max(1, Math.ceil(evidence.rank * 3)));
        const outsideBudget = question.group === "words";
        if (!outsideBudget && !evidence.consequential && (priority < (options.minPriority ?? 0) || remaining <= 0)) {
            deferred.push({ reason: priority < (options.minPriority ?? 0) ? "priority" : "budget", targetIds });
            continue;
        }
        if (!outsideBudget) {
            remaining--;
        }
        for (const id of targetIds) {
            covered.add(id);
        }
        selected.set(row, priority);
    }

    // Finalize every contrary clip before giving any other question a reference to it.
    for (const [{ question, evidence, cluster, hypothesis }, priority] of selected) {
        const targetIds = question.decides;
        const contrary = (cluster ? byCluster.get(cluster) : undefined)?.find(
            (entry) =>
                entry.question.decides.length > 0 &&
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
