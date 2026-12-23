import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { isObject } from "@genesiscz/utils/object";
import type { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import type { Seat } from "../../sound";
import { mergeMatcher } from "../../speaker-scores";
import { provesItsVoice } from "../identity/LineVoice";
import { lendsItsName } from "../identity/MainVoice";
import type { Hearing, SideActivity } from "../input/RecordingObservations";
import { type CleanWindow, stretchOf, type VoiceStretch, windowKey } from "./material";

/**
 * What a finish run heard on the line of a speaker range (`evidence.heardVoice`): the anonymous voice group that
 * speaks most of it, and the person whom the lines named by ear give that group.
 */
export interface HeardVoice {
    readonly group: string;
    readonly earNamed?: string;
}

/** A line whose voice the sampler offers as a sample: its side and its span. */
export interface HeardLine {
    readonly seat: Seat;
    readonly fromSec: number;
    readonly toSec: number;
    /** The part of the line that the sample is cut from. Absent when the whole line is one clean voice. */
    readonly stretch?: Pick<VoiceStretch, "fromSec" | "toSec">;
}

/** What the recording stage of a finish heard in one meeting, by transcript index. */
export interface HeardMeeting {
    /** Only the lines with a clean window: a line named by ear gives a sample from these alone. */
    readonly cleanWindows: ReadonlyMap<number, HeardLine>;
    /** The voice that speaks most of each heard line. */
    readonly mains: ReadonlyMap<number, HeardVoice>;
}

/** A group id is a SHA-256. Its start tells the few voices of one meeting apart and keeps the record small. */
const GROUP_ID = 16;

/** A voice group as an item of the record names it. */
export function voiceId(group: string): string {
    return group.slice(0, GROUP_ID);
}

export interface Vote {
    readonly person: string;
    /** One act of a person. An answer that named twenty lines is one act, so it never outvotes a second answer. */
    readonly act: string;
}

/** One person under two names of the people book is one person. */
export function samePerson(merges: readonly PeopleMerge[]) {
    const merged = mergeMatcher(merges);
    return (a: string, b: string) => sameName(a, b) || merged(a, b);
}

/** The person with the most acts. A tie names nobody. */
export function majority(votes: readonly Vote[], same: (a: string, b: string) => boolean): string | undefined {
    const people: Array<{ person: string; acts: Set<string> }> = [];
    for (const { person, act } of votes) {
        const known = people.find((one) => same(one.person, person));
        if (known) {
            known.acts.add(act);
        } else {
            people.push({ person, acts: new Set([act]) });
        }
    }

    const [first, second] = people.sort((a, b) => b.acts.size - a.acts.size);
    return first && first.acts.size > (second?.acts.size ?? 0) ? first.person : undefined;
}

/** The person whom the line assignments (lines a person named by ear) give each voice group of the recording. */
export function earNamedVoices(input: {
    assignments: MeetingRecord["speakers"]["assignments"];
    hearings: readonly Hearing[];
    transcript: readonly Pick<TranscriptEntry, "speaker">[];
    merges: readonly PeopleMerge[];
}): Map<string, string> {
    const same = samePerson(input.merges);
    const votes = new Map<string, Vote[]>();
    for (const { index, fromSec, main } of input.hearings) {
        if (!main || !provesItsVoice(main)) {
            continue;
        }

        const label = input.transcript[index]?.speaker;
        for (const one of input.assignments ?? []) {
            if (one.person && one.label === label && one.fromSec <= fromSec && one.toSec >= fromSec) {
                votes.set(main.group, [...(votes.get(main.group) ?? []), { person: one.person, act: one.id }]);
            }
        }
    }

    return new Map(
        [...votes].flatMap(([group, own]) => {
            const person = majority(own, same);
            return person ? [[group, person] as const] : [];
        })
    );
}

export function heardVoiceOf(hearing: Hearing): HeardVoice | undefined {
    const { main, earNamed } = hearing;
    return main && provesItsVoice(main) ? { group: voiceId(main.group), ...(earNamed ? { earNamed } : {}) } : undefined;
}

/** Whether the sampler offers a part of the line that is not spoken by the voice that leads the line. */
export function offersAnotherVoice({ window, wholeVoice, main }: Hearing): boolean {
    return !!window && !wholeVoice && !(main && lendsItsName(main) && main.group === window.group);
}

/**
 * What the other side does in the seconds of a line's sample. That side can speak in the line and be silent in the part
 * that the sampler offers, so the part is asked on its own.
 */
export function oppositeOfSample(
    { window, wholeVoice, opposite }: Pick<Hearing, "window" | "wholeVoice" | "opposite">,
    other: SideActivity | undefined
): Hearing["opposite"] {
    return window && !wholeVoice && opposite !== "clear" ? other?.(window) : opposite;
}

/** The proof of a line's offered sample. It binds the offered seconds, so a whole line cannot claim a part's proof. */
export function sampleProof(
    { side, wholeVoice }: Pick<Hearing, "side" | "wholeVoice">,
    { fromSec, toSec, group }: NonNullable<Hearing["window"]>,
    { sourceSha, lineKey, channel }: { sourceSha: string; lineKey: string; channel: 0 | 1 }
): CleanWindow {
    const track = side === "mic" ? ("source-mic" as const) : ("source-call" as const);
    const cut = { fromSec, toSec, seat: side, track, sourceSha };
    return wholeVoice
        ? windowKey(cut, lineKey, channel)
        : { key: windowKey(cut, lineKey, channel, "stretch"), fromSec, toSec, group: voiceId(group) };
}

function storedVoice(item: MeetingItem): HeardVoice | undefined {
    const stored = item.evidence?.heardVoice;
    if (!isObject(stored) || typeof stored.group !== "string") {
        return undefined;
    }

    return { group: stored.group, ...(typeof stored.earNamed === "string" ? { earNamed: stored.earNamed } : {}) };
}

export function heardMeetingOf(hearings: readonly Hearing[]): HeardMeeting {
    return {
        cleanWindows: new Map(
            hearings.flatMap((row) =>
                row.cleanWindow
                    ? [
                          [
                              row.index,
                              {
                                  seat: row.side,
                                  fromSec: row.fromSec,
                                  toSec: row.toSec,
                                  ...(typeof row.cleanWindow === "string" ? {} : { stretch: row.cleanWindow }),
                              },
                          ] as const,
                      ]
                    : []
            )
        ),
        mains: new Map(
            hearings.flatMap((row) => {
                const voice = heardVoiceOf(row);
                return voice ? [[row.index, voice] as const] : [];
            })
        ),
    };
}

/** The person a person's decision gives a range, with the act that did it. */
export function voteOf(item: MeetingItem): Vote | undefined {
    if (item.kind !== "speaker-range" || item.status !== "confirmed" || !item.speaker || item.voices) {
        return undefined;
    }

    const decided = isPersonActor(item.decision?.actor?.kind) || item.rules.includes(MeetingRule.User);
    return decided ? { person: item.speaker, act: item.decision?.token ?? item.decidedAt ?? item.id } : undefined;
}

/**
 * Whether the voice of an item's stretch is not the voice that leads the line in the ranges of the same line. The
 * answer names who speaks the line, so another voice's stretch teaches nothing.
 */
export function stretchLeavesLead(items: readonly MeetingItem[], id: string): boolean {
    const item = items.find((one) => one.id === id);
    const stretch = stretchOf(item);
    if (!item || !stretch) {
        return false;
    }

    const line = item.evidence?.transcriptLine;
    const ranges = new Set([id, ...(item.kind === "question" ? item.decides : [])]);
    return items.some((one) => {
        const lead = ranges.has(one.id) && one.evidence?.transcriptLine === line ? storedVoice(one) : undefined;
        return !!lead && lead.group !== stretch.group;
    });
}

/**
 * Who else owns the voice that a confirmed line would teach: the person of the lines named by ear, else the majority
 * of the answers about that voice, when that is somebody else. Undefined when nothing contradicts the name. One confirmed line in three of a many-line answer carries a wrong name, and its sample would
 * teach that voice in every later meeting.
 */
export function contradictingPerson(input: {
    items: readonly MeetingItem[];
    /** The item that a sample names: a range, or the question that decided its ranges. */
    item: string;
    /** The answer that is about to teach the voice. Absent for a sample read back: the record holds its answer. */
    answer?: Vote;
    merges: readonly PeopleMerge[];
}): string | undefined {
    const { items, answer } = input;
    const same = samePerson(input.merges);
    const decided = items.find((one) => one.id === input.item);
    const lines = new Set([input.item, ...(decided?.kind === "question" ? (decided.decides ?? []) : [])]);
    const person = answer?.person ?? items.flatMap((one) => (lines.has(one.id) ? (voteOf(one) ?? []) : []))[0]?.person;
    if (!person) {
        return undefined;
    }

    const voices = items.flatMap((one) => (lines.has(one.id) ? (storedVoice(one) ?? []) : []));
    const stretch = stretchOf(decided);
    // The range of an asked line can miss its voice, and the stretch of the question still names it.
    if (stretch && !voices.some((voice) => voice.group === stretch.group)) {
        voices.push(
            items
                .flatMap((one) => storedVoice(one) ?? [])
                .find((voice) => voice.group === stretch.group && voice.earNamed) ?? { group: stretch.group }
        );
    }

    for (const voice of voices) {
        const votes = items.flatMap((one) => (storedVoice(one)?.group === voice.group ? (voteOf(one) ?? []) : []));
        const owner = voice.earNamed ?? majority(answer ? [...votes, answer] : votes, same);
        if (owner && !same(owner, person)) {
            return owner;
        }
    }

    return undefined;
}

/** The transcript lines a decided range is about: its own line for one second, else the lines of its label inside. */
export function linesOfRange(
    item: Extract<MeetingItem, { kind: "speaker-range" }>,
    transcript: TranscriptLines
): number[] {
    if (item.fromSec !== item.toSec) {
        return transcript
            .startingBetween(item.fromSec, item.toSec)
            .flatMap(({ entry, index }) => (entry.speaker === item.label ? [index] : []));
    }

    const line = item.evidence?.transcriptLine;
    const found = transcript.resolve(
        { atSec: item.fromSec, ...(typeof line === "number" ? { line } : {}) },
        (entry) => entry.speaker === item.label
    );
    return found.kind === "found" ? [found.index] : [];
}

/**
 * The rule of `contradictingPerson` for one line, with the voices that a run of the recording stage hears now. A range
 * that was decided before ranges kept their voice (`evidence.heardVoice`) counts too, and no decided item changes.
 */
export function contradictedLines(input: {
    items: readonly MeetingItem[];
    transcript: TranscriptLines;
    mains: HeardMeeting["mains"];
    merges: readonly PeopleMerge[];
}): (line: number, answer: Vote) => boolean {
    const same = samePerson(input.merges);
    const votes = new Map<string, Vote[]>();
    for (const item of input.items) {
        const vote = voteOf(item);
        if (!vote || item.kind !== "speaker-range") {
            continue;
        }

        for (const line of linesOfRange(item, input.transcript)) {
            const group = input.mains.get(line)?.group;
            if (group) {
                votes.set(group, [...(votes.get(group) ?? []), vote]);
            }
        }
    }

    return (line, answer) => {
        const voice = input.mains.get(line);
        const owner = voice && (voice.earNamed ?? majority([...(votes.get(voice.group) ?? []), answer], same));
        return !!owner && !same(owner, answer.person);
    };
}
