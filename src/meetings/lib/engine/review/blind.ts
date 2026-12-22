import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { linesOf, type QuestionItem, reviewEvidenceOf, reviewTargetBounds } from "../../questions";
import { REVIEW_DEFERRAL_REASONS } from "./material-questions";

const timeRange = z.strictObject({ fromSec: z.number().nonnegative(), toSec: z.number().nonnegative() });
const blindTarget = timeRange
    .extend({
        targetId: z.string().min(1),
        about: z.enum(["speaker", "term", "text"]),
        representative: timeRange.optional(),
        context: timeRange.optional(),
    })
    .refine(({ fromSec, toSec }) => toSec >= fromSec, { message: "Review target ends before it starts" });

export const blindReviewPacketSchema = z.strictObject({
    packetId: z.string().min(1),
    sourceRevision: z.string().min(1),
    targets: z.array(blindTarget),
});

const deferralReason = z.enum(REVIEW_DEFERRAL_REASONS);
export const reviewDeferralsSchema = z.strictObject({
    deferred: z.array(z.strictObject({ reason: deferralReason, targetIds: z.array(z.string().min(1)) })),
    deferredCounts: z.record(deferralReason, z.number().int().nonnegative()),
});

const blindObservation = z.strictObject({
    targetId: z.string().min(1),
    answer: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.enum(["speaker", "term", "other"]), value: z.string().trim().min(1) }),
        z.strictObject({ kind: z.literal("both"), timing: z.enum(["overlap", "successive", "unknown"]).optional() }),
        z.strictObject({ kind: z.literal("unclear") }),
    ]),
    explanation: z.string().trim().min(1).optional(),
});

export const blindReviewSubmissionSchema = z.strictObject({
    packetId: z.string().min(1),
    sourceRevision: z.string().min(1),
    observations: z.array(blindObservation),
});

export type BlindReviewPacket = z.infer<typeof blindReviewPacketSchema>;
export type BlindReviewObservation = z.infer<typeof blindObservation>;
export type BlindReviewSubmission = Omit<z.infer<typeof blindReviewSubmissionSchema>, "observations"> & {
    observations: readonly BlindReviewObservation[];
};

export interface ReconciledReviewObservation extends BlindReviewObservation {
    machinePreference?: string;
    disposition: "agrees" | "conflict" | "unresolved";
    questionIds: readonly string[];
}

export type BlindReviewReconciliation =
    | {
          status: "reconciled";
          observations: readonly ReconciledReviewObservation[];
          dependentTargetIds: readonly string[];
      }
    | { status: "stale" }
    | { status: "invalid"; reason: string };

interface SealedTarget {
    target: z.infer<typeof blindTarget>;
    questionIds: string[];
    preference?: string;
}

const reconcile = Symbol("reconcile blind meeting review");

/** Private continuation over the initial plan. Only `packet` crosses the reviewer boundary. */
export interface SealedMeetingReview {
    readonly [reconcile]: (submission: unknown) => BlindReviewReconciliation;
}

function disposition({ target, preference }: SealedTarget, answer: BlindReviewObservation["answer"]) {
    if (!preference || answer.kind === "unclear") {
        return "unresolved";
    }

    if (answer.kind === "both") {
        return "conflict";
    }

    const same = target.about === "speaker" ? sameName(preference, answer.value) : preference === answer.value;
    return same ? "agrees" : "conflict";
}

function reconcileObservations({
    packetId,
    sourceRevision,
    sealedTargets,
    submission,
}: Pick<BlindReviewPacket, "packetId" | "sourceRevision"> & {
    sealedTargets: readonly SealedTarget[];
    submission: unknown;
}): BlindReviewReconciliation {
    const parsed = blindReviewSubmissionSchema.safeParse(submission);
    if (!parsed.success) {
        return { status: "invalid", reason: "Invalid independent observations" };
    }

    if (parsed.data.packetId !== packetId || parsed.data.sourceRevision !== sourceRevision) {
        return { status: "stale" };
    }

    const byId = new Map(parsed.data.observations.map((observation) => [observation.targetId, observation]));
    if (parsed.data.observations.length !== sealedTargets.length || byId.size !== sealedTargets.length) {
        return { status: "invalid", reason: "Provide one independent observation for each review target" };
    }

    const observations: ReconciledReviewObservation[] = [];
    const dependentTargetIds: string[] = [];
    for (const sealed of sealedTargets) {
        const { target, questionIds, preference } = sealed;
        const observation = byId.get(target.targetId);
        if (!observation) {
            return { status: "invalid", reason: "Observation addresses a target outside this review" };
        }

        const { kind } = observation.answer;
        if (
            ((kind === "both" || kind === "speaker") && target.about !== "speaker") ||
            (kind === "term" && target.about !== "term")
        ) {
            return { status: "invalid", reason: "Observation kind does not match the review target" };
        }

        const outcome = disposition(sealed, observation.answer);
        if (outcome !== "agrees" && kind !== "unclear") {
            dependentTargetIds.push(target.targetId);
        }

        observations.push({
            ...observation,
            ...(preference ? { machinePreference: preference } : {}),
            disposition: outcome,
            questionIds: [...questionIds],
        });
    }

    return { status: "reconciled", observations, dependentTargetIds };
}

/** A word question can cover several lines. Its cached clip belongs only to its first
 * occurrence. Estimate the spot from this target and keep the whole source line available. */
function termPassage(
    item: Extract<MeetingRecord["items"][number], { kind: "term" }>,
    lines: ReturnType<typeof linesOf>
) {
    if (item.atSec === undefined) {
        return undefined;
    }
    const index = item.evidence?.transcriptLine;
    const matches = lines
        .occurrences({ heard: item.heard, fromSec: item.atSec, toSec: item.atSec })
        .filter((row) => typeof index !== "number" || row.index === index);
    if (!matches.length) {
        return undefined;
    }
    const spans = matches.flatMap((row) => lines.span(row.index) ?? []);
    if (!spans.length) {
        return undefined;
    }
    const line = { fromSec: Math.min(...spans.map((s) => s.fromSec)), toSec: Math.max(...spans.map((s) => s.toSec)) };
    // Two equal words with no more precise anchor require the full interval.
    const clip = matches.length === 1 ? lines.clip(matches[0]!) : undefined;
    return {
        line,
        clip: clip ? { fromSec: Math.max(line.fromSec, clip.fromSec), toSec: Math.min(line.toSec, clip.toSec) } : line,
    };
}

/** Builds the independent packet from the same planned record ordinary review consumes. */
export function prepareReview({
    record,
    sourceRevision,
    entries,
}: {
    record: MeetingRecord;
    sourceRevision: string;
    entries?: readonly TranscriptEntry[];
}): { packet: BlindReviewPacket; sealed: SealedMeetingReview } {
    const items = new Map(record.items.map((item) => [item.id, item]));
    const byTarget = new Map<string, SealedTarget>();
    const lines = entries ? linesOf(entries) : undefined;
    const playbackEnd = lines?.entries.reduce((end, _, index) => Math.max(end, lines.end(index) ?? 0), 0);
    const questions = record.items.filter((item): item is QuestionItem => item.kind === "question");
    for (const question of questions) {
        if (question.status !== "suggested") {
            continue;
        }

        for (const id of new Set(question.decides)) {
            const item = items.get(id);
            if (item?.status !== "suggested" || item.decision || item.kind === "question") {
                continue;
            }

            const known = byTarget.get(id);
            if (known) {
                known.questionIds.push(question.id);
                continue;
            }

            const scope = reviewTargetBounds(item, question);
            if (!scope) {
                continue;
            }

            // The question's clip plays its first term. Every other term target is placed where its word is said.
            const occurrence = question.decides[0] === id ? question.clip : undefined;
            const timedWord =
                item.kind === "term" &&
                occurrence &&
                item.atSec === question.fromSec &&
                occurrence.fromSec >= question.fromSec &&
                occurrence.toSec > occurrence.fromSec;
            const located = item.kind === "term" && lines ? termPassage(item, lines) : undefined;
            const { fromSec, toSec } = timedWord ? occurrence : (located?.clip ?? scope);
            const context = located?.line ?? { fromSec, toSec };
            const contextTo = Math.min(playbackEnd ?? context.toSec + 2, context.toSec + 2);
            const about = item.kind === "speaker-range" ? "speaker" : item.kind === "term" ? "term" : "text";
            const target: SealedTarget["target"] = {
                targetId: id,
                about,
                fromSec,
                toSec,
                ...(toSec > fromSec ? { representative: { fromSec, toSec } } : {}),
                ...(lines && contextTo >= toSec
                    ? { context: { fromSec: Math.max(0, context.fromSec - 2), toSec: contextTo } }
                    : {}),
            };
            const preference =
                item.kind === "speaker-range" ? item.speaker : item.kind === "term" ? item.proposed : undefined;
            byTarget.set(id, { target, questionIds: [question.id], preference });
        }
    }

    const sealedTargets = [...byTarget.values()].sort(
        (a, b) =>
            a.target.fromSec - b.target.fromSec ||
            a.target.toSec - b.target.toSec ||
            a.target.targetId.localeCompare(b.target.targetId, "en", { numeric: true })
    );
    const targets = sealedTargets.map(({ target }) => target);
    // The receipt binds public evidence addresses and the caller's frozen input revision. It never hashes preferences
    // into the public packet, where a reviewer could test a small set of possible names against the hash.
    const packetId = sha256Json({ revision: 1, meeting: record.id, sourceRevision, targets });
    return {
        packet: structuredClone({ packetId, sourceRevision, targets }),
        sealed: {
            [reconcile]: (submission) => reconcileObservations({ packetId, sourceRevision, sealedTargets, submission }),
        },
    };
}

export { prepareReview as prepareMeetingReview };

/** Record a disagreement against only the reviewed suggestion. The reviewer supplies no
 * authoritative name, transcript edit, learned voice, or permanently accepted split. */
export function applyReviewHolds(
    draft: MeetingRecord,
    packet: BlindReviewPacket,
    review: Extract<BlindReviewReconciliation, { status: "reconciled" }>
): string[] {
    const targets = new Map(packet.targets.map((target) => [target.targetId, target]));
    const items = new Map(draft.items.map((item) => [item.id, item]));
    const notices: string[] = [];
    for (const observation of review.observations) {
        if (observation.disposition === "agrees") {
            continue;
        }
        const target = targets.get(observation.targetId)!;
        const item = items.get(target.targetId);
        const timing = formatClock(target.fromSec) + " to " + formatClock(target.toSec);
        const message = `Independent review ${observation.disposition} at ${timing} for ${observation.questionIds.join(", ")}.`;
        const multiple = observation.answer.kind === "both";
        if (
            item?.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            item.decision ||
            observation.answer.kind === "unclear"
        ) {
            notices.push(message);
            continue;
        }
        const prompt = multiple
            ? "The reviewer heard several voices. Who spoke, and did they overlap or take turns?"
            : "The reviewer disputed this speaker. Who do you hear?";
        notices.push(`${message} ${prompt}`);
        item.evidence = {
            ...item.evidence,
            reviewOnly: true,
            listen: true,
            attributionGuard: "review-only",
            cleanWindow: false,
            independentReview: multiple ? "multiple" : "disputed",
        };
        for (const id of observation.questionIds) {
            const question = items.get(id);
            if (question?.kind !== "question" || question.status !== "suggested" || question.decision) {
                continue;
            }
            question.question = prompt;
            delete question.signature;
            // Do not suggest a single voice to peer passages based on a disputed sample.
            const previous = reviewEvidenceOf(question);
            if (previous?.voice) {
                delete previous.voice;
            }
            question.evidence = {
                ...question.evidence,
                reviewOnly: true,
                cleanWindow: false,
                ...(previous && { review: previous }),
            };
            delete question.evidence.offerRelated;
        }
    }
    return notices;
}

/** Independent evidence is advisory. This operation cannot apply a decision or enroll a voice. */
export function reconcileBlindReview(sealed: SealedMeetingReview, submission: unknown): BlindReviewReconciliation {
    return sealed[reconcile](submission);
}
