import { sha256Json } from "@genesiscz/utils/hash";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import { commitmentAt, type RangeItem, rangeLines } from "../../questions";
import { persistent } from "../evidence/RecordingSupport";
import { FocusedReview } from "./FocusedReview";
import { reviewTargetVersion, voiceReviewScope } from "./RecurringReview";
import type { ReviewRequest } from "./ReviewPolicy";

const hintSchema = z.object({
    scope: z.string(),
    version: z.string(),
    rows: z.array(z.object({ index: z.number().int().nonnegative(), percent: z.number().int().min(1).max(65) })),
});

function scopeOf(record: MeetingRecord, transcript: TranscriptEntry[]) {
    return sha256Json([voiceReviewScope(record), transcript.map((t) => [t.speaker, t.startSec, t.endSec, t.text])]);
}

function eligible(item: RangeItem) {
    const evidence = item.evidence;
    return (
        item.status === "suggested" &&
        !item.speaker &&
        !item.decision &&
        !item.rules.includes(MeetingRule.User) &&
        !item.rules.includes(MeetingRule.Agent) &&
        !item.voices &&
        !item.segments &&
        evidence?.recordingClip &&
        !evidence.independentReview &&
        !evidence.labelConflict &&
        !evidence.channelConflict &&
        evidence.strangerStretch === undefined &&
        evidence.exclusionStretch === undefined &&
        !evidence.sharedCallUnknown
    );
}

/** Never supplies a name. The display can only repeat the exact source label on the same line. */
export function repeatedLabelScores(record: MeetingRecord, transcript: TranscriptEntry[]) {
    const scores = new Map<number, { id: string; confidence: number }>();
    let scope: string | undefined;
    for (const item of record.items) {
        if (item.kind !== "speaker-range" || !item.evidence?.repeatedLabel || !eligible(item)) {
            continue;
        }
        const parsed = hintSchema.safeParse(item.evidence.repeatedLabel);
        scope ??= scopeOf(record, transcript);
        if (!parsed.success || parsed.data.scope !== scope || parsed.data.version !== reviewTargetVersion(item)) {
            continue;
        }
        for (const row of parsed.data.rows) {
            if (transcript[row.index]?.speaker === item.label) {
                scores.set(row.index, { id: item.id, confidence: row.percent / 100 });
            }
        }
    }
    return scores;
}

/** A recurring source label on a shared microphone is a clue only when the
 * source also distinguishes a different voice on that same input. Attach an
 * optional reading after scheduling. It has no speaker field to apply or learn. */
export class RepeatedLabelReview extends FocusedReview {
    override schedule(request: ReviewRequest) {
        const report = super.schedule(request);
        const { context, taken } = request;
        const { recording, speakers } = context;
        if (
            !recording ||
            !speakers ||
            recording.record.join ||
            recording.record.recordedBy ||
            recording.record.speakers.assignments?.length
        ) {
            return report;
        }
        const indexed = new Map(Array.from(speakers.observations(), (line) => [line.index, line]));
        const captions = new Map(
            recording.speakerCues?.filter((cue) => cue.bounded).map((cue) => [cue.index, cue.person])
        );
        const groups = Map.groupBy(
            Array.from(recording.heard.values()).filter((h) => {
                const line = indexed.get(h.index);
                const seat = speakers.eligibility.get(h.index);
                return (
                    h.verified &&
                    h.group &&
                    h.kind === "single" &&
                    h.side === "mic" &&
                    h.samples >= 16000 &&
                    (h.opposite === "clear" || h.opposite === "edge") &&
                    line &&
                    !line.tie &&
                    !line.liveName &&
                    line.startSec === h.fromSec &&
                    line.endSec === h.toSec &&
                    (line.echoOfCall ?? 1) <= 0.1 &&
                    (line.echo ?? 0) < 0.5 &&
                    (line.energyMicRaw ?? 0) >= 0.8 &&
                    (line.energyMic ?? 0) >= 0.8 &&
                    seat?.channel.strong &&
                    seat.channel.side === "mic" &&
                    seat.choices.length > 1
                );
            }),
            (h) => h.group
        );
        const winners = [];
        for (const rows of groups.values()) {
            rows.sort((a, b) => a.fromSec - b.fromSec);
            let through = -Infinity;
            const separate = rows.filter((h, i) => {
                const previousEnd = through;
                through = Math.max(through, h.toSec);
                return previousEnd <= h.fromSec && (i + 1 === rows.length || h.toSec <= rows[i + 1]!.fromSec);
            });
            const labels = Map.groupBy(separate, (h) => indexed.get(h.index)!.label);
            for (const [label, matches] of labels) {
                if (
                    matches.length > separate.length / 2 &&
                    persistent(matches) &&
                    !speakers.isRoomDevice(label) &&
                    matches.every((h) => speakers.eligibility.get(h.index)?.choices.includes(label))
                ) {
                    winners.push({ label, matches, total: separate.length });
                }
            }
        }
        const hints = new Map<number, number>();
        for (const { label, matches, total } of winners) {
            // Omit the line itself. The score is a discounted label frequency, never a probability of identity.
            const share = (matches.length - 1) / (total - 1);
            if (share < 0.8 || matches.length < 9 || !winners.some((other) => !sameName(other.label, label))) {
                continue;
            }
            for (const h of matches) {
                const line = indexed.get(h.index)!;
                const caption = captions.get(h.index);
                const first = matches[0] === h ? matches[1]! : matches[0]!;
                const last = matches.at(-1) === h ? matches.at(-2)! : matches.at(-1)!;
                if (
                    (caption && !sameName(caption, label)) ||
                    (line.voice?.person && !sameName(line.voice.person, label)) ||
                    Object.keys(line.speaking).some((name) => line.speaking[name]! > 0 && !sameName(name, label)) ||
                    last.toSec - first.fromSec < 60
                ) {
                    continue;
                }
                hints.set(h.index, Math.round(65 * share));
            }
        }
        if (!hints.size) {
            return report;
        }
        const scope = scopeOf(recording.record, context.transcript);
        for (const target of taken) {
            if (target.kind !== "speaker-range" || !eligible(target) || !target.evidence) {
                continue;
            }
            const rows = rangeLines(context, target).flatMap((line) => {
                const percent = hints.get(line.index);
                return percent && !commitmentAt(line, context) ? [{ index: line.index, percent }] : [];
            });
            if (rows.length) {
                target.evidence.repeatedLabel = { scope, version: reviewTargetVersion(target), rows };
            }
        }
        return report;
    }
}
