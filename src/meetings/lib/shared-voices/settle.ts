import { join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import {
    MEETING_UNCHANGED,
    type MeetingRecord,
    type MeetingStore,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { ANSWER_LOG_FILE, roundRunning } from "../answer-log";
import type { JournalEntry } from "../decision-actions";
import { KeptDetections, type KeptVoices } from "../engine/diarization/KeptDetections";
import { groupAnonymousVoices, sharedVoiceRule, voiceLikeness } from "../engine/identity/SharedVoices";
import { resolveUnknownVoices, resolveVoiceWitnesses } from "../engine/learning/guess-sources";
import { samePerson } from "../engine/learning/heard-voice";
import { wholeVoicesOf } from "../engine/learning/whole-voices";
import type { VoiceFinding } from "../engine/words/finding";
import { resolveEngineRun } from "../engine-jobs/setting";
import type { QuestionItem } from "../questions";
import { type VoicePlace, VoicesApart } from "./apart";
import { answeredWith, type SharedVoice, sharedVoiceOf, shareQuestion, waitsElsewhere } from "./evidence";
import { type GroupMember, planGroup, type SharedChange } from "./plan";
import { type MeetingVoice, meetingVoices } from "./read";

const { log } = logger.scoped("meetings-shared-voices");

type ReadKept = (record: MeetingRecord) => Promise<KeptVoices[]>;

/** A question of a voice that still asks or waits, or that nobody answered with a person. */
const undecided = (question: QuestionItem) => question.status === "suggested" || waitsElsewhere(question);

/** The facts of two meetings that say two voices are two people: other names, or a name that one of them rules out. */
function factsApart(a: VoiceFinding, b: VoiceFinding): boolean {
    const people = (finding: VoiceFinding, says: "is" | "is-not") =>
        (finding.facts ?? []).flatMap((fact) => (fact.says === says ? [fact.person] : []));
    const has = (names: string[], person: string) => names.some((name) => sameName(name, person));
    const [isA, isB] = [people(a, "is"), people(b, "is")];
    return (
        (isA.length > 0 && isB.length > 0 && !isA.some((person) => has(isB, person))) ||
        isA.some((person) => has(people(b, "is-not"), person)) ||
        isB.some((person) => has(people(a, "is-not"), person))
    );
}

/** Whether a record is the copy of another recording, which exists to compare two ways of work. */
export function isCopy(store: MeetingStore, record: MeetingRecord): boolean {
    try {
        return voiceRootMeeting(store, record) !== record.id;
    } catch (error) {
        log.debug(
            { error, meeting: record.id },
            "the origin of a copied record does not read, so its voices join none"
        );
        return true;
    }
}

/** A voice that nobody knows for sure: no name at all, or a guess that asks or waits. */
const isOpenVoice = ({ person, question, seconds }: MeetingVoice) =>
    seconds >= sharedVoiceRule.minSeconds && (person === undefined || (question !== undefined && undecided(question)));

/** The answer is in, here or in the meeting that asked, and the next run says whom the lines show. */
const isAnswered = ({ question }: MeetingVoice) =>
    question !== undefined && (answeredWith(question) ?? sharedVoiceOf(question)?.askedIn?.answer) !== undefined;

/**
 * The voices of all meetings that nobody knows for sure. A copy of a recording exists to compare two ways of work, so it
 * takes no part. `answered` adds the voices whose question has an answer that no run has seen yet.
 */
export async function openVoices(options: {
    store: MeetingStore;
    records?: readonly MeetingRecord[];
    kept?: ReadKept;
    answered?: boolean;
    /** Also the voices that somebody knows by now, for an undo that was printed while they were unknown. */
    known?: boolean;
}): Promise<MeetingVoice[]> {
    const { store } = options;
    const kept = options.kept ?? ((record) => KeptDetections.of(store.folder(record.id)).heard());
    const voices: MeetingVoice[] = [];
    for (const record of options.records ?? store.list()) {
        // Most records have no such voice, and the vectors are the expensive part.
        if (record.items.some(({ evidence }) => evidence?.voiceGroup !== undefined) && !isCopy(store, record)) {
            const heard = meetingVoices(record, await kept(record));
            voices.push(...(options.known ? heard : heard.filter(isOpenVoice)));
        }
    }

    return options.answered ? voices : voices.filter((voice) => !isAnswered(voice));
}

/**
 * The other meetings where a voice that nobody knows for sure sounds like one that the facts of this meeting name
 * (ADR 0125), and shows another name or none. A fact saves no sample, so the look for a changed sample (ADR 0123) does not
 * see it. The comparison is the one of a shared voice, and the run that follows names or refuses by the engine's rules.
 */
export async function meetingsOfNamedVoices(
    options: Pick<SettleOptions, "store" | "config" | "kept"> & { meeting: string }
): Promise<string[]> {
    const { store, config, kept, meeting } = options;
    const record = store.read(meeting);
    const named =
        record && resolveVoiceWitnesses(config).value === "teach"
            ? wholeVoicesOf(store, record, { answers: false, facts: true })
            : [];
    if (named.length === 0) {
        return [];
    }

    const same = samePerson(new PeopleBook({ storage: store.storage }).read().merges);
    const open = await openVoices({ store, ...(kept ? { kept } : {}) });
    const hears = (voice: MeetingVoice) =>
        voice.meeting !== meeting &&
        named.some(({ sample, model, seconds }) => {
            const { name } = sample.owner;
            const denied = voice.finding.facts?.some(({ says, person }) => says === "is-not" && same(person, name));
            return (
                !denied &&
                !(voice.person && same(voice.person, name)) &&
                voiceLikeness(voice, {
                    meeting,
                    recording: sample.sourceSha,
                    voice: sample.id,
                    seat: sample.seat,
                    // A sample names its model as `campplus:<digest>`, a kept voice by the digest alone.
                    encoder: model.slice(model.indexOf(":") + 1),
                    vector: sample.embedding,
                    seconds,
                }) >= sharedVoiceRule.from
            );
        });
    return [...new Set(open.filter(hears).map((voice) => voice.meeting))];
}

/** The voices that are one unknown person in two meetings or more. */
export function sharedGroups(store: MeetingStore, voices: readonly MeetingVoice[]): MeetingVoice[][] {
    const told = new VoicesApart(store.root).check();
    return groupAnonymousVoices(voices, {
        apart: (a, b) => told(a, b) || factsApart(a.finding, b.finding),
    }).filter((group) => new Set(group.map(({ meeting }) => meeting)).size > 1);
}

const memberOf = ({ meeting, voice, seconds, question }: MeetingVoice): GroupMember => ({
    meeting,
    voice,
    seconds,
    ...(question ? { item: question } : {}),
});

/** The group that the question of a voice knows, as the records of its meetings are now. */
function linkedGroup(store: MeetingStore, question: QuestionItem): GroupMember[] {
    const records = new Map<string, MeetingRecord | undefined>();
    return (sharedVoiceOf(question)?.voices ?? []).flatMap((voice): GroupMember[] => {
        if (!records.has(voice.meeting)) {
            records.set(voice.meeting, store.read(voice.meeting));
        }

        const record = records.get(voice.meeting);
        const item = record?.items.find((one) => one.id === voice.question);
        return record ? [{ ...voice, ...(item?.kind === "question" ? { item } : {}) }] : [];
    });
}

/** Whether a run comes by itself to a meeting whose voice got its name in another one. */
export function rerunsIn(store: MeetingStore, config: MeetingsConfig): (meeting: string) => boolean {
    return (meeting) => {
        const record = store.read(meeting);
        return record !== undefined && resolveEngineRun({ record, config }).otherMeetings.value === "guess";
    };
}

/**
 * Whether the question that another one is to wait for asks now, or has the answer that goes with the link. The plan is
 * older than the write, and in between somebody can skip that question.
 */
function stillAsks(store: MeetingStore, { meeting, question, answer }: NonNullable<SharedVoice["askedIn"]>): boolean {
    const item = store.read(meeting)?.items.find((one) => one.id === question);
    return (
        item?.kind === "question" &&
        (answer === undefined ? item.status === "suggested" : answeredWith(item) === answer)
    );
}

/** The voice that a question of a meeting asks about, for the statements of who is not whom. */
type PlaceOf = (meeting: string, question: string) => VoicePlace | undefined;

function placesOf(voices: readonly MeetingVoice[]): PlaceOf {
    const places = new Map(
        voices.flatMap((voice) => (voice.question ? [[`${voice.meeting}/${voice.question.id}`, voice] as const] : []))
    );
    return (meeting, question) => places.get(`${meeting}/${question}`);
}

/** Writes the changes, one record at a time. Answers the meetings that changed. */
async function apply(options: {
    store: MeetingStore;
    changes: readonly SharedChange[];
    mayClose: (meeting: string) => boolean;
    placeOf: PlaceOf;
    /** Writes down a meeting that has to compare its voice again, before its record or a later one can fail. */
    owe?: (meetings: readonly string[]) => Promise<void>;
}): Promise<string[]> {
    const { store, changes, mayClose, placeOf, owe } = options;
    const told = new VoicesApart(store.root);
    const changed = new Set<string>();
    // The questions that ask are written first, so a waiting link finds its asker open.
    const [waiting, asking] = [true, false].map((waits) =>
        changes.filter((change) => Boolean(change.shared?.askedIn) === waits)
    );
    const batches = [asking!, waiting!].flatMap((batch) => [...Map.groupBy(batch, (change) => change.meeting)]);
    for (const [meeting, own] of batches) {
        let wrote = false;

        if (own.some(({ rerun }) => rerun)) {
            await owe?.([meeting]);
        }

        const write = (apart?: (a: VoicePlace, b: VoicePlace) => boolean) =>
            store.update(
                meeting,
                { command: "suggest", change: "one question for a voice of several meetings" },
                (record) => {
                    for (const { question, shared } of own) {
                        const item = record.items.find((one) => one.id === question);
                        // Somebody may have answered it since the plan was made.
                        if (item?.kind !== "question" || !undecided(item)) {
                            continue;
                        }

                        if (
                            shared?.askedIn &&
                            ((item.status === "suggested" && !mayClose(meeting)) || !stillAsks(store, shared.askedIn))
                        ) {
                            continue;
                        }

                        const voice = shared?.askedIn && placeOf(meeting, question);
                        const asker = shared?.askedIn && placeOf(shared.askedIn.meeting, shared.askedIn.question);
                        if (voice && asker && apart?.(voice, asker)) {
                            continue;
                        }

                        const next = structuredClone(item);
                        shareQuestion(next, shared);
                        if (!Bun.deepEquals(next, item)) {
                            Object.assign(item, next);
                            wrote = true;
                        }
                    }

                    return wrote ? undefined : MEETING_UNCHANGED;
                }
            );

        // A waiting link is written under the lock of the statements, so none is saved between the check and the write.
        // Always this lock first, then the record's.
        await (own.some(({ shared }) => shared?.askedIn) ? told.holding(write) : write());

        if (wrote) {
            changed.add(meeting);
        }
    }

    return [...changed];
}

export interface SettleOptions {
    store: MeetingStore;
    config: MeetingsConfig;
    /** Whether somebody may look at the open questions now. Then none is closed. */
    inUse?: () => boolean;
    kept?: ReadKept;
}

/**
 * Brings the questions about unknown voices of all meetings in line: one question for each person, in one meeting. It
 * reads only what is saved. Answers the meetings that changed. An engine run calls it at its end, and it never throws,
 * because a run that found its names must not fail over this.
 */
export async function settleSharedVoices(options: SettleOptions): Promise<string[]> {
    const { store, config, inUse } = options;
    try {
        const records = store.list();
        const groups =
            resolveUnknownVoices(config).value === "once"
                ? sharedGroups(store, await openVoices({ ...options, records }))
                : [];
        const rerun = rerunsIn(store, config);
        const changes = groups.flatMap((group) => planGroup(group.map(memberOf), { rerun }));
        const planned = new Set(changes.map(({ meeting, question }) => `${meeting}/${question}`));
        for (const record of records) {
            for (const item of record.items) {
                const shared = item.kind === "question" ? sharedVoiceOf(item) : undefined;
                if (
                    item.kind === "question" &&
                    shared &&
                    undecided(item) &&
                    !planned.has(`${record.id}/${item.id}`) &&
                    // Its answer is in another meeting, and the run that compares the voice again decides.
                    !(shared.askedIn?.answer && rerun(record.id))
                ) {
                    changes.push({ meeting: record.id, question: item.id, shared: undefined });
                }
            }
        }

        // No `owe` here: openVoices leaves out every voice that has an answer, and only such a voice makes a plan ask
        // for a run. So the end of a run never starts another run from here.
        const changed = await apply({
            store,
            changes,
            mayClose: (meeting) => !inUse?.() && !roundRunning(join(store.folder(meeting), ANSWER_LOG_FILE)),
            placeOf: placesOf(groups.flat()),
        });
        log.debug({ groups: groups.length, changed: changed.length }, "looked for one voice in several meetings");
        return changed;
    } catch (error) {
        log.warn({ error }, "the unknown voices of the meetings were not compared, so each meeting asks for itself");
        return [];
    }
}

/**
 * A person answered, skipped or took back the answer of a question that asks for several meetings. The next meeting asks,
 * or the others get to know that the answer is there. Answers the meetings that have to compare their voice again.
 */
export async function settleAfterDecision(
    options: Pick<SettleOptions, "store" | "config" | "kept"> & {
        owe?: (meetings: readonly string[]) => Promise<void>;
    },
    entry: JournalEntry
): Promise<string[]> {
    const { store, config, kept, owe } = options;
    const record = store.read(entry.meeting);
    const asked = entry.changes.flatMap(({ id }) => {
        const item = record?.items.find((one) => one.id === id);
        return item?.kind === "question" && sharedVoiceOf(item) ? [item] : [];
    });
    const again: string[] = [];
    for (const question of asked) {
        const members = linkedGroup(store, question);
        const changes = planGroup(members, { rerun: rerunsIn(store, config) });
        const records = [...new Set(members.map(({ meeting }) => meeting))].flatMap((id) => store.read(id) ?? []);
        const voices = await openVoices({ store, records, answered: true, known: true, ...(kept ? { kept } : {}) });
        await apply({ store, changes, mayClose: () => true, placeOf: placesOf(voices), ...(owe ? { owe } : {}) });
        again.push(...changes.flatMap(({ meeting, rerun }) => (rerun ? [meeting] : [])));
    }

    return [...new Set(again)];
}
