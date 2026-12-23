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
    /** The shown name of each piece, when the line shows cut into pieces (a voice-turn guess, a split answer). */
    readonly segments?: ReadonlyArray<string | null>;
    /** What the engine wrote of the sound behind the name. Only in runs since it was kept. */
    readonly why?: Readonly<Record<string, unknown>>;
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

/** True when a line shows the same names in the same number of pieces. */
function sameLine(before: LineResult, after: LineResult | undefined): boolean {
    const was = before.segments ?? [];
    const is = after?.segments ?? [];
    return (
        sameShown(before.shown, after?.shown ?? null) &&
        was.length === is.length &&
        was.every((name, index) => sameShown(name, is[index]!))
    );
}

/** Lines a person confirmed before the finish that show another name after it, in any of their pieces. Must be empty. */
export function changedLines(input: { before: readonly LineResult[]; after: readonly LineResult[] }): number[] {
    const after = new Map(input.after.map((line) => [line.line, line]));
    return input.before
        .filter((line) => personConfirmed(line) && !sameLine(line, after.get(line.line)))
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

/** A rehearsal holds when every finish is valid and no line that a person confirmed shows another name. */
export function rehearsalFails(total: { invalid: number; changed: number }): boolean {
    return total.invalid > 0 || total.changed > 0;
}

export interface Tally {
    lines: number;
    right: number;
    wrong: number;
    none: number;
    guessRight: number;
    guessWrong: number;
    questions: number;
}

export function emptyTally(): Tally {
    return { lines: 0, right: 0, wrong: 0, none: 0, guessRight: 0, guessWrong: 0, questions: 0 };
}

/** The name inside a guess mark (`[Name: 60 %]`, `[Name]`), so a merged person's old name folds like a plain one. */
function guessedName(shown: string): string {
    return /^\[(.+?)(?:: \d+ %)?\]$/.exec(shown)?.[1] ?? shown;
}

/** A voice or a source label that shows its number (`[Person 2]`, `[Speaker 1: 90 %]`) names nobody. */
const NUMBER = /^(?:Person|Speaker) \d+$/;

interface ShownName {
    readonly name: string;
    readonly guess: boolean;
    /** The provider's label, which the line keeps when the engine names nothing. It may be no person at all. */
    readonly source: boolean;
}

/** Every name a line shows, one per piece of a line cut into pieces. A piece without a name, or with a number, has none. */
export function shownNames(line: LineResult | undefined): ShownName[] {
    if (!line) {
        return [];
    }

    const first = {
        shown: line.shown,
        guess: line.disposition === "guess",
        source: line.disposition === "source",
    };
    // The run file keeps the disposition of the first piece only. A guess in a later piece shows its mark.
    const later = (line.segments ?? [])
        .slice(1)
        .map((shown) => ({ shown, guess: shown !== null && guessedName(shown) !== shown, source: false }));
    return [first, ...later].flatMap(({ shown, ...rest }) => {
        const name = shown ? guessedName(shown) : "";
        return name && !NUMBER.test(name) ? [{ name, ...rest }] : [];
    });
}

/**
 * How the lines of one truth read. The truth names one person per line, so a wrong name in any piece of a line makes
 * the line wrong, and an applied name outweighs a guess.
 */
export function scoreMeeting(input: {
    lines: readonly LineResult[];
    truth: ReadonlyMap<number, string>;
    roster: readonly string[];
    canonical: (name: string) => string;
}): Tally {
    const { lines, truth, roster, canonical } = input;
    const tally = emptyTally();
    const isPerson = (name: string) => roster.some((person) => sameName(canonical(person), canonical(name)));
    for (const [index, person] of truth) {
        tally.lines += 1;
        const names = shownNames(lines[index])
            .filter((one) => !one.source || isPerson(one.name))
            .map((one) => ({ ...one, right: sameName(canonical(one.name), canonical(person)) }));
        const wrong = names.filter((one) => !one.right);
        const deciding = wrong.length ? wrong : names;
        const one = deciding.find(({ guess }) => !guess) ?? deciding[0];
        if (!one) {
            tally.none += 1;
        } else if (one.guess) {
            tally.none += 1;
            tally[one.right ? "guessRight" : "guessWrong"] += 1;
        } else {
            tally[one.right ? "right" : "wrong"] += 1;
        }
    }

    return tally;
}

export function countBy<T>(rows: readonly T[], key: (row: T) => string): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const row of rows) {
        const k = key(row);
        counts[k] = (counts[k] ?? 0) + 1;
    }

    return counts;
}

/**
 * For each raw transcript line (the ledger's index), the corrected line that shows it. A meeting without corrections
 * maps one to one; with items, corrections merge lines and answers split them, so a raw line takes the first unused
 * corrected line that starts when it starts, else the last corrected line that started before it (the line it was
 * merged into). Undefined when the raw line has no start time.
 */
/**
 * The corrected lines of one raw line that shows cut into pieces: the rows from its own row up to the next raw line's
 * row, when more than one. Undefined for a line shown whole or merged into another.
 */
export function piecesOf(
    aligned: ReadonlyArray<number | undefined>,
    index: number,
    rows: number
): [number, number] | undefined {
    const at = aligned[index];
    if (at === undefined) {
        return undefined;
    }

    const next = aligned.slice(index + 1).find((row) => row !== undefined) ?? rows;
    return next > at + 1 ? [at, next] : undefined;
}

export function alignToSource(input: {
    raw: readonly { startSec?: number }[];
    observed: readonly { from: number | undefined }[];
}): Array<number | undefined> {
    const { raw, observed } = input;
    if (raw.length === observed.length && raw.every((line, index) => line.startSec === observed[index]?.from)) {
        return raw.map((_, index) => index);
    }

    const used = new Set<number>();
    return raw.map((line) => {
        const start = line.startSec;
        if (start === undefined) {
            return undefined;
        }

        const exact = observed.findIndex((row, index) => row.from === start && !used.has(index));
        if (exact >= 0) {
            used.add(exact);
            return exact;
        }

        const before = observed.findLastIndex((row) => row.from !== undefined && row.from <= start);
        return before >= 0 ? before : undefined;
    });
}

/** The names a run shows on the lines of one truth: applied names and guesses. */
export interface NamedCounts {
    /** The lines of that truth. Zero compares nothing. */
    readonly lines: number;
    readonly right: number;
    readonly wrong: number;
    readonly guessRight: number;
    readonly guessWrong: number;
}

/**
 * Why a change is refused, on ear truth alone: it adds a wrong applied name or a wrong name of any kind, or it loses a
 * right one. Without one ear line it compares nothing, so it refuses too. Empty when the gate holds. Record truth has no
 * gate: about one of its lines in three is another person's.
 */
export function earGate({ before, after }: { before: NamedCounts; after: NamedCounts }): string[] {
    if (before.lines === 0 || after.lines === 0) {
        return ["no line of ear truth, so nothing was compared"];
    }

    const shown = (one: NamedCounts) => ({ right: one.right + one.guessRight, wrong: one.wrong + one.guessWrong });
    const [was, is] = [shown(before), shown(after)];
    return [
        ...(after.wrong > before.wrong ? [`wrong applied names ${before.wrong} -> ${after.wrong}`] : []),
        ...(is.wrong > was.wrong ? [`wrong names ${was.wrong} -> ${is.wrong}`] : []),
        ...(is.right < was.right ? [`right names ${was.right} -> ${is.right}`] : []),
    ];
}

/** The meetings whose names no gate guards, because no person heard one of their lines. */
export function unguarded(meetings: Readonly<Record<string, Pick<NamedCounts, "lines">>>): string[] {
    return Object.entries(meetings).flatMap(([meeting, ear]) => (ear.lines === 0 ? [meeting] : []));
}

/** What the gate reads of one scored replay besides its names. */
export interface ReplayHealth {
    readonly failed?: string;
    readonly unavailable: readonly string[];
    /** The voice samples that did not count, because the store does not hold the recording they came from. */
    readonly homeless?: number;
    /** The other meetings of the store: the words of a person are learnt from them. Older replays did not write it. */
    readonly otherMeetings?: number;
}

/** A store with a smaller share of the other one's meetings is another store, not the same one some days later. */
const SAME_STORE = 0.9;

/** Why the stores of two replays of one meeting cannot give the same names. */
function otherStore(was: ReplayHealth, is: ReplayHealth): string[] {
    const [lost, now] = [was.homeless ?? 0, is.homeless ?? 0];
    const [few, many] = [was.otherMeetings ?? 0, is.otherMeetings ?? 0].toSorted((a, b) => a - b) as [number, number];
    return [
        ...(lost === now ? [] : [`voice samples whose recording the store lacks, ${lost} before and ${now} after`]),
        ...(was.otherMeetings === undefined || is.otherMeetings === undefined || few >= SAME_STORE * many
            ? []
            : [`other meetings in the store, ${was.otherMeetings} before and ${is.otherMeetings} after`]),
    ];
}

/**
 * Why two labels cannot be compared at all: a replay that failed or heard no recording, a meeting that only one of
 * them has, or two different stores. A replay without its recording analysis still shows names from the other rules, so
 * its score looks normal. A store of the seven scored meetings alone asked four more questions with the same code,
 * because the word witness learns how a person speaks from all other meetings (2026-12-22).
 */
export function incomparable(input: {
    before: Readonly<Record<string, ReplayHealth>>;
    after: Readonly<Record<string, ReplayHealth>>;
}): string[] {
    const { before, after } = input;
    const broken = (side: string, runs: Readonly<Record<string, ReplayHealth>>) =>
        Object.entries(runs).flatMap(([meeting, run]) => {
            const why = run.failed ?? run.unavailable[0];
            return why === undefined ? [] : [`${side} ${meeting}: ${why}`];
        });
    const missing = (side: string, from: object, to: object) =>
        Object.keys(from).flatMap((meeting) => (meeting in to ? [] : [`${side} ${meeting}: no replay`]));
    const stores = Object.entries(before).flatMap(([meeting, was]) => {
        const is = after[meeting];
        return is ? otherStore(was, is).map((why) => `${meeting}: ${why}`) : [];
    });
    return [
        ...broken("before", before),
        ...broken("after", after),
        ...missing("after", before, after),
        ...missing("before", after, before),
        ...stores,
    ];
}
