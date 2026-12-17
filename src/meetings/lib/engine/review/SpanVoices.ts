import { sha256Json } from "@genesiscz/utils/hash";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { importanceOf } from "@genesiscz/utils/transcribe/importance";
import {
    commitmentAt,
    type QuestionContext,
    type RangeItem,
    type ReviewQuestionEvidence,
    rangeLines,
} from "../../questions";
import { reviewTargetVersion, voiceReviewScope } from "./RecurringReview";
import type { ReviewRequest } from "./ReviewPolicy";

type Voice = NonNullable<ReviewQuestionEvidence["voice"]>;
type Clip = Voice["related"][number] & { group: string; side: Voice["side"]; material: boolean };
type Source = { line: ReturnType<typeof rangeLines>[number]; target: RangeItem };

/** Index clean passages within broad proposals on one physical input. The saved proposal remains a single
 * range, and a related reading always addresses one line, never every line in that range. */
export class SpanVoices {
    private readonly clips = new Map<number, Clip>();
    private readonly peers = new Map<string, Clip[]>();
    private readonly used = new Set<string>();
    private readonly scope?: string;
    constructor({ context, taken }: ReviewRequest) {
        const { recording, speakers } = context;
        if (!recording || !speakers) {
            return;
        }
        this.scope = voiceReviewScope(recording.record);
        const blocked = new Set<number>();
        for (const target of taken) {
            if (target.kind !== "speaker-range" || target.status === "rejected") {
                continue;
            }
            const lines = rangeLines(context, target);
            if (!eligible(target)) {
                for (const { index } of lines) {
                    blocked.add(index);
                }
                continue;
            }
            const version = reviewTargetVersion(target);
            for (const line of lines) {
                if (this.clips.has(line.index)) {
                    blocked.add(line.index);
                    continue;
                }
                const clip = observe(context, { line, target }, version);
                if (clip) {
                    this.clips.set(line.index, clip);
                }
            }
        }
        for (const index of blocked) {
            this.clips.delete(index);
        }
        for (const [group, clips] of Map.groupBy(this.clips.values(), (clip) => clip.group)) {
            clips.sort((a, b) => a.fromSec - b.fromSec);
            const separate = clips.filter(
                (clip, index) =>
                    (index === 0 || clips[index - 1]!.toSec <= clip.fromSec) &&
                    (index + 1 === clips.length || clips[index + 1]!.fromSec >= clip.toSec)
            );
            if (separate.length >= 3) {
                this.peers.set(group, separate);
            }
        }
    }

    representatives(available: Source[], benefit: (source: Source) => number) {
        const best = new Map<string, Source>();
        for (const entry of available) {
            const clip = this.clips.get(entry.line.index);
            if (!clip || this.used.has(clip.group) || !this.peers.get(clip.group)?.includes(clip)) {
                continue;
            }
            const prior = best.get(clip.group);
            if (!prior || benefit(entry) > benefit(prior)) {
                best.set(clip.group, entry);
            }
        }
        return [...best]
            .sort(([a], [b]) => this.peers.get(b)!.length - this.peers.get(a)!.length)
            .map(([, row]) => row);
    }

    voice(index: number, choices: readonly string[], context: QuestionContext): Voice | undefined {
        const clip = this.clips.get(index);
        const rows = clip && this.peers.get(clip.group);
        const allowed = context.speakers?.eligibility.get(index)?.choices;
        if (
            !this.scope ||
            !clip ||
            this.used.has(clip.group) ||
            !rows?.includes(clip) ||
            choices.length < 2 ||
            !choices.every((p) => allowed?.includes(p))
        ) {
            return;
        }
        const related = rows
            .filter((other) => other !== clip && !other.material)
            .map(({ index, fromSec, toSec, targetId, version }) => ({ index, fromSec, toSec, targetId, version }));
        return related.length ? { scope: this.scope, group: clip.group, side: clip.side, related } : undefined;
    }

    mark(voice: Voice) {
        this.used.add(voice.group);
    }
}

function eligible(target: RangeItem) {
    const evidence = target.evidence;
    return (
        target.fromSec < target.toSec &&
        !target.speaker &&
        !target.decision &&
        target.status === "suggested" &&
        evidence?.recordingClip &&
        !target.voices &&
        !target.segments &&
        evidence.callActivity !== "stale" &&
        evidence.callActivity !== "disputed" &&
        !evidence.channelConflict &&
        !evidence.labelConflict &&
        evidence.strangerStretch === undefined &&
        evidence.exclusionStretch === undefined &&
        !target.rules.includes(MeetingRule.User) &&
        !target.rules.includes(MeetingRule.Agent)
    );
}

function observe(context: QuestionContext, { target, line }: Source, version: string): Clip | undefined {
    const { recording, speakers } = context;
    const heard = recording?.heard.get(line.index);
    const seat = speakers?.eligibility.get(line.index);
    if (
        !speakers ||
        !heard?.verified ||
        (heard.side === "call" && speakers.assessment.ignored.has(line.index)) ||
        heard.kind !== "single" ||
        !heard.group ||
        heard.samples < 16000 ||
        heard.fromSec !== line.startSec ||
        heard.toSec !== line.endSec ||
        line.endSec - line.startSec > 15 ||
        !seat?.channel.strong ||
        seat.channel.side !== heard.side ||
        seat.choices.length < 2 ||
        importanceOf(line.text).fillersOnly
    ) {
        return;
    }
    const group = sha256Json([
        heard.group,
        heard.side,
        speakers.key(line.index),
        target.label,
        target.evidence?.reason,
        target.candidates,
    ]);
    return {
        group,
        side: heard.side,
        index: line.index,
        targetId: target.id,
        version,
        material: commitmentAt(line.text, context),
        fromSec: line.startSec,
        toSec: line.endSec,
    };
}
