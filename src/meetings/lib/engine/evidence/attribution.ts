import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { LINE_AT_TOLERANCE_SEC } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { NewItem } from "../../new-item";
import { seatSupportsName, speakingStateFor } from "../../speaker-eligibility";
import type { LineSpeakers } from "../../speaker-evidence";
import type { LineLabel } from "../../speaker-labels/types";
import { anchorScores, needsSpeakerReview, speakerScoresOf } from "../../speaker-scores";

export type AttributionMode = "legacy" | "guarded";

/** It takes a strict lead over an actual measured rival, even when the configurable margin is zero. */
export function hasMeasuredLead(score: unknown, rival: unknown): boolean {
    return (
        typeof score === "number" &&
        typeof rival === "number" &&
        Number.isFinite(score) &&
        Number.isFinite(rival) &&
        score > rival
    );
}

/** A persisted pending range that should only offer a candidate. Human decisions supersede this restriction. */
export function guardedSpeakerReview(item: Pick<MeetingItem, "kind" | "status" | "evidence">): boolean {
    const guard = item.evidence?.attributionGuard;
    return (
        item.kind === "speaker-range" &&
        item.status === "suggested" &&
        item.evidence?.reviewOnly === true &&
        (guard === "insufficient-support" || guard === "review-only")
    );
}

/** Views that present the item itself can retain the candidate without calling it the line's speaker. */
export function speakerReviewCandidate(item: MeetingItem): MeetingItem {
    if (item.kind !== "speaker-range" || !item.speaker || !guardedSpeakerReview(item)) {
        return item;
    }

    const { speaker, ...rest } = item;
    return {
        ...rest,
        candidates: [speaker, ...(item.candidates ?? []).filter((name) => !sameName(name, speaker))],
    };
}

type SpeakerProposal = Extract<NewItem, { kind: "speaker-range" }>;
const CHANNEL_OR_SEAT = [MeetingRule.Channel, MeetingRule.Energy, MeetingRule.Attendance];
const INDICATOR = [MeetingRule.SpeakingIndicator, MeetingRule.LiveName];
const VOICE = [MeetingRule.Voice, MeetingRule.VoiceEmbedding];
const GUARDED_RULES = [...CHANNEL_OR_SEAT, ...INDICATOR, ...VOICE];

function supportedAt({
    person,
    rules,
    line,
    speakers,
    label,
}: {
    person: string;
    rules: SpeakerProposal["rules"];
    line: LineEvidence;
    speakers: LineSpeakers;
    label?: LineLabel;
}): boolean {
    const eligible = speakers.eligibility.get(line.index);
    if (
        !eligible?.channel.strong ||
        !eligible.choices.some((name) => sameName(name, person)) ||
        label?.reason === "not-the-seat-person" ||
        (label?.reason === "named" &&
            !label.reviewOnly &&
            label.person !== undefined &&
            !sameName(label.person, person))
    ) {
        return false;
    }

    if (CHANNEL_OR_SEAT.some((rule) => rules.includes(rule)) && seatSupportsName(eligible, line.energyMic)) {
        return true;
    }

    const speaking = speakingStateFor({ ...line, ignoredIndicator: speakers.assessment.ignored.has(line.index) });
    if (
        eligible.channel.side === "call" &&
        INDICATOR.some((rule) => rules.includes(rule)) &&
        speaking.kind === "speaking" &&
        speaking.names.every((name) => sameName(name, person)) &&
        (!line.liveName || sameName(line.liveName, person))
    ) {
        return true;
    }

    if (!VOICE.some((rule) => rules.includes(rule))) {
        return false;
    }

    const match = line.voice;
    const best = match?.candidates.find((row) => sameName(row.person, person));
    const rival = match?.candidates.find((row) => !sameName(row.person, person));
    if (match?.quality === "matched" && match.person && sameName(match.person, person)) {
        return hasMeasuredLead(best?.score, rival?.score);
    }

    const support = label?.voiceSupport;
    return (
        (label?.reason === "named" &&
            !label.reviewOnly &&
            label.person !== undefined &&
            sameName(label.person, person) &&
            hasMeasuredLead(label.score, label.next?.score)) ||
        (support !== undefined &&
            sameName(support.person, person) &&
            hasMeasuredLead(support.score, support.next?.score))
    );
}

/** Keep the old scores as evidence. Eligibility and authority are independent of a configurable score threshold. */
export function guardSpeakerAttribution<T extends NewItem>(
    item: T,
    speakers: LineSpeakers,
    labels?: ReadonlyMap<number, LineLabel>,
    covered?: readonly LineEvidence[]
): T {
    if (
        item.kind !== "speaker-range" ||
        item.status !== "suggested" ||
        item.decision ||
        item.rules.includes(MeetingRule.User) ||
        item.rules.includes(MeetingRule.Agent)
    ) {
        return item;
    }

    const person = item.speaker;
    const rangeGuard = item.evidence?.attributionGuard;
    const lines = (covered ?? speakers.linesFor(item)).filter(
        (line) =>
            sameName(line.label, item.label) &&
            line.startSec >= item.fromSec - LINE_AT_TOLERANCE_SEC &&
            line.startSec <= item.toSec + LINE_AT_TOLERANCE_SEC
    );
    const labelerHeld = lines.some((line) => {
        const label = labels?.get(line.index);
        return (
            label?.reviewOnly === true &&
            label.person !== undefined &&
            person !== undefined &&
            sameName(label.person, person)
        );
    });
    const explicitReview =
        rangeGuard === "review-only" ||
        (needsSpeakerReview(item) && rangeGuard !== "insufficient-support" && !labelerHeld);
    const disputed = item.evidence?.channelConflict === true || item.evidence?.labelConflict === true;

    if (!explicitReview && !disputed) {
        if (!person || !GUARDED_RULES.some((rule) => item.rules.includes(rule))) {
            return item;
        }

        if (
            lines.length > 0 &&
            lines.every((line) =>
                supportedAt({ person, rules: item.rules, line, speakers, label: labels?.get(line.index) })
            )
        ) {
            if (rangeGuard === "insufficient-support") {
                const { attributionGuard: _guard, ...evidence } = item.evidence ?? {};
                return { ...item, evidence: { ...evidence, reviewOnly: false } };
            }

            return item;
        }
    }

    const candidates = person
        ? [person, ...(item.candidates ?? []).filter((name) => !sameName(name, person))]
        : item.candidates;
    return {
        ...item,
        ...(candidates ? { candidates } : {}),
        evidence: {
            ...item.evidence,
            reviewOnly: true,
            attributionGuard: explicitReview ? "review-only" : "insufficient-support",
            listen: true,
            ...(person && item.confidence !== undefined
                ? { candidateScores: anchorScores(speakerScoresOf(item), person, item.confidence) }
                : {}),
        },
    };
}
