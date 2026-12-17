import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { NewItem } from "../../new-item";
import { speakingStateFor } from "../../speaker-eligibility";
import type { LineSpeakers } from "../../speaker-evidence";
import { type AttributionContext, GuardedAttribution, type SpeakerProposal } from "./AttributionPolicy";
import { guardedSpeakerReview, guardSpeakerAttribution } from "./attribution";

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

    override lines(item: SpeakerProposal, speakers: LineSpeakers) {
        return speakers.linesFor(item.fromSec === item.toSec ? item : { ...item, evidence: undefined });
    }

    override continues(
        item: SpeakerProposal,
        previous: LineEvidence,
        current: LineEvidence,
        context: AttributionContext
    ) {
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
            return [guardedSpeakerReview(judged), judged.evidence?.indicatorSupport === true].join("/");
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
        const { speakers, labels } = context;
        const lines = this.lines(item, speakers);
        const { indicatorSupport, ...evidence } = item.evidence ?? {};
        // A previous positive is neither independent nor current. Rebuild it on every plan.
        const candidate = indicatorSupport
            ? { ...item, evidence: { ...evidence, reviewOnly: true, listen: true } }
            : item;
        const held = guardSpeakerAttribution(candidate, speakers, labels, lines);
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
