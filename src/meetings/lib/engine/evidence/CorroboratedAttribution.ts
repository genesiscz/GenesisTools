import { sha256Json } from "@genesiscz/utils/hash";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { echoChangesSide } from "../../energy";
import type { NewItem } from "../../new-item";
import { speakingStateFor } from "../../speaker-eligibility";
import type { LineSpeakers } from "../../speaker-evidence";
import { heardVoiceOf } from "../learning/heard-voice";
import {
    type AttributionContext,
    type ContinuationRequest,
    GuardedAttribution,
    type SpeakerProposal,
} from "./AttributionPolicy";
import { guardedSpeakerReview, guardSpeakerAttribution } from "./attribution";
import { CallActivity } from "./CallActivity";
import { SpeakerAgreement } from "./SpeakerAgreement";

/** A platform label and its activity are one observation. Require a second, physical observation
 * of the call side and a unique eligible account. No amount of elimination alone names a line.
 */
function corroborates(item: SpeakerProposal, line: LineEvidence, { speakers, labels }: AttributionContext) {
    const who = item.speaker;
    const eligible = speakers.eligibility.get(line.index);
    const label = labels?.get(line.index);
    const speaking = speakingStateFor({ ...line, ignoredIndicator: speakers.assessment.ignored.has(line.index) });
    return Boolean(
        who &&
            eligible?.channel.side === "call" &&
            eligible.channel.strong &&
            eligible.channel.source === "both" &&
            eligible.choices.length === 1 &&
            sameName(eligible.choices[0]!, who) &&
            speaking.kind === "speaking" &&
            speaking.names.length === 1 &&
            sameName(speaking.names[0]!, who) &&
            line.liveName &&
            sameName(line.liveName, who) &&
            !line.tie &&
            !speakers.isRoomDevice(who) &&
            (!line.voice?.person || sameName(line.voice.person, who)) &&
            label?.reason !== "not-the-seat-person" &&
            (!label?.person || sameName(label.person, who))
    );
}

/** Evaluate complete spans before merging. A first-line pointer on a stretch is not the stretch. */
export class CorroboratedAttribution extends GuardedAttribution {
    override readonly addressParts = true;
    override readonly agreement = new SpeakerAgreement();
    constructor(readonly activity: typeof CallActivity = CallActivity) {
        super();
    }

    override lines(item: SpeakerProposal, speakers: LineSpeakers) {
        return speakers.linesFor(item.fromSec === item.toSec ? item : { ...item, evidence: undefined });
    }

    override continues({ item, previous, current, context }: ContinuationRequest) {
        if (!item.speaker) {
            return true;
        }
        const verdict = (line: LineEvidence) => {
            const point = {
                ...item,
                fromSec: line.startSec,
                toSec: line.startSec,
                evidence: { ...item.evidence, transcriptLine: line.index },
            };
            const judged = this.judge(point, context);
            return [
                guardedSpeakerReview(judged),
                judged.evidence?.indicatorSupport === true,
                judged.evidence?.recordingSupport,
            ].join("/");
        };
        return verdict(previous) === verdict(current);
    }

    override judge(item: NewItem, context: AttributionContext): NewItem {
        if (
            item.kind !== "speaker-range" ||
            item.status !== "suggested" ||
            item.decision ||
            item.rules.includes(MeetingRule.Agent) ||
            item.rules.includes(MeetingRule.User)
        ) {
            return item;
        }
        const { speakers, heard } = context;
        const lines = this.lines(item, speakers);
        const row = lines.length === 1 && item.fromSec === item.toSec ? lines[0] : undefined;
        const clip = row && heard?.get(row.index);
        const voice = clip && heardVoiceOf(clip);
        const { heardVoice: earlier, ...kept } = item.evidence ?? {};
        if (voice) {
            item = { ...item, evidence: { ...kept, heardVoice: voice } };
        } else if (earlier !== undefined) {
            // An earlier pass heard this voice. An answer must not teach a group that this pass did not find again.
            item = { ...item, evidence: kept };
        }

        const { recordingClip: previous, ...facts } = item.evidence ?? {};
        if (item.rules.includes(MeetingRule.VoiceEmbedding)) {
            facts.cleanWindow = clip?.cleanWindow ?? false;
            item = { ...item, evidence: facts };
        }
        if (
            row &&
            clip?.verified &&
            clip.kind === "single" &&
            clip.fromSec === row.startSec &&
            clip.toSec === row.endSec
        ) {
            item = {
                ...item,
                evidence: { ...facts, recordingClip: sha256Json([clip.group, clip.digest, speakers.key(row.index)]) },
            };
        } else if (
            !item.speaker &&
            heard &&
            lines.length > 1 &&
            lines.some((line) => {
                const h = heard.get(line.index);
                return h?.verified && h.kind === "single" && h.group;
            })
        ) {
            const observations = lines.map((line) => {
                const h = heard.get(line.index);
                return [
                    line.index,
                    line.startSec,
                    line.endSec,
                    line.text,
                    speakers.key(line.index),
                    h?.group,
                    h?.side,
                    h?.kind,
                    h?.digest,
                    h?.verified,
                ];
            });
            item = { ...item, evidence: { ...facts, recordingClip: sha256Json(observations) } };
        } else if (previous !== undefined) {
            item = { ...item, evidence: facts };
        }
        return this.check(item, context, lines);
    }

    private check(item: SpeakerProposal, context: AttributionContext, lines: LineEvidence[]) {
        const { speakers, labels } = context;
        const { indicatorSupport, recordingSupport: priorGroup, ...evidence } = item.evidence ?? {};
        // A playback estimate can erase a short response on the other channel. A speaker indicator
        // does not resolve that disagreement when the other input also contains speech.
        if (
            lines.some((line) => {
                const turn = context.heard?.get(line.index);
                return turn?.opposite === "speech" && echoChangesSide(line);
            })
        ) {
            return guardSpeakerAttribution(
                {
                    ...item,
                    evidence: { ...evidence, reviewOnly: true, attributionGuard: "review-only", channelConflict: true },
                },
                speakers,
                labels,
                lines
            );
        }
        if (evidence.callActivity === "possible-input") {
            const current =
                lines.length > 0 &&
                lines.every((line) => {
                    const next = context.activity?.evaluate(line);
                    return next?.activity === "possible-input" && next.speaker === item.speaker;
                });
            return guardSpeakerAttribution(
                {
                    ...item,
                    speaker: current ? item.speaker : undefined,
                    evidence: {
                        ...evidence,
                        listen: true,
                        reviewOnly: true,
                        attributionGuard: "review-only",
                        cleanWindow: false,
                    },
                },
                speakers,
                labels,
                lines
            );
        }
        // The activity is read again without the pass's finding, so the finding's echo is applied here: a saved
        // positive must not return to automatic support on a line that now hears the call's own words.
        const evaluate = (line: LineEvidence) =>
            context.activity?.evaluate(
                line,
                context.findings?.get(line.index)?.echo ? { echo: true, rules: [], confidence: 0 } : undefined
            );
        // A previous positive is neither independent nor current. Rebuild it on every plan.
        if (
            (evidence.callActivity === "paired" ||
                evidence.callActivity === "recurring" ||
                evidence.callActivity === "declared-input") &&
            !evidence.channelConflict &&
            !evidence.labelConflict &&
            lines.length &&
            lines.every((line) => {
                const current = evaluate(line);
                const label = labels?.get(line.index);
                return (
                    current !== undefined &&
                    current.activity === evidence.callActivity &&
                    current.speaker === item.speaker &&
                    label?.reason !== "not-the-seat-person" &&
                    (!label?.person || sameName(label.person, item.speaker!))
                );
            })
        ) {
            const { attributionGuard: _guard, ...fresh } = evidence;
            return { ...item, evidence: { ...fresh, reviewOnly: false, listen: false } };
        }
        if (
            evidence.callActivity === "paired" ||
            evidence.callActivity === "recurring" ||
            evidence.callActivity === "declared-input" ||
            (evidence.callActivity === "current" &&
                (!lines.length ||
                    !lines.every((line) => {
                        const current = evaluate(line);
                        return current?.activity === "current" && current.speaker === item.speaker;
                    })))
        ) {
            return guardSpeakerAttribution(
                { ...item, evidence: { ...evidence, reviewOnly: true, listen: true, attributionGuard: "review-only" } },
                speakers,
                labels,
                lines
            );
        }
        const candidate = indicatorSupport
            ? { ...item, evidence: { ...evidence, reviewOnly: true, listen: true } }
            : item;
        const conflict = lines.some((line) => {
            const measured = context.heard?.get(line.index);
            return measured?.kind === "multiple" || measured?.kind === "overlap" || measured?.kind === "echo";
        });
        if (conflict) {
            return guardSpeakerAttribution(
                { ...candidate, evidence: { ...evidence, reviewOnly: true, attributionGuard: "review-only" } },
                speakers,
                labels,
                lines
            );
        }
        const held = guardSpeakerAttribution(
            priorGroup
                ? {
                      ...candidate,
                      evidence: { ...evidence, reviewOnly: true, attributionGuard: "insufficient-support" },
                  }
                : candidate,
            speakers,
            labels,
            lines
        );
        const person = item.speaker;
        const proof = lines.length ? context.support?.get(lines[0]!.index) : undefined;
        if (
            person &&
            proof &&
            held.evidence?.attributionGuard === "insufficient-support" &&
            !evidence.channelConflict &&
            !evidence.labelConflict &&
            sameName(proof.person, person) &&
            item.rules.includes(MeetingRule.Channel) &&
            item.rules.includes(MeetingRule.Energy) &&
            lines.every((line) => {
                const label = labels?.get(line.index);
                const choices = speakers.eligibility.get(line.index)?.choices;
                const current = context.support?.get(line.index);
                // A range carries one mean confidence. A stronger neighbor never lifts a line over its own gate.
                const confidence = Math.min(item.confidence ?? 0, context.findings?.get(line.index)?.confidence ?? 1);
                return (
                    confidence >= (current?.basis === "continuation" ? 0.8 : 0.9) &&
                    choices?.length === 1 &&
                    sameName(choices[0]!, person) &&
                    label?.reason !== "not-the-seat-person" &&
                    (!label?.person || sameName(label.person, person)) &&
                    (!line.voice?.person || sameName(line.voice.person, person)) &&
                    current?.observation.group === proof.observation.group
                );
            })
        ) {
            const { attributionGuard: _guard, ...rest } = evidence;
            return {
                ...item,
                evidence: { ...rest, reviewOnly: false, listen: false, recordingSupport: proof.observation.group },
            };
        }
        if (
            !guardedSpeakerReview(held) ||
            !item.rules.includes(MeetingRule.Attendance) ||
            !(item.rules.includes(MeetingRule.Muted) || evidence.reason === "roster-elimination") ||
            evidence.channelConflict ||
            evidence.labelConflict ||
            evidence.strangerStretch !== undefined ||
            evidence.reason === "exclusion" ||
            !lines.length ||
            !lines.every((line) => corroborates(item, line, context))
        ) {
            return held;
        }
        const { attributionGuard: _guard, ...rest } = evidence;
        return { ...item, evidence: { ...rest, reviewOnly: false, listen: false, indicatorSupport: true } };
    }
}
