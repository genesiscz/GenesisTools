import type { MeetingItem, MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { statedNames } from "./engine/evidence/ProposalReconciler";
import { lineOf } from "./transcript-corrections";
import { hearsEvery } from "./voice-turns";

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

/** `evidence.retired` of an item a line cut at its voice turns settles; only this reason is reopened here. */
export const VOICE_TURNS_RETIREMENT = "the voice turns of its line name every voice of the line";

const retiredHere = (item: MeetingItem) =>
    item.status === "rejected" && !item.decision && item.evidence?.retired === VOICE_TURNS_RETIREMENT;

/**
 * The names an open question asks about on one transcript line, where a cut at the line's voice turns may stand: every
 * stated name of the line (`statedNames`) is one an open question decides. Empty on any other line: there the
 * grouping's second voice alone is no guess (ADR 0078). A question and its ranges that this file retired still ask,
 * so the cut that settled them stays on the next run.
 */
export function voiceTurnAsks(record: MeetingRecord): (label: string, at: number, index: number) => string[] {
    const open = (item: MeetingItem) => item.status === "suggested" || retiredHere(item);
    const asked = new Set(record.items.flatMap((item) => (item.kind === "question" && open(item) ? item.decides : [])));
    const stated = statedNames(record.items);
    const askedAt = statedNames(
        record.items.flatMap((item) =>
            asked.has(item.id) && open(item)
                ? [retiredHere(item) ? { ...item, status: "suggested" as const } : item]
                : []
        )
    );
    return (label, at, index) => {
        const names = askedAt(label, at, index);
        return stated(label, at, index).every((name) => names.some((other) => sameName(other, name))) ? names : [];
    };
}

/** A guess that cuts one line at its voice turns (`evidence.voiceTurns`), still open. */
function turnGuesses(record: MeetingRecord): RangeItem[] {
    return record.items.filter(
        (item): item is RangeItem =>
            item.kind === "speaker-range" &&
            item.status === "suggested" &&
            item.evidence?.voiceTurns !== undefined &&
            (item.voices?.length ?? 0) >= 2
    );
}

/**
 * An agent's one-line range that a voice-turn guess on the same line agrees with: the guess's voices include the person
 * the agent stated, or the agent stated nobody. A person's own range never qualifies, and a decided one neither.
 */
function settles(guess: RangeItem, item: RangeItem): boolean {
    return (
        item.evidence?.voiceTurns === undefined &&
        !item.decision &&
        item.rules.includes(MeetingRule.Agent) &&
        !item.rules.includes(MeetingRule.User) &&
        item.fromSec === item.toSec &&
        item.label === guess.label &&
        item.fromSec === guess.fromSec &&
        (!item.speaker || hearsEvery(guess.voices ?? [], item.speaker))
    );
}

/** The transcript lines a one-line range is about: its own, or without an address every line of its label at its second. */
function addressedLines(item: RangeItem, transcript: readonly TranscriptEntry[]): number[] {
    const line = lineOf(item);
    return line === undefined
        ? transcript.flatMap(({ speaker, startSec }, index) =>
              speaker === item.label && startSec === item.fromSec ? [index] : []
          )
        : [line];
}

/**
 * The open "several voices on this line" questions that a line cut at its voice turns now answers, with the agent's
 * ranges they decide. A question about a speaker is settled when at least one item it decides is an agent's one-line
 * range that a guess on the same line agrees with (`settles`) and every other item it decides is already rejected; the
 * question and those ranges leave the open list as rejected with `VOICE_TURNS_RETIREMENT`. A range no open question
 * asks about is never touched: an agent's name the transcript applies stays. An item this rule retired earlier comes
 * back when its question is no longer settled (the guess went away, or no longer hears the agent's person).
 * A range without a line address is about every line of its label at its second, so a guess has to settle each of them.
 * Mutates `record`; returns the ids it retired and reopened.
 */
export function retireByVoiceTurns(
    record: MeetingRecord,
    { now, transcript }: { now: string; transcript: readonly TranscriptEntry[] }
): { retired: string[]; reopened: string[] } {
    const guesses = turnGuesses(record);
    const settledByGuesses = (item: RangeItem) => {
        const lines = addressedLines(item, transcript);
        return (
            lines.length > 0 &&
            lines.every((line) => guesses.some((guess) => lineOf(guess) === line && settles(guess, item)))
        );
    };
    const byId = new Map(record.items.map((item) => [item.id, item]));
    const settled = new Set<string>();
    for (const question of record.items) {
        if (
            question.kind !== "question" ||
            question.about !== "speaker" ||
            !question.decides.length ||
            (question.status !== "suggested" && !retiredHere(question))
        ) {
            continue;
        }

        const targets = question.decides.map((id) => byId.get(id));
        const agreed = new Set<MeetingItem>(
            targets.filter(
                (item): item is RangeItem =>
                    item?.kind === "speaker-range" &&
                    (item.status === "suggested" || retiredHere(item)) &&
                    settledByGuesses(item)
            )
        );
        const rest = targets.every(
            (item) => item !== undefined && (agreed.has(item) || (item.status === "rejected" && !retiredHere(item)))
        );
        if (agreed.size && rest) {
            settled.add(question.id);
            for (const item of agreed) {
                settled.add(item.id);
            }
        }
    }

    const retired: string[] = [];
    const reopened: string[] = [];
    for (const item of record.items) {
        if (item.status === "suggested" && settled.has(item.id)) {
            item.status = "rejected";
            item.decidedAt = now;
            item.evidence = { ...item.evidence, retired: VOICE_TURNS_RETIREMENT };
            retired.push(item.id);
        } else if (retiredHere(item) && !settled.has(item.id)) {
            item.status = "suggested";
            delete item.decidedAt;
            const { retired: _reason, ...evidence } = item.evidence ?? {};
            item.evidence = evidence;
            reopened.push(item.id);
        }
    }

    return { retired, reopened };
}
