import type { PeopleMerge } from "@genesiscz/utils/meetings/people-book";
import { isPersonActor, type MeetingItem, type MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MeetingRule } from "@genesiscz/utils/meetings/rules";
import { isObject } from "@genesiscz/utils/object";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { mergeMatcher } from "../../speaker-scores";
import { lendsItsName } from "../identity/MainVoice";
import type { Hearing } from "../input/RecordingObservations";

/**
 * What a finish run heard on the line of a speaker range (`evidence.heardVoice`): the anonymous voice group that
 * speaks most of it, and the person whom the lines named by ear give that group.
 */
export interface HeardVoice {
    readonly group: string;
    readonly earNamed?: string;
}

/** A group id is a SHA-256. Its start tells the few voices of one meeting apart and keeps the record small. */
const GROUP_ID = 16;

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
        if (!main || !lendsItsName(main)) {
            continue;
        }

        const label = input.transcript[index]?.speaker;
        for (const one of input.assignments ?? []) {
            if (one.label === label && one.fromSec <= fromSec && one.toSec >= fromSec) {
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
    return main && lendsItsName(main)
        ? { group: main.group.slice(0, GROUP_ID), ...(earNamed ? { earNamed } : {}) }
        : undefined;
}

function storedVoice(item: MeetingItem): HeardVoice | undefined {
    const stored = item.evidence?.heardVoice;
    if (!isObject(stored) || typeof stored.group !== "string") {
        return undefined;
    }

    return { group: stored.group, ...(typeof stored.earNamed === "string" ? { earNamed: stored.earNamed } : {}) };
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
    for (const voice of voices) {
        const votes = items.flatMap((one) => (storedVoice(one)?.group === voice.group ? (voteOf(one) ?? []) : []));
        const owner = voice.earNamed ?? majority(answer ? [...votes, answer] : votes, same);
        if (owner && !same(owner, person)) {
            return owner;
        }
    }

    return undefined;
}
