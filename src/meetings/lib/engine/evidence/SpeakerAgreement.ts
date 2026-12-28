import {
    DEFAULT_APPLY_ABOVE,
    DEFAULT_FUSION_VOICE_MARGIN,
    DEFAULT_SPEAKER_FUSION,
    type MeetingsConfig,
} from "@genesiscz/utils/meetings/config";
import { evidenceSources, FUSED_MAX, fuseConfidence } from "@genesiscz/utils/meetings/range-strength";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { NewItem } from "../../new-item";
import { anchorScores, mergeScores, ruleEvidence, speakerScoresOf } from "../../speaker-scores";

export type FusionSettings = MeetingsConfig["global"]["speakerLabels"]["fusion"];
type Options = Partial<FusionSettings> & { applyAbove?: number };

/** A voice match counts as agreement only when it led a rival by `margin`: with no rival it compared nothing. */
export function ledRival(
    match: { score?: number; next?: { score: number } } | undefined,
    margin: number
): match is { score: number } {
    return match?.score !== undefined && match.next !== undefined && match.score - match.next.score >= margin;
}

function seatLimit(item: NewItem) {
    return item.evidence?.reason === "seat-of-one" && typeof item.evidence.score === "number"
        ? item.evidence.score
        : Infinity;
}

/**
 * With a second person at the microphone (R18) the seat's one person is worth 0.7 at most on every line, as the rule
 * says for the owner's own lines: that finding takes the seat away as a proof and never adds to it.
 */
const SECOND_VOICE_SEAT_MAX = 0.7;

function secondVoiceLimit(first: NewItem, second: NewItem) {
    const seat = [first, second].some((item) => item.evidence?.reason === "seat-of-one");
    return seat && [first, second].some((item) => item.rules.includes(MeetingRule.LocalVoice))
        ? SECOND_VOICE_SEAT_MAX
        : Infinity;
}

/** Preserve the established scoring arithmetic for the release control. */
export class LegacyAgreement {
    protected score(first: NewItem, second: NewItem, _options: Options) {
        const a = first.confidence,
            b = second.confidence;
        return a === undefined || b === undefined
            ? (a ?? b)
            : Math.min(
                  FUSED_MAX,
                  seatLimit(first),
                  seatLimit(second),
                  secondVoiceLimit(first, second),
                  Math.round((1 - (1 - a) * (1 - b)) * 100) / 100
              );
    }

    protected positive(item: NewItem, options: Options) {
        return (
            item.rules.includes(MeetingRule.Voice) ||
            item.evidence?.reason === "named" ||
            !!item.evidence?.voiceSupport ||
            item.evidence?.decisionGate === "cosine and margin" ||
            activeAccount(item, options)
        );
    }

    combine(first: NewItem, second: NewItem, options: Options = {}): NewItem {
        const confidence = this.score(first, second, options);
        const evidence = { ...second.evidence, ...first.evidence };
        // A score and its rival describe one measurement: the rival never comes from the other item.
        const measured = typeof first.evidence?.score === "number" ? first : second;
        delete evidence.next;
        if (measured.evidence?.next) {
            evidence.next = measured.evidence.next;
        }
        const review = [first, second].find((item) => item.evidence?.reviewOnly === true);
        if (review) {
            const matched = [first, second].some((item) => this.positive(item, options));
            evidence.reviewOnly = !matched;
            if (!matched) {
                evidence.reason = review.evidence?.reason;
                evidence.listen = true;
            }
        }
        // Both rules' alternatives stay: one rule may score only its speaker while the other scored E3's or E4's people.
        const scores =
            first.kind === "speaker-range"
                ? mergeScores(speakerScoresOf(first), speakerScoresOf({ kind: second.kind, evidence: second.evidence }))
                : [];
        const candidateScores =
            first.kind === "speaker-range" && first.speaker && confidence !== undefined
                ? anchorScores(scores, first.speaker, confidence, ruleEvidence(second.rules))
                : scores;
        return {
            ...first,
            rules: [...new Set([...first.rules, ...second.rules])],
            ...(confidence === undefined ? {} : { confidence }),
            evidence: scores.length > 0 ? { ...evidence, candidateScores } : evidence,
        };
    }
}

/** An automatic proposal may combine only disjoint sources. A repeated level,
 * the same platform indication or a voice without a rival supplies no boost. */
export class SpeakerAgreement extends LegacyAgreement {
    protected override positive(item: NewItem, options: Options) {
        if (
            item.evidence?.reviewOnly === true ||
            (item.confidence ?? 0) < (options.applyAbove ?? DEFAULT_APPLY_ABOVE)
        ) {
            return false;
        }
        // A live-name hint alone can be carried across a change of speaker.
        return (
            (activeAccount(item, options) && item.rules.includes(MeetingRule.SpeakingIndicator)) ||
            measuredSources(item, options.voiceMargin ?? DEFAULT_FUSION_VOICE_MARGIN).includes("voice")
        );
    }

    protected override score(first: NewItem, second: NewItem, options: Options) {
        if (first.kind !== "speaker-range" || second.kind !== "speaker-range") {
            return super.score(first, second, options);
        }
        const { mode = DEFAULT_SPEAKER_FUSION, voiceMargin = DEFAULT_FUSION_VOICE_MARGIN } = options;
        const a = first.confidence,
            b = second.confidence;
        if (a === undefined || b === undefined) {
            return a ?? b;
        }
        const left = measuredSources(first, voiceMargin);
        const right = measuredSources(second, voiceMargin);
        const independent =
            mode === "independent" && left.length && right.length && right.every((source) => !left.includes(source));
        const score = independent ? fuseConfidence([a, b]) : Math.max(a, b);
        return Math.min(score, FUSED_MAX, seatLimit(first), seatLimit(second), secondVoiceLimit(first, second));
    }
}

function activeAccount(item: NewItem, options: Options) {
    return (
        item.evidence?.reviewOnly !== true &&
        item.confidence !== undefined &&
        item.confidence >= (options.applyAbove ?? DEFAULT_APPLY_ABOVE) &&
        (item.rules.includes(MeetingRule.SpeakingIndicator) || item.rules.includes(MeetingRule.LiveName))
    );
}

function measuredSources(item: NewItem, margin: number) {
    const next = item.evidence?.next;
    const score = item.evidence?.score;
    const led =
        typeof score === "number" &&
        next &&
        typeof next === "object" &&
        "score" in next &&
        typeof next.score === "number" &&
        ledRival({ score, next: { score: next.score } }, margin);
    return evidenceSources(item).filter((source) => source !== "voice" || led);
}
