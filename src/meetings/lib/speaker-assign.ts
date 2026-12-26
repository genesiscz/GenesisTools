import { isDeepStrictEqual } from "node:util";
import { MeetingsConflictError } from "@genesiscz/utils/meetings/conflict";
import {
    isPersonActor,
    type MeetingItem,
    type MeetingRecord,
    nextId,
    SEVERAL_VOICES,
    type SpeakerAssignment,
} from "@genesiscz/utils/meetings/record";
import { LINE_AT_TOLERANCE_SEC, TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import type { SpeakerHint } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { AssignmentChange, DecisionAction, DecisionSkip } from "./decision-actions";

type RangeItem = Extract<MeetingItem, { kind: "speaker-range" }>;

/**
 * The decision journal's `assign` (G-SPK-2, R21, R44): lines given to a person for one meeting. The record keeps one
 * `speakers.assignments` entry per source label and stretch, and the corrected transcript applies each as a range of
 * that label (after the items' ranges, so a person's own act wins). No meeting other than this one changes.
 *
 * The second form says that several people speak on a line and names nobody (`several`, ADR 0115). It is kept per line,
 * so a later answer about one line takes back that line alone.
 */

type AssignAction = Extract<DecisionAction, { kind: "assign" }>;
type WithoutAct<T> = T extends unknown ? Omit<T, "id" | "at"> : never;
type Assigned = WithoutAct<SpeakerAssignment>;

/** A transcript line as the assignments address it. `index`: its source line index, when the caller knows it. */
interface AddressedLine {
    label: string;
    atSec: number;
    index?: number;
}

export function assignmentCovers(assignment: Assigned, line: AddressedLine): boolean {
    return (
        assignment.label === line.label &&
        line.atSec >= assignment.fromSec - LINE_AT_TOLERANCE_SEC &&
        line.atSec <= assignment.toSec + LINE_AT_TOLERANCE_SEC &&
        (assignment.transcriptLine === undefined ||
            line.index === undefined ||
            assignment.transcriptLine === line.index)
    );
}

/** The transcript lines on which a person heard several people and named none of them. */
export function linesOfSeveral(
    assignments: readonly SpeakerAssignment[] | undefined,
    transcript: readonly Pick<TranscriptEntry, "speaker" | "startSec">[]
): ReadonlySet<number> {
    if (!assignments?.some((one) => one.several)) {
        return new Set();
    }

    return new Set(
        transcript.flatMap(({ speaker: label, startSec: atSec }, index) =>
            atSec !== undefined && standingAssignment(assignments, { label, atSec, index })?.several ? [index] : []
        )
    );
}

/** The assignment that stands on a line: the latest act, whatever its place in the list. */
export function standingAssignment(
    assignments: readonly SpeakerAssignment[] | undefined,
    line: AddressedLine
): SpeakerAssignment | undefined {
    let latest: SpeakerAssignment | undefined;

    for (const one of assignments ?? []) {
        if (assignmentCovers(one, line) && (!latest || one.at >= latest.at)) {
            latest = one;
        }
    }

    return latest;
}

/** Whom an assignment names, as a person reads it. */
export function assignedTo(assignment: { person?: string }): string {
    return assignment.person ?? SEVERAL_VOICES;
}

/** A stretch as a person reads it: `Speaker 3 0:12–0:30`. */
export function assignmentText(assignment: Pick<SpeakerAssignment, "label" | "fromSec" | "toSec">): string {
    const span =
        assignment.fromSec === assignment.toSec
            ? formatClock(assignment.fromSec)
            : `${formatClock(assignment.fromSec)}–${formatClock(assignment.toSec)}`;
    return `${assignment.label} ${span}`;
}

/** Whether an action needs the transcript: a stretch of every label, or a line named by its start. */
export function assignNeedsTranscript(action: AssignAction): boolean {
    return (
        action.several === true ||
        (action.lines?.length ?? 0) > 0 ||
        (action.stretches ?? []).some((stretch) => !stretch.label)
    );
}

/** Whether an action names a line by its time alone, so two lines can fit where the transcript is at hand. */
export function assignNamesMoment(action: AssignAction): boolean {
    return (action.stretches ?? []).some((stretch) => stretch.fromSec === stretch.toSec);
}

/** Why a time names no single line, with the name that each of the lines has. */
function severalFit(lines: TranscriptLines, indexes: readonly number[], atSec: number): string {
    const names = indexes.map((index) => {
        const { startSec = atSec, speaker, text } = lines.entries[index]!;
        const words = text.trim().split(/\s+/);
        const shown = words.length > 5 ? `${words.slice(0, 5).join(" ")}…` : words.join(" ");
        return `${formatClock(startSec)}#${index} ${speaker} "${shown}"`;
    });
    return `${indexes.length} lines start within half a second of ${formatClock(atSec)}, name one of them: ${names.join(", ")}`;
}

/** The labels with a line that starts inside the stretch (the line tolerance at both ends). */
function labelsIn(transcript: readonly TranscriptEntry[], fromSec: number, toSec: number, label?: string): string[] {
    const labels = transcript.flatMap((line) =>
        line.startSec !== undefined &&
        line.text.trim() &&
        line.startSec >= fromSec - LINE_AT_TOLERANCE_SEC &&
        line.startSec <= toSec + LINE_AT_TOLERANCE_SEC &&
        (label === undefined || line.speaker === label)
            ? [line.speaker]
            : []
    );
    return [...new Set(labels)];
}

/**
 * What an `assign` gives the person: one assignment per label and stretch, each line its own one-line stretch. A
 * stretch with no line of its label, or a line that is not there, is skipped with the reason.
 */
export function assignmentsOf(
    action: AssignAction,
    transcript: readonly TranscriptEntry[] | undefined
): { assigned: Assigned[]; skipped: DecisionSkip[] } {
    const person = action.person?.trim();
    const email = action.email?.trim() ? { email: action.email.trim() } : {};
    const assigned: Assigned[] = [];
    const skipped: DecisionSkip[] = [];
    const push = (one: Assigned) => {
        if (!assigned.some((known) => sameStretch(known, one))) {
            assigned.push(one);
        }
    };
    const lines = transcript ? new TranscriptLines([...transcript]) : undefined;
    // One line. A neighbour of the same label within the tolerance would take the name too, so then the entry keeps the
    // address of the line that was meant.
    const addLine = (label: string, index: number, startSec: number) => {
        if (person === undefined) {
            push({ label, fromSec: startSec, toSec: startSec, several: true, transcriptLine: index });
            return;
        }

        const crowded = lines?.at(startSec, (entry) => entry.speaker === label).kind === "ambiguous";
        push({
            label,
            fromSec: startSec,
            toSec: startSec,
            person,
            ...email,
            ...(crowded ? { transcriptLine: index } : {}),
        });
    };
    const add = (label: string, fromSec: number, toSec: number) => {
        if (person !== undefined) {
            push({ label, fromSec, toSec, person, ...email });
            return;
        }

        // Several voices are said of a line, never of a stretch: each line of it is one entry.
        for (const [index, line] of (transcript ?? []).entries()) {
            const at = line.startSec;
            if (
                at !== undefined &&
                line.text.trim() &&
                assignmentCovers({ label, fromSec, toSec, several: true }, { label: line.speaker, atSec: at })
            ) {
                push({ label, fromSec: at, toSec: at, several: true, transcriptLine: index });
            }
        }
    };

    for (const stretch of action.stretches ?? []) {
        const where = assignmentText({ label: stretch.label ?? "every voice", ...stretch });

        if (stretch.toSec < stretch.fromSec) {
            skipped.push({ id: where, reason: "the stretch ends before it starts", needs: "nothing" });
            continue;
        }

        if (!transcript) {
            // Only a stretch with its label gets here (`assignNeedsTranscript`): it is kept as given.
            if (stretch.label) {
                add(stretch.label, stretch.fromSec, stretch.toSec);
            }

            continue;
        }

        const labels = labelsIn(transcript, stretch.fromSec, stretch.toSec, stretch.label);

        if (labels.length === 0) {
            skipped.push({ id: where, reason: "no line starts in the stretch", needs: "nothing" });
            continue;
        }

        for (const label of labels) {
            const moment = person !== undefined && stretch.fromSec === stretch.toSec;
            const fits = moment ? lines?.at(stretch.fromSec, (entry) => entry.speaker === label) : undefined;
            if (fits?.kind !== "ambiguous") {
                add(label, stretch.fromSec, stretch.toSec);
                continue;
            }

            // A caller that read the line gives its own start, so an exact start says which one it means.
            const [exact, more] = fits.indexes.filter((index) => lines?.entries[index]?.startSec === stretch.fromSec);
            if (exact !== undefined && more === undefined) {
                addLine(label, exact, stretch.fromSec);
            } else {
                skipped.push({
                    id: where,
                    reason: severalFit(lines!, fits.indexes, stretch.fromSec),
                    needs: "nothing",
                });
            }
        }
    }

    for (const point of action.lines ?? []) {
        const found = lines?.resolve(point);
        const line = found?.kind === "found" ? transcript?.[found.index] : undefined;

        if (!line || line.startSec === undefined) {
            const reason =
                found?.kind === "ambiguous"
                    ? severalFit(lines!, found.indexes, point.atSec)
                    : `no line starts at ${formatClock(point.atSec)}`;
            skipped.push({ id: `line ${formatClock(point.atSec)}`, reason, needs: "nothing" });
            continue;
        }

        if (found?.kind === "found") {
            addLine(line.speaker, found.index, line.startSec);
        }
    }

    return { assigned, skipped };
}

/** Whether two assignments are about the same lines. Two lines of one second are told apart by their address. */
function sameStretch(a: Assigned, b: Assigned): boolean {
    return (
        a.label === b.label &&
        a.fromSec === b.fromSec &&
        a.toSec === b.toSec &&
        (a.transcriptLine === undefined || b.transcriptLine === undefined || a.transcriptLine === b.transcriptLine)
    );
}

/**
 * Puts the assignments into the record: the same label and stretch given again replaces the earlier one (to the same
 * person it changes nothing), anything else is a new `a<n>` entry. `adopts` names an unchanged assignment that
 * becomes the latest act all the same: a person gives again what an agent gave, so the journal names the person.
 */
export function putAssignments(
    record: MeetingRecord,
    assigned: Assigned[],
    now: string,
    adopts?: (known: SpeakerAssignment) => boolean
): void {
    if (assigned.length === 0) {
        return;
    }

    const next = [...(record.speakers.assignments ?? [])];

    for (const one of assigned) {
        const index = next.findIndex((known) => sameStretch(known, one));
        const known = index >= 0 ? next[index] : undefined;

        if (
            known &&
            known.person === one.person &&
            known.email === one.email &&
            known.transcriptLine === one.transcriptLine
        ) {
            // The latest act wins in the transcript (`at`): a later assignment that gave part of this stretch to
            // someone else is undone by giving the stretch again, so the entry becomes the latest act once more.
            if (overriddenSince(next, known) || adopts?.(known)) {
                next[index] = { ...known, at: now };
            }

            continue;
        }

        const saved: SpeakerAssignment = { id: known?.id ?? nextId("a", next), ...one, at: now };

        if (index >= 0) {
            next[index] = saved;
        } else {
            next.push(saved);
        }
    }

    record.speakers.assignments = next;
}

/**
 * Takes back "several voices" on the one line that a person's later decision names: a direct answer, or a confirm of
 * that line's own range. A decision about many lines says nothing about this one, so it leaves the statement alone. A
 * part of a split line takes it back with the last part, because one part alone would name the whole line.
 */
export function withdrawSeveral(record: MeetingRecord, decided: readonly MeetingItem[]): void {
    const [range, more] = decided.filter((item): item is RangeItem => item.kind === "speaker-range");

    if (!range || more || range.status !== "confirmed" || range.fromSec !== range.toSec || !range.speaker) {
        return;
    }

    const address = range.evidence?.transcriptLine;
    const line = {
        label: range.label,
        atSec: range.fromSec,
        ...(typeof address === "number" ? { index: address } : {}),
    };
    const kept = (record.speakers.assignments ?? []).filter((one) => !(one.several && assignmentCovers(one, line)));

    if (kept.length === record.speakers.assignments?.length) {
        return;
    }

    if (kept.length > 0) {
        record.speakers.assignments = kept;
    } else {
        delete record.speakers.assignments;
    }
}

/** Whether an assignment made after this one gives part of its stretch (the line tolerance at both ends) to another person. */
export function overriddenSince(assignments: readonly SpeakerAssignment[], known: SpeakerAssignment): boolean {
    return assignments.some(
        (other) =>
            other.id !== known.id &&
            other.label === known.label &&
            other.at > known.at &&
            (other.person !== known.person || other.email !== known.email) &&
            (other.transcriptLine === undefined ||
                known.transcriptLine === undefined ||
                other.transcriptLine === known.transcriptLine) &&
            other.fromSec - LINE_AT_TOLERANCE_SEC <= known.toSec + LINE_AT_TOLERANCE_SEC &&
            known.fromSec - LINE_AT_TOLERANCE_SEC <= other.toSec + LINE_AT_TOLERANCE_SEC
    );
}

/** The assignments a decision changed, by id: added (no before), changed, or removed (no after). */
export function assignmentChanges(before: SpeakerAssignment[], after: SpeakerAssignment[]): AssignmentChange[] {
    const ids = [...new Set([...before.map((one) => one.id), ...after.map((one) => one.id)])];
    return ids.flatMap((id): AssignmentChange[] => {
        const was = before.find((one) => one.id === id);
        const now = after.find((one) => one.id === id);

        if (isDeepStrictEqual(was, now)) {
            return [];
        }

        return [{ id, ...(was ? { before: was } : {}), ...(now ? { after: now } : {}) }];
    });
}

/**
 * The Undo of an entry's assignment changes: each goes back to its before. One already back needs nothing; one changed
 * again since refuses the Undo with `item-changed`, as an item does.
 */
export function revertAssignments(record: MeetingRecord, changes: AssignmentChange[]): void {
    const current = (id: string) => record.speakers.assignments?.find((one) => one.id === id);
    const pending = changes.filter((change) => !isDeepStrictEqual(current(change.id), change.before));
    const since = pending.filter((change) => !isDeepStrictEqual(current(change.id), change.after));

    if (since.length > 0) {
        throw new MeetingsConflictError(
            "item-changed",
            `the speaker assignment ${since.map((change) => change.id).join(", ")} of ${record.id} changed again after the decision this Undo names; nothing was undone`
        );
    }

    if (pending.length === 0) {
        return;
    }

    let next = [...(record.speakers.assignments ?? [])];

    for (const change of pending) {
        next = next.filter((one) => one.id !== change.id);

        if (change.before) {
            next.push(change.before);
        }
    }

    next.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));

    if (next.length > 0) {
        record.speakers.assignments = next;
    } else {
        delete record.speakers.assignments;
    }
}

/** Why the plan offers a stretch besides the assigned ones (G-SPK-5): never "sounds the same". */
export const ASSIGN_REACH_REASONS = ["hint-range", "present-set"] as const;

/** A stretch an assignment may also reach: the same label's lines there, which a person can play and pick. */
export interface AssignReachStretch {
    label: string;
    fromSec: number;
    toSec: number;
    /** The label's lines in it that the assignment does not cover yet. */
    lines: number;
    why: (typeof ASSIGN_REACH_REASONS)[number];
    /** How many of those lines a person's answer already gave to someone else (`assignmentConflicts`); absent at 0. */
    answered?: number;
}

/** A stretch an assignment covers where a person's own answer already named someone else. */
export interface AssignConflict {
    /** The confirmed speaker range that holds the answer. */
    item: string;
    label: string;
    fromSec: number;
    toSec: number;
    /** Who the answer named. */
    speaker: string;
    /** The label's lines both cover; 0 when no transcript was read and only the spans overlap. */
    lines: number;
}

const samePerson = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();

/**
 * The answers an assignment would override (I1 of the 2026-11-24 pass): each speaker range a person confirmed for
 * someone else whose lines of the same label lie inside an assigned stretch. An assignment is applied after the
 * items' ranges, so without this a wide stretch silently replaces a listen answer. A range an agent or a rule
 * confirmed is no conflict: a person's assignment is meant to win over it.
 */
export function assignmentConflicts(options: {
    record: MeetingRecord;
    transcript?: readonly TranscriptEntry[];
    assigned: readonly Assigned[];
}): AssignConflict[] {
    const { record, transcript, assigned } = options;
    const conflicts: AssignConflict[] = [];

    for (const item of record.items) {
        if (
            item.kind !== "speaker-range" ||
            item.status !== "confirmed" ||
            !item.speaker ||
            !isPersonActor(item.decision?.actor?.kind)
        ) {
            continue;
        }

        const answered = [item.speaker, ...(item.segments ?? []).map((segment) => segment.speaker)];

        for (const one of assigned) {
            const fromSec = Math.max(item.fromSec, one.fromSec) - LINE_AT_TOLERANCE_SEC;
            const toSec = Math.min(item.toSec, one.toSec) + LINE_AT_TOLERANCE_SEC;

            const agrees = (name: string) => one.person !== undefined && samePerson(name, one.person);

            if (one.label !== item.label || toSec < fromSec || answered.every(agrees)) {
                continue;
            }

            // The saved answer per line: the segments split only the line at the range's start; every other line
            // carries item.speaker. Only a line whose answer is someone else is overridden.
            const segments = item.segments ?? [];
            const answerOf = (line: TranscriptEntry): string[] =>
                segments.length > 0 && Math.abs((line.startSec ?? 0) - item.fromSec) <= LINE_AT_TOLERANCE_SEC
                    ? segments.map((segment) => segment.speaker)
                    : [item.speaker ?? ""];
            const lines = transcript?.filter(
                (line, index) =>
                    line.speaker === item.label &&
                    line.startSec !== undefined &&
                    line.startSec >= fromSec &&
                    line.startSec <= toSec &&
                    (one.transcriptLine === undefined || one.transcriptLine === index) &&
                    !answerOf(line).every(agrees)
            ).length;

            if (lines === 0) {
                continue;
            }

            conflicts.push({
                item: item.id,
                label: item.label,
                fromSec: item.fromSec,
                toSec: item.toSec,
                speaker: item.speaker,
                lines: lines ?? 0,
            });
        }
    }

    return conflicts;
}

/** A conflict as the plan, the command and the window say it. */
export function assignConflictText(conflict: AssignConflict, person: string | undefined): string {
    const instead =
        person === undefined
            ? "this says that several voices speak there"
            : `this gives it to ${person.trim()} instead`;
    return `${assignmentText(conflict)} is ${conflict.speaker} by a person's answer (${conflict.item}): ${instead}`;
}

/**
 * What an assignment may also reach (R22 "This also affects", G-SPK-5): the same label inside the attendance hint
 * range that holds the assigned stretch (the engine's own evidence that those lines are one voice), and the same
 * label in the other sections with the same people present. Each with the lines it would move.
 */
export function assignmentReach(options: {
    record: MeetingRecord;
    transcript: readonly TranscriptEntry[];
    hints: readonly SpeakerHint[];
    assigned: readonly SpeakerAssignment[];
}): AssignReachStretch[] {
    const { record, transcript, assigned } = options;
    const covered = ({ speaker: label, startSec: atSec }: TranscriptEntry, index: number) =>
        atSec !== undefined && assigned.some((one) => assignmentCovers(one, { label, atSec, index }));
    const linesOf = (label: string, fromSec: number, toSec: number) =>
        transcript.filter(
            (line, index) =>
                line.speaker === label &&
                line.text.trim() &&
                line.startSec !== undefined &&
                line.startSec >= fromSec &&
                line.startSec <= toSec &&
                !covered(line, index)
        ).length;
    const reach: AssignReachStretch[] = [];
    const offer = (stretch: AssignReachStretch, person: string) => {
        const known = reach.some(
            (one) => one.label === stretch.label && one.fromSec === stretch.fromSec && one.toSec === stretch.toSec
        );

        if (stretch.lines > 0 && !known) {
            const answered = assignmentConflicts({ record, transcript, assigned: [{ ...stretch, person }] })
                .map((conflict) => conflict.lines)
                .reduce((sum, lines) => sum + lines, 0);
            reach.push(answered > 0 ? { ...stretch, answered } : stretch);
        }
    };
    const sections = record.sections ?? [];
    const setOf = (present: string[]) => [...present].sort().join("\n");

    for (const one of assigned) {
        // Several voices on one line say nothing about the other lines of its label.
        if (one.person === undefined) {
            continue;
        }

        for (const hint of options.hints) {
            if (!("ranges" in hint) || hint.label !== one.label) {
                continue;
            }

            for (const range of hint.ranges) {
                if (range.fromSec <= one.toSec && one.fromSec <= range.toSec) {
                    const lines = linesOf(one.label, range.fromSec, range.toSec);
                    offer(
                        { label: one.label, fromSec: range.fromSec, toSec: range.toSec, lines, why: "hint-range" },
                        one.person
                    );
                }
            }
        }

        const home = sections.find((section) => section.fromSec <= one.fromSec && one.fromSec <= section.toSec);

        if (!home) {
            continue;
        }

        for (const section of sections) {
            if (section === home || setOf(section.present) !== setOf(home.present)) {
                continue;
            }

            const lines = linesOf(one.label, section.fromSec, section.toSec);
            offer(
                { label: one.label, fromSec: section.fromSec, toSec: section.toSec, lines, why: "present-set" },
                one.person
            );
        }
    }

    return reach.sort((a, b) => a.fromSec - b.fromSec || a.label.localeCompare(b.label));
}

/**
 * G-PPL-4: a rename to a name another label holds already makes both labels one person. The words a plan shows, or
 * nothing.
 */
export function renameJoinsWarning(record: MeetingRecord, label: string, name: string): string | undefined {
    const key = name.trim().normalize("NFC").toLowerCase();
    const others = Object.entries(record.speakers.labels)
        .filter(([other, named]) => other !== label && named.trim().normalize("NFC").toLowerCase() === key)
        .map(([other]) => other);

    if (others.length === 0) {
        return undefined;
    }

    return `${others.join(", ")} ${others.length === 1 ? "is" : "are"} named ${name.trim()} already: ${label} and ${others.join(", ")} become one person`;
}
