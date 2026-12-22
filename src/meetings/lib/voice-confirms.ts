import { agreeingFindings } from "@genesiscz/utils/meetings/range-strength";
import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import {
    refused,
    sameLine,
    type VoiceLibrarySnapshot,
    type VoiceOwner,
    type VoiceReceipt,
    type VoiceSample,
} from "@genesiscz/utils/meetings/voice-library";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { VOICE_RULES } from "./engine/evidence/ProposalReconciler";

/**
 * The names an agent confirmed because of the voice alone (ADR 0118). They look like facts, and they are guesses that
 * rest on the saved samples of a person: when a sample is rejected, moved or deleted, such a name is open again. A
 * range does not say which sample named it, so the person and the time decide: the sample was saved under that person
 * before the agent confirmed.
 */

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;
type Correction = Extract<VoiceReceipt, { kind: "correct" }>;
type SameOwner = (a: VoiceOwner, b: VoiceOwner) => boolean;

/** A sample that no longer belongs to the owner it had. `at`: when it was refused, when the library knows it. */
export interface LostSample {
    sample: VoiceSample;
    at?: string;
}

/** `evidence.note` of a confirmed name that is a suggestion again. */
export const SAMPLE_LOST_NOTE = "a voice sample of this person was corrected after an agent confirmed the name";

/** A name that the call shows speaking for more of the meeting than this is a stuck mark (as `assessIndicator`). */
const STUCK_SHARE = 0.8;

/**
 * The samples that a correction takes from their owner. A new name for the owner (`rename`) refuses nobody and the
 * voice stays the same person's, so it takes none.
 */
export function lostSamples(receipt: Correction): LostSample[] {
    const renames = !receipt.addedRefusals.length && !receipt.removedRefusals.length;
    return receipt.before.flatMap((sample): LostSample[] => {
        const now = receipt.after.find((row) => row.id === sample.id);
        if (now && (renames || sameName(now.owner.name, sample.owner.name))) {
            return [];
        }

        const at = receipt.addedRefusals.find((row) => sameLine(row.source, sample.source))?.at;
        return [{ sample, ...(at ? { at } : {}) }];
    });
}

/** The samples that every saved correction took from an owner and that the owner has not got back since. */
export function lostSoFar({ library }: VoiceLibrarySnapshot, same: SameOwner): LostSample[] {
    const holds = ({ sample }: LostSample) =>
        library.samples.some(
            (row) =>
                (row.id === sample.id || sameLine(row.source, sample.source)) &&
                same(row.owner, sample.owner) &&
                !refused(library, row.source, row.owner)
        );
    return library.receipts
        .flatMap((receipt) => (receipt.kind === "correct" ? lostSamples(receipt) : []))
        .filter((lost) => !holds(lost));
}

/** Who the call showed speaking on a line: the person, and nobody for longer, for at least half of its seconds. */
function speakingMarks(record: MeetingRecord) {
    const readings = [...(record.evidence?.indicator ?? [])].sort((a, b) => a.tSec - b.tSec);
    const spans = readings.flatMap((reading, index) => {
        const toSec = reading.validUntilSec ?? readings[index + 1]?.tSec;
        return toSec === undefined || reading.speakingUnknown || toSec <= reading.tSec
            ? []
            : [{ fromSec: reading.tSec, toSec, speaking: reading.speaking }];
    });
    const litIn = (fromSec: number, toSec: number) => {
        const lit = new Map<string, number>();
        let known = 0;
        for (const span of spans) {
            const seconds = Math.min(toSec, span.toSec) - Math.max(fromSec, span.fromSec);
            if (seconds <= 0) {
                continue;
            }

            known += seconds;
            for (const name of span.speaking) {
                lit.set(name, (lit.get(name) ?? 0) + seconds);
            }
        }

        return { lit, known };
    };
    const whole = litIn(0, Number.POSITIVE_INFINITY);
    const stuck = new Set(
        [...whole.lit].filter(([, seconds]) => seconds > STUCK_SHARE * whole.known).map(([name]) => name)
    );
    return (item: RangeItem): boolean => {
        const end = item.evidence?.endSec;
        const toSec = Math.max(item.toSec, typeof end === "number" ? end : 0, item.fromSec + 1);
        const { lit } = litIn(item.fromSec, toSec);
        const [name, seconds] = [...lit].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
        return seconds >= (toSec - item.fromSec) / 2 && !stuck.has(name) && sameName(name, item.speaker ?? "");
    };
}

/** An agent's confirm of the name that the voice had given, with no rule or finding of another kind behind it. */
function restsOnVoiceAlone(item: RangeItem): boolean {
    const suggested = item.decision?.previous.speaker;
    return (
        item.status === "confirmed" &&
        item.decision?.actor?.kind === "agent" &&
        item.rules.includes(MeetingRule.VoiceEmbedding) &&
        // The first rule made the range: an agent that stated the name itself read more than the voice.
        item.rules[0] !== MeetingRule.Agent &&
        item.rules.every((rule) => rule === MeetingRule.Agent || VOICE_RULES.has(rule)) &&
        // An agent that named somebody else than the voice did had another reason.
        suggested !== undefined &&
        sameName(suggested, item.speaker ?? "") &&
        !agreeingFindings(item).some(({ sources }) => sources.some((one) => one !== "voice" && one !== "agent"))
    );
}

/** The confirms of a meeting that go back to suggestions when these samples are lost. */
export function confirmsOnSamples(record: MeetingRecord, lost: readonly LostSample[], same: SameOwner): RangeItem[] {
    let marked: ((item: RangeItem) => boolean) | undefined;
    return record.items.filter((item): item is RangeItem => {
        if (item.kind !== "speaker-range" || !item.speaker || !item.decidedAt || !restsOnVoiceAlone(item)) {
            return false;
        }

        const decided = Date.parse(item.decidedAt);
        const owner = { name: item.speaker };
        const could = lost.some(
            ({ sample, at }) =>
                Date.parse(sample.confirmedAt) <= decided &&
                (at === undefined || decided <= Date.parse(at)) &&
                same(owner, sample.owner)
        );

        if (!could) {
            return false;
        }

        marked ??= speakingMarks(record);
        return !marked(item);
    });
}

/**
 * The confirmed name as an open suggestion. `reviewOnly` shows it as a guess and lets the next guess run put its own
 * finding in its place; the agent's rule would keep that run away from the line, so it goes too. The Undo gives both back.
 */
export function reopenConfirm(item: RangeItem): void {
    item.status = "suggested";
    delete item.decidedAt;
    delete item.decision;
    item.rules = item.rules.filter((rule) => rule !== MeetingRule.Agent);
    item.evidence = { ...item.evidence, reviewOnly: true, note: SAMPLE_LOST_NOTE };
}
