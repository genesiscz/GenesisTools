import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { Finding } from "./findings";
import { recordPeople } from "./listen-answers";
import { assignedTo, standingAssignment } from "./speaker-assign";

/** The lines of one label on which a person said "not this person", and everybody whom that took off them. */
export interface RefusedNames {
    label: string;
    fromSec: number;
    toSec: number;
    /** The one line, when the range keeps its address. */
    line?: number;
    people: string[];
}

/** Whether an item's last decision is a person's "not this person", or "none of these" to the question about it. */
function refusedByPerson(item: MeetingItem): item is Extract<MeetingItem, { kind: "speaker-range" }> {
    const action = item.decision?.entry?.action;
    return (
        item.kind === "speaker-range" &&
        item.status === "rejected" &&
        isPersonActor(item.decision?.actor?.kind) &&
        // A split or a new plan also closes a range, and says nothing about who speaks there.
        (action === "reject" || action === "answer")
    );
}

/**
 * Whom a person took off which lines. A refused range names nobody any more, but another range over the same line, the
 * source's own label or the next run can still give that name. So the refusal is about the line, for every reader.
 * "None of these" also takes off everybody whom the question offered. With `nameOf` each name is there twice, as stored
 * and as the meeting shows it after a rename or a merge.
 */
export function refusedNames(
    record: Pick<MeetingRecord, "items">,
    nameOf: (name: string) => string = (name) => name
): RefusedNames[] {
    const offered = new Map(
        record.items.flatMap((item) => (item.kind === "question" ? [[item.id, item.choices] as const] : []))
    );
    return record.items.flatMap((item): RefusedNames[] => {
        if (!refusedByPerson(item)) {
            return [];
        }

        const question = item.decision?.entry?.action === "answer" ? item.decision.entry.question : undefined;
        const names = [...(item.speaker ? [item.speaker] : []), ...((question && offered.get(question)) || [])];
        const people = [...new Set(names.flatMap((name) => [name, nameOf(name)]))];
        const line = item.fromSec === item.toSec ? item.evidence?.transcriptLine : undefined;
        return people.length > 0
            ? [
                  {
                      label: item.label,
                      fromSec: item.fromSec,
                      toSec: item.toSec,
                      ...(typeof line === "number" ? { line } : {}),
                      people,
                  },
              ]
            : [];
    });
}

/** Whether a person took this name off this line. */
export function refusedOnLine(
    refused: readonly RefusedNames[],
    line: { label: string; atSec: number; index?: number },
    name: string,
    same: (a: string, b: string) => boolean = sameName
): boolean {
    return refused.some(
        (one) =>
            one.label === line.label &&
            one.fromSec <= line.atSec &&
            one.toSec >= line.atSec &&
            (one.line === undefined || line.index === undefined || one.line === line.index) &&
            one.people.some((person) => same(person, name))
    );
}

/** What takes every name off some lines: the ranges to refuse, and those to add first, because no range has that name alone. */
export interface LineRefusals {
    items: string[];
    findings: Finding[];
    /** The lines whose name a person decided, or several lines share as one decision. They stay as they are. */
    decided: Array<{ line: number; name: string }>;
}

/**
 * How "it is none of these people" is said of lines, with the decisions that exist: "not this person" for every name
 * that the line shows or would show next. A range over several lines says something about the others too, so the line
 * gets a range of its own to refuse, and so does a name that the source wrote.
 */
export function lineRefusals(
    record: MeetingRecord,
    transcript: readonly TranscriptEntry[],
    lines: readonly number[]
): LineRefusals {
    const plan: LineRefusals = { items: [], findings: [], decided: [] };
    const refused = refusedNames(record);
    const people = recordPeople(record);
    for (const line of new Set(lines)) {
        const entry = transcript[line];
        const atSec = entry?.startSec;
        if (!entry || atSec === undefined) {
            continue;
        }

        const label = entry.speaker;
        const assigned = standingAssignment(record.speakers.assignments, { label, atSec, index: line });
        const ranges = record.items.filter(
            (item): item is Extract<MeetingItem, { kind: "speaker-range" }> =>
                item.kind === "speaker-range" &&
                item.status !== "rejected" &&
                item.label === label &&
                item.fromSec <= atSec &&
                item.toSec >= atSec &&
                (item.fromSec !== item.toSec ||
                    typeof item.evidence?.transcriptLine !== "number" ||
                    item.evidence.transcriptLine === line)
        );
        // A range of one second without a line's address covers every line of the label that starts there.
        const shared = transcript.filter((row) => row.speaker === label && row.startSec === atSec).length > 1;
        const alone = (range: (typeof ranges)[number]) =>
            range.fromSec === range.toSec && (typeof range.evidence?.transcriptLine === "number" || !shared);
        const standing = ranges.find(
            (range) => range.status === "confirmed" && (isPersonActor(range.decision?.actor?.kind) || !alone(range))
        );
        if (assigned || standing) {
            plan.decided.push({ line, name: assigned ? assignedTo(assigned) : (standing?.speaker ?? label) });
            continue;
        }

        const own = ranges.filter((range) => range.speaker && alone(range));
        plan.items.push(...own.map((range) => range.id));
        const source = record.speakers.labels[label] ?? label;
        const others = [
            ...ranges.flatMap((range) => (range.speaker && !alone(range) ? [range.speaker] : [])),
            ...(people.some((person) => sameName(person, source)) ? [source] : []),
        ];
        const said = own.flatMap((range) => range.speaker ?? []);
        for (const person of others) {
            if (
                said.some((one) => sameName(one, person)) ||
                refusedOnLine(refused, { label, atSec, index: line }, person)
            ) {
                continue;
            }

            said.push(person);
            plan.findings.push({
                kind: "speaker-range",
                label,
                from: atSec,
                to: atSec,
                line,
                speaker: person,
                // Until the refusal is saved it is a guess that nothing supports.
                confidence: 0,
                reason: "Somebody listened to this line and heard another person.",
            });
        }
    }

    return plan;
}
