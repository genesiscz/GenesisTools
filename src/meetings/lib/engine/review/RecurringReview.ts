import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { type QuestionContext, type ReviewQuestionEvidence, rangeLines, reviewEvidenceOf } from "../../questions";
import { speakerScoresOf } from "../../speaker-scores";
import type { ReviewQueueEntry } from "./material-questions";

/** A disputed or stale call activity withdraws a passage from related-voice offers. */
export function activityHolds(evidence: MeetingItem["evidence"]): boolean {
    return evidence?.callActivity !== "stale" && evidence?.callActivity !== "disputed";
}

/** A confidence-only refresh does not create independent evidence or justify another interruption. */
export function reviewTargetVersion(item: MeetingItem): string {
    const address = [
        "fromSec" in item ? [item.fromSec, item.toSec] : "atSec" in item ? item.atSec : null,
        item.evidence?.endSec,
        item.evidence?.transcriptLine,
        item.evidence?.sourceRevision,
        item.evidence?.trackId,
        ...(item.evidence?.recordingClip || item.evidence?.channelConflict || item.evidence?.labelConflict
            ? [item.evidence?.recordingClip, item.evidence?.channelConflict, item.evidence?.labelConflict]
            : []),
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

/** Identity belongs to this meeting, input assignment and attendance only. */
export function voiceReviewScope(record: MeetingRecord) {
    return sha256Json([
        record.id,
        record.sources,
        record.audio,
        record.recordedBy,
        record.seats,
        record.participants,
        record.attendance,
        record.speakers,
        record.join,
    ]);
}

type Voice = NonNullable<ReviewQuestionEvidence["voice"]>;
type Member = Voice["related"][number] & {
    key: string;
    side: Voice["side"];
    seconds: number;
    row: ReviewQueueEntry;
};

/** One ordinary listen can help rank related guesses. Each commitment and each disputed
 * range still needs its own answer. A clip must be safe to play in full. */
export class RecurringReview {
    constructor(
        private readonly context: QuestionContext,
        private readonly items: ReadonlyMap<string, MeetingItem>
    ) {}

    private member(row: ReviewQueueEntry): Member | undefined {
        const { question, targets, evidence } = row;
        const { recording, speakers } = this.context;
        if (!recording || !speakers || targets.size !== 1 || question.about !== "speaker" || !question.choices.length) {
            return;
        }
        const target = this.items.get(question.decides[0]!);
        if (
            target?.kind !== "speaker-range" ||
            !target.evidence?.recordingClip ||
            target.fromSec !== target.toSec ||
            target.voices ||
            target.segments ||
            target.evidence.labelConflict ||
            target.evidence.channelConflict ||
            target.evidence.strangerStretch !== undefined ||
            target.evidence.exclusionStretch !== undefined ||
            target.rules.includes(MeetingRule.User) ||
            target.rules.includes(MeetingRule.Agent)
        ) {
            return;
        }
        const [line, second] = rangeLines(this.context, target);
        if (!line || second || line.endSec <= line.startSec || line.endSec - line.startSec > 15) {
            return;
        }
        const input = recording.heard.get(line.index);
        const eligibility = speakers.eligibility.get(line.index);
        if (
            !input?.verified ||
            !input.group ||
            input.kind !== "single" ||
            input.samples < 16000 ||
            input.fromSec !== line.startSec ||
            input.toSec !== line.endSec ||
            !eligibility?.channel.strong ||
            eligibility.channel.side !== input.side ||
            !question.choices.every((name) => eligibility.choices.includes(name))
        ) {
            return;
        }
        // No common voice is inferred merely from a common roster or provider label.
        const key = sha256Json([
            input.group,
            input.side,
            speakers.key(line.index),
            target.label,
            target.speaker,
            target.evidence.reason,
            target.evidence.reviewOnly,
            [...question.choices].sort(),
        ]);
        const seconds = input.samples / 16000;
        const address = { fromSec: line.startSec, toSec: line.endSec };
        question.clip = address;
        evidence.representative = address;
        return {
            key,
            row,
            seconds,
            side: input.side,
            ...address,
            targetId: target.id,
            index: line.index,
            version: reviewTargetVersion(target),
        };
    }

    /** Return the individually versioned peers for which this pass has a better listening example. */
    arrange(queue: ReviewQueueEntry[]) {
        const indirect = new Map<ReviewQueueEntry, ReviewQueueEntry>();
        if (!this.context.recording) {
            return indirect;
        }
        const scope = voiceReviewScope(this.context.recording.record);
        const members = queue.flatMap((row) => this.member(row) ?? []);
        for (const [group, rows] of Map.groupBy(members, (r) => r.key)) {
            if (rows.length < 2) {
                continue;
            }
            rows.sort((a, b) => a.fromSec - b.fromSec);
            // Do not link simultaneous, nested or duplicated snippets.
            const separate = rows.filter(
                (entry, i) =>
                    (i === 0 || rows[i - 1]!.toSec <= entry.fromSec) &&
                    (i === rows.length - 1 || entry.toSec <= rows[i + 1]!.fromSec)
            );
            if (separate.length < 2) {
                continue;
            }
            const primary = separate.toSorted(
                (a, b) =>
                    Number(b.row.evidence.consequential) - Number(a.row.evidence.consequential) ||
                    Math.min(5, b.seconds) - Math.min(5, a.seconds) ||
                    a.fromSec - b.fromSec
            )[0]!;
            const peers = separate.filter((p) => p !== primary && !p.row.evidence.consequential);
            if (!peers.length) {
                continue;
            }
            for (const peer of peers) {
                indirect.set(peer.row, primary.row);
            }
            const { question, evidence } = primary.row;
            const related = peers.map(({ targetId, index, version, fromSec, toSec }) => ({
                targetId,
                index,
                version,
                fromSec,
                toSec,
            }));
            const alternate = peers.reduce((a, b) =>
                Math.abs(a.fromSec - primary.fromSec) >= Math.abs(b.fromSec - primary.fromSec) ? a : b
            );
            evidence.voice = { scope, group, side: primary.side, related };
            evidence.counterexample = {
                fromSec: alternate.fromSec,
                toSec: alternate.toSec,
                targetIds: [alternate.targetId],
            };
            question.question = `Who speaks in this clip? A name here can suggest a speaker for ${related.length} similar ${related.length === 1 ? "passage" : "passages"}. Only this clip is confirmed.`;
        }
        return indirect;
    }
}

/** The draft may change without an answer. Keep an open question about its own clip,
 * but remove a promise about other clips as soon as its evidence is stale. */
export function refreshVoiceOffers(items: MeetingItem[], record?: MeetingRecord) {
    const byId = new Map(items.map((item) => [item.id, item]));
    const versions = new Map<string, string>();
    const current = (id: string, version: string) => {
        const item = byId.get(id);
        if (item?.status !== "suggested" || item.decision) {
            return false;
        }
        if (!versions.has(id)) {
            versions.set(id, reviewTargetVersion(item));
        }
        return versions.get(id) === version;
    };
    let scope: string | undefined;
    for (const question of items) {
        if (
            question.kind !== "question" ||
            question.status !== "suggested" ||
            question.decision ||
            !question.evidence
        ) {
            continue;
        }
        const review = reviewEvidenceOf(question);
        if (!review?.voice) {
            continue;
        }
        if (record) {
            scope ??= voiceReviewScope(record);
        }
        if (
            scope === review.voice.scope &&
            Object.entries(review.parents ?? review.versions ?? {}).every(([id, version]) => current(id, version)) &&
            review.voice.related.every(
                (peer) => current(peer.targetId, peer.version) && activityHolds(byId.get(peer.targetId)?.evidence)
            )
        ) {
            continue;
        }
        delete review.voice;
        delete review.counterexample;
        question.evidence.review = review;
        question.question = "Who speaks in this passage? This answer applies only to the clip.";
    }
}

/** Rebuild proposals at read time. Undo, a reassigned input or a changed target invalidates the link.
 * The voice library, actions and confirmed transcript never read these guesses. */
export function relatedReadings(record: MeetingRecord) {
    const suggestions = new Map<number, { name: string; target: string; fromSec: number }>();
    const blocked = new Set<number>();
    let byId: Map<string, MeetingItem> | undefined;
    let scope: string | undefined;
    for (const question of record.items) {
        if (
            question.kind !== "question" ||
            question.status !== "confirmed" ||
            !question.answer ||
            !question.evidence?.offerRelated ||
            question.decides.length !== 1 ||
            (question.decision?.actor?.kind !== "listen" && question.decision?.actor?.kind !== "window") ||
            !question.choices.includes(question.answer)
        ) {
            continue;
        }
        const review = reviewEvidenceOf(question);
        const voice = review?.voice;
        scope ??= voiceReviewScope(record);
        if (!voice || voice.scope !== scope) {
            continue;
        }
        byId ??= new Map(record.items.map((item) => [item.id, item]));
        if (
            Object.entries(review?.parents ?? {}).some(([id, version]) => {
                const parent = byId!.get(id);
                return parent?.status !== "suggested" || reviewTargetVersion(parent) !== version;
            })
        ) {
            continue;
        }
        const direct = byId.get(question.decides[0]!);
        if (
            direct?.kind !== "speaker-range" ||
            direct.status !== "confirmed" ||
            direct.speaker !== question.answer ||
            direct.voices ||
            direct.segments ||
            direct.decision?.token !== question.decision.token
        ) {
            continue;
        }
        for (const peer of voice.related) {
            const item = byId.get(peer.targetId);
            if (
                item?.kind !== "speaker-range" ||
                item.status !== "suggested" ||
                item.decision ||
                item.evidence?.recordingClip === undefined ||
                !activityHolds(item.evidence) ||
                item.label !== direct.label ||
                item.fromSec > peer.fromSec ||
                item.toSec < peer.fromSec ||
                (item.fromSec !== item.toSec && (!review?.parents || item.speaker)) ||
                reviewTargetVersion(item) !== peer.version
            ) {
                continue;
            }
            const previous = suggestions.get(peer.index);
            if (previous && previous.name !== question.answer) {
                blocked.add(peer.index);
            }
            suggestions.set(peer.index, { name: question.answer, target: item.id, fromSec: peer.fromSec });
        }
    }
    for (const id of blocked) {
        suggestions.delete(id);
    }
    return suggestions;
}
