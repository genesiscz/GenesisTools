import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import type { LineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { NewItem } from "../../new-item";
import type { LineSpeakers } from "../../speaker-evidence";
import type { LineLabel } from "../../speaker-labels/types";
import { speakerScoresOf } from "../../speaker-scores";
import type { Hearing } from "../input/RecordingObservations";
import { type AttributionMode, guardSpeakerAttribution } from "./attribution";
import type { RecordingSupport } from "./RecordingSupport";

import { LegacyAgreement } from "./SpeakerAgreement";

export type SpeakerProposal = Extract<NewItem, { kind: "speaker-range" }>;
export interface AttributionContext {
    speakers: LineSpeakers;
    ties?: ReadonlySet<number>;
    activity?: import("./CallActivity").CallActivity;
    heard?: ReadonlyMap<number, Hearing>;
    support?: ReadonlyMap<number, RecordingSupport>;
    labels?: ReadonlyMap<number, LineLabel>;
    /** What the current pass measured on each line. A saved proposal is never trusted over it. */
    findings?: ReadonlyMap<number, { confidence: number; echo?: boolean }>;
}

/** Whether `current` can stay in the range that ends with `previous`. */
export interface ContinuationRequest {
    item: SpeakerProposal;
    previous: LineEvidence;
    current: LineEvidence;
    context: AttributionContext;
}

export interface AttributionPolicy {
    readonly agreement: LegacyAgreement;
    readonly activity?: typeof import("./CallActivity").CallActivity;
    readonly labelMode: AttributionMode;
    readonly addressParts: boolean;
    lines(item: SpeakerProposal, speakers: LineSpeakers): LineEvidence[];
    continues(request: ContinuationRequest): boolean;
    judge(item: NewItem, context: AttributionContext): NewItem;
}

export class LegacyAttribution implements AttributionPolicy {
    readonly agreement = new LegacyAgreement();
    readonly labelMode: AttributionMode = "legacy";
    readonly addressParts: boolean = false;
    lines(item: SpeakerProposal, speakers: LineSpeakers) {
        return speakers.linesFor(item);
    }
    continues(_request: ContinuationRequest) {
        return true;
    }
    judge(item: NewItem, _context: AttributionContext) {
        return item;
    }
}

export class GuardedAttribution extends LegacyAttribution {
    override readonly labelMode: AttributionMode = "guarded";
    override judge(item: NewItem, { speakers, labels }: AttributionContext) {
        return guardSpeakerAttribution(item, speakers, labels);
    }
}

/** Two rows with the same label and second cannot share the point-range identity. */
export function tiedSpeakerRows(entries: readonly { speaker: string; startSec?: number }[]) {
    const seen = new Map<string, number>(),
        ties = new Set<number>();
    for (const [index, entry] of entries.entries()) {
        if (entry.startSec === undefined) {
            continue;
        }
        const key = `${entry.speaker}|${Math.round(entry.startSec)}`;
        const first = seen.get(key);
        if (first !== undefined) {
            ties.add(first);
            ties.add(index);
        } else {
            seen.set(key, index);
        }
    }
    return ties;
}

/** Split coarse rules before reconciling or asking about a line whose eligible people changed. */
export function eligibleRanges(item: NewItem, context: AttributionContext, policy: AttributionPolicy): NewItem[] {
    if (item.kind !== "speaker-range") {
        return [item];
    }
    const { speakers } = context;
    const lines = policy.lines(item, speakers);
    if (!lines.length) {
        if (item.speaker && speakers.isRoomDevice(item.speaker)) {
            return [];
        }
        return item.candidates?.some((name) => speakers.isRoomDevice(name))
            ? [{ ...item, candidates: item.candidates.filter((name) => !speakers.isRoomDevice(name)) }]
            : [item];
    }
    const parts: LineEvidence[][] = [];
    for (const line of lines) {
        const prev = parts.at(-1);
        if (
            prev &&
            !context.ties?.has(line.index) &&
            !context.ties?.has(prev.at(-1)!.index) &&
            speakers.key(prev[0]!.index) === speakers.key(line.index) &&
            policy.continues({ item, previous: prev.at(-1)!, current: line, context })
        ) {
            prev.push(line);
        } else {
            parts.push([line]);
        }
    }
    return parts.flatMap((part): NewItem[] => {
        const first = part[0]!;
        const last = part.at(-1)!;
        const eligible = speakers.eligibility.get(first.index)!;
        const allows = (name: string) =>
            !speakers.isRoomDevice(name) && eligible.choices.some((other) => sameName(name, other));
        const candidates = item.candidates?.filter(allows);
        const scores = speakerScoresOf(item);
        const evidence = {
            ...item.evidence,
            ...(scores.length ? { candidateScores: scores.filter((score) => allows(score.speaker)) } : {}),
            ...(parts.length > 1
                ? { endSec: last.endSec, ...(policy.addressParts ? { transcriptLine: first.index } : {}) }
                : {}),
        };
        const range = {
            ...item,
            ...(Object.keys(evidence).length ? { evidence } : {}),
            ...(parts.length > 1 ? { fromSec: first.startSec, toSec: last.startSec } : {}),
            ...(candidates ? { candidates } : {}),
        };
        if (item.speaker && !allows(item.speaker)) {
            return [];
        }
        if (
            !item.speaker &&
            candidates?.length === 1 &&
            (item.candidates?.length ?? 0) > 1 &&
            item.rules.includes(MeetingRule.Attendance)
        ) {
            return [
                {
                    ...range,
                    speaker: candidates[0],
                    evidence: { ...evidence, reviewOnly: true, reason: "roster-elimination", listen: true },
                },
            ];
        }
        return [range];
    });
}
