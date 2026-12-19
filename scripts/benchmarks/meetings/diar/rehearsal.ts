/**
 * The pure rules of the finish harness's rehearsal (`finish.ts rehearsal`): what an open question keeps in the run file,
 * which lines a person confirmed, which of them the finish renamed, and when a replay is not a valid rehearsal.
 */
import type { MeetingItem } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { SemanticLine } from "../../../../src/meetings/lib/testing/behavior-driver";

/** The finish's warning when the recording analysis (the voice engine's input) did not run. */
export const ANALYSIS_UNAVAILABLE = "Recording analysis unavailable";

export interface LineResult {
    readonly line: number;
    readonly from: number | null;
    readonly to: number | null;
    readonly name: string | null;
    readonly disposition: SemanticLine["disposition"];
    /** Who gave the line its name, as the behavior driver reads it. Absent in runs written before it was kept. */
    readonly authority?: SemanticLine["authority"];
    readonly shown: string | null;
}

/** An open question without its text or names. */
export interface AskedQuestion {
    readonly id: string;
    readonly about: string;
    readonly group: string | null;
    readonly rules: readonly string[];
    readonly decides: number;
    readonly fromSec: number;
    readonly reason: string | null;
    readonly voiceGroup: boolean;
    readonly band: string | null;
}

function textOf(value: unknown): string | null {
    return typeof value === "string" ? value : null;
}

/** The questions a finish leaves open for a person (`suggested`), reduced to their shape. */
export function askedOf(items: readonly MeetingItem[]): AskedQuestion[] {
    return items.flatMap((item) =>
        item.kind === "question" && item.status === "suggested"
            ? [
                  {
                      id: item.id,
                      about: item.about,
                      group: item.group ?? null,
                      rules: item.rules,
                      decides: item.decides.length,
                      fromSec: item.fromSec,
                      reason: textOf(item.evidence?.reason),
                      voiceGroup: item.evidence?.voiceGroup !== undefined,
                      band: textOf(item.evidence?.band),
                  },
              ]
            : []
    );
}

/** The key the report splits open questions by: the rule set, sorted. */
export function rulesKey(question: Pick<AskedQuestion, "rules">): string {
    return question.rules.length ? [...question.rules].sort().join("+") : "none";
}

/**
 * A line a person settled: its range was decided by a person (`authority: "direct"`), or the transcript shows it as
 * confirmed (a confirmed range or a person's `assign`).
 */
export function personConfirmed(line: Pick<LineResult, "disposition" | "authority">): boolean {
    return line.disposition === "confirmed" || line.authority === "direct";
}

function sameShown(a: string | null, b: string | null): boolean {
    if (a === null || b === null) {
        return a === b;
    }

    return sameName(a, b);
}

/** Lines a person confirmed before the finish whose shown name is another one after it. Must be empty. */
export function changedLines(input: { before: readonly LineResult[]; after: readonly LineResult[] }): number[] {
    const after = new Map(input.after.map((line) => [line.line, line]));
    return input.before
        .filter((line) => personConfirmed(line) && !sameShown(line.shown, after.get(line.line)?.shown ?? null))
        .map((line) => line.line);
}

/** How many of the finish's reason texts say the recording analysis did not run. */
export function analysisMisses(reasons: readonly string[]): number {
    return reasons.filter((reason) => reason.includes(ANALYSIS_UNAVAILABLE)).length;
}

/** Why a replay says nothing about a real finish, or undefined when it is a valid rehearsal. */
export function invalidity(input: { failed?: string; analysis: number; observedBefore: boolean }): string | undefined {
    if (input.failed) {
        return `the finish failed (${input.failed})`;
    }

    if (input.analysis > 0) {
        return "the recording analysis did not run";
    }

    if (!input.observedBefore) {
        return "the run has no observation before the finish (run it with --record as-is)";
    }

    return undefined;
}

export function countBy<T>(rows: readonly T[], key: (row: T) => string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const row of rows) {
        const k = key(row);
        counts[k] = (counts[k] ?? 0) + 1;
    }

    return counts;
}
