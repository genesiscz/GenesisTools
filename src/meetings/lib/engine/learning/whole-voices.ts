import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import {
    isPersonActor,
    type MeetingItem,
    type MeetingRecord,
    type MeetingStore,
    voiceRootMeeting,
} from "@genesiscz/utils/meetings/record";
import { meetingVoiceOwner, type VoiceSample, voicePrintSchema } from "@genesiscz/utils/meetings/voice-library";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { LINE_AT_TOLERANCE_SEC } from "@genesiscz/utils/transcribe/lines";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { z } from "zod";
import type { JournalEntry } from "../../decision-actions";
import { DecisionJournal } from "../../decision-journal";
import { recordPeople } from "../../listen-answers";
import { hasOwnRecording } from "../../own-recording/files";
import { CALL_READINGS_FILE } from "../../own-recording/readings";
import { sharedVoiceOf } from "../../shared-voices/evidence";
import { SOUND_CLOCK_FILE } from "../../sound-clock";
import { sourceCopyDigests } from "../../source-copy";
import { sourceCopyHolder, sourceRefsOf } from "../../sources";
import { standingAssignment } from "../../speaker-assign";
import { lineOf } from "../../transcript-corrections";
import { confirmedVoices, singleSpeaker } from "../../voice-samples";
import { lendsItsName } from "../identity/MainVoice";
import type { GroupVoiceRow, Hearing } from "../input/RecordingObservations";
import type { WitnessedVoice } from "../words/MeetingVoices";
import { FACT_VOICE_KEY, type WholeVoiceTeachers, wholeVoiceTeachers } from "./guess-sources";
import { samePerson, voteOf } from "./heard-voice";

const { log } = logger.scoped("meetings-whole-voices");

/** Under this much speech a voice group is too short to teach another meeting. */
const LEAST_SECONDS = 30;

const { meeting: _meeting, confirmedAt: _confirmedAt, question: _question, ...printShape } = voicePrintSchema.shape;

const heardVoicesSchema = z.object({
    version: z.literal(1),
    voices: z.array(
        z.object({
            group: z.string().min(1),
            model: z.string().min(1),
            seconds: z.number().positive(),
            sourceSha: printShape.sourceSha,
            seat: printShape.seat,
            track: printShape.track,
            vector: printShape.embedding,
        })
    ),
    /** The transcript lines that one of `voices` leads. */
    lines: z.array(
        z.object({
            index: z.number().int().nonnegative(),
            label: z.string(),
            fromSec: printShape.fromSec,
            toSec: printShape.toSec,
            group: z.string().min(1),
            /** The voice's own speech in the line. */
            seconds: z.number().nonnegative(),
        })
    ),
    /** The voices that the facts of the meeting name (`witnesses/registry.ts`), and the digest of those facts. */
    witnessed: z
        .object({
            facts: z.string(),
            /** `sourcesDigest` when the file was kept. Absent in a file of before: it counts until the next run writes one. */
            sources: z.string().optional(),
            voices: z.array(z.object({ group: z.string().min(1), person: z.string().min(1) })),
        })
        .optional(),
});

/**
 * The long voices that a run of the recording stage heard in one meeting, with the lines each one leads. The names are
 * worked out each time the file is read: from the record's answers, and from the facts while the record still holds them.
 */
export type HeardVoices = z.infer<typeof heardVoicesSchema>;

export function heardVoicesFile(store: MeetingStore, meeting: string): string {
    return join(store.folder(meeting), "evidence", "heard-voices.json");
}

export function longVoicesOf(input: {
    voices: Iterable<GroupVoiceRow>;
    hearings: readonly Pick<Hearing, "index" | "main" | "fromSec" | "toSec">[];
    transcript: readonly Pick<TranscriptEntry, "speaker" | "startSec">[];
    /** The voices that the facts of this record name. */
    witnessed?: { record: MeetingRecord; voices: readonly WitnessedVoice[] };
}): HeardVoices {
    const voices = [...input.voices].flatMap(({ group, vector, seconds, seat, track, model, sourceSha }) =>
        model && sourceSha && seconds >= LEAST_SECONDS
            ? [{ group, model, seconds, sourceSha, seat, track, vector: [...vector] }]
            : []
    );
    const long = new Set(voices.map((voice) => voice.group));
    return {
        version: 1,
        voices,
        lines: input.hearings.flatMap(({ index, main, fromSec, toSec }) => {
            const line = input.transcript[index];
            return line && main && long.has(main.group) && lendsItsName(main)
                ? [
                      {
                          index,
                          label: line.speaker,
                          fromSec: line.startSec ?? fromSec,
                          toSec,
                          group: main.group,
                          seconds: main.seconds,
                      },
                  ]
                : [];
        }),
        ...(input.witnessed?.voices.length
            ? {
                  witnessed: {
                      facts: factsDigest(input.witnessed.record),
                      voices: input.witnessed.voices.flatMap(({ voice, person }) =>
                          long.has(voice) ? [{ group: voice, person }] : []
                      ),
                  },
              }
            : {}),
    };
}

/** What a person can change under the witnesses: who sat where, and who was there. Another list is another fact. */
function factsDigest({ seats, participants, attendance, speakers }: MeetingRecord): string {
    const renamed = Object.entries(speakers.labels).sort(([a], [b]) => a.localeCompare(b));
    return sha256Json([
        seats ?? null,
        participants.map(({ name, self }) => [name, self ?? false]),
        attendance ?? null,
        // Only where there are renames, so the pairs kept of an unrenamed meeting stay valid.
        ...(renamed.length > 0 ? [renamed] : []),
    ]);
}

/**
 * What the witnesses read from the sources, as the files are now: the lines, the speaking marks and the clock. A source
 * answers into the record's copy, and our own recording is read from its files.
 */
function sourcesDigest(store: MeetingStore, record: MeetingRecord): string {
    const folder = store.folder(record.id);
    const copies = sourceRefsOf(record, { ownRecording: hasOwnRecording(folder) }).map((ref) =>
        sourceCopyDigests(sourceCopyHolder(store, record, ref), ref)
    );
    const own = [CALL_READINGS_FILE, SOUND_CLOCK_FILE].map((name) => fileIdentity(join(folder, name)) ?? null);
    // A platform without a speaking indicator drops the marks.
    return sha256Json([record.platform ?? null, copies, own]);
}

/** Keeps the long voices beside the meeting, only where whole voices teach. A failed write loses a sample, never the run. */
export function keepHeardVoices(input: {
    store: MeetingStore;
    record: MeetingRecord;
    config: Pick<MeetingsConfig, "meetings" | "projects">;
    heard: HeardVoices;
}): void {
    const { store, record, config, heard } = input;
    const teach = wholeVoiceTeachers(config, record.project);
    if (!teachesAny(teach)) {
        return;
    }

    try {
        const kept: HeardVoices = heard.witnessed
            ? { ...heard, witnessed: { ...heard.witnessed, sources: sourcesDigest(store, record) } }
            : heard;
        atomicWriteFileSync(heardVoicesFile(store, record.id), SafeJSON.stringify(kept), { mode: 0o600 });
    } catch (error) {
        log.warn({ error, meeting: record.id }, "the heard voices of a meeting could not be kept");
    }
}

/** Whether a meeting keeps voices that can teach. A file that does not read counts as none, so a backfill hears again. */
export function hasHeardVoices(store: MeetingStore, meeting: string): boolean {
    return readHeardVoices(store, meeting) !== undefined;
}

function readHeardVoices(store: MeetingStore, meeting: string): HeardVoices | undefined {
    const file = heardVoicesFile(store, meeting);
    if (!existsSync(file)) {
        return undefined;
    }

    try {
        return heardVoicesSchema.parse(SafeJSON.parse(readFileSync(file, "utf8"), { strict: true }));
    } catch (error) {
        log.warn({ error, meeting }, "the heard voices of a meeting are not readable, so they teach nothing");
        return undefined;
    }
}

/**
 * The people whose answer teaches a whole voice: the window, the command line and a request the person answered. The
 * terminal listening session, a line named by ear, an agent and a rule teach none.
 */
const TEACHERS: ReadonlySet<string> = new Set<JournalEntry["actor"]["kind"]>(["window", "cli", "request"]);

export function teachesWholeVoice(entry: JournalEntry): boolean {
    return ownAnswer(entry) && TEACHERS.has(entry.actor.kind);
}

const ownAnswer = ({ action, copiedFrom }: JournalEntry) =>
    action.kind === "answer" && !action.knownAnswer && !copiedFrom;

/** Whether any whole voice teaches. */
export const teachesAny = ({ answers, facts, stranded }: WholeVoiceTeachers) => answers || facts || stranded === true;

interface Stretch {
    readonly fromSec: number;
    readonly toSec: number;
    /** The labels whose lines count; absent counts every line inside. */
    readonly labels?: readonly string[];
    /** The transcript line that a stretch of one second names. */
    readonly line?: number;
}

/**
 * The lines of a decided stretch: one second names the line that starts there, a longer one the lines inside it. A
 * stretch that names its line has that line or none: the line can be absent because its voice is too short to teach,
 * and another line of the same second is somebody else's sound.
 */
function linesIn(heard: HeardVoices, { fromSec, toSec, labels, line }: Stretch): HeardVoices["lines"] {
    const inside = heard.lines.filter(
        (one) =>
            (!labels?.length || labels.includes(one.label)) &&
            (fromSec === toSec
                ? Math.abs(one.fromSec - fromSec) <= LINE_AT_TOLERANCE_SEC
                : one.fromSec >= fromSec && one.fromSec < toSec)
    );
    return fromSec === toSec && line !== undefined ? inside.filter((one) => one.index === line) : inside;
}

function stretchOf(item: MeetingItem): Stretch | undefined {
    if (item.kind === "speaker-range") {
        return { ...item, labels: [item.label], line: lineOf(item) };
    }

    const labels = item.kind === "question" ? item.evidence?.labels : undefined;
    return item.kind === "question"
        ? {
              ...item,
              labels: Array.isArray(labels) ? labels.filter((label) => typeof label === "string") : undefined,
              line: lineOf(item),
          }
        : undefined;
}

/** Every person whom a person's decision or a line named by ear gives a voice group. */
function claimsOf(record: MeetingRecord, heard: HeardVoices): Map<string, string[]> {
    const claims = new Map<string, string[]>();
    const claim = (person: string, stretch: Stretch | undefined) => {
        for (const { group, label, fromSec, index } of stretch ? linesIn(heard, stretch) : []) {
            // A line of several voices says about none of them whose voice it is.
            if (standingAssignment(record.speakers.assignments, { label, atSec: fromSec, index })?.several) {
                continue;
            }

            claims.set(group, [...(claims.get(group) ?? []), person]);
        }
    };
    const byId = new Map(record.items.map((item) => [item.id, item]));
    for (const item of record.items) {
        const vote = voteOf(item);
        if (vote) {
            claim(vote.person, stretchOf(item));
        }

        // An answer about its own line decides no range, so the question itself says who speaks there.
        if (
            item.kind === "question" &&
            item.about === "speaker" &&
            item.status === "confirmed" &&
            singleSpeaker(item.answer) &&
            !item.decides.some((id) => byId.has(id))
        ) {
            claim(item.answer, stretchOf(item));
        }
    }

    for (const one of record.speakers.assignments ?? []) {
        if (one.person) {
            claim(one.person, { ...one, labels: [one.label], line: one.transcriptLine });
        }
    }

    return claims;
}

/** The voice that speaks most of the lines an answer decided. */
function answeredGroup(
    record: MeetingRecord,
    question: Extract<MeetingItem, { kind: "question" }>,
    heard: HeardVoices
): string | undefined {
    const targets = record.items.filter((item) => question.decides.includes(item.id));
    const lines = new Set(
        (targets.length ? targets : [question]).flatMap((item) => {
            const stretch = stretchOf(item);
            return stretch ? linesIn(heard, stretch) : [];
        })
    );
    const spoken = new Map<string, number>();
    for (const { group, seconds } of lines) {
        spoken.set(group, (spoken.get(group) ?? 0) + seconds);
    }

    return [...spoken].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0]?.[0];
}

/** What the whole voice of a meeting without a project says as its project. `projectNameSchema` refuses it. */
export const NO_PROJECT = "(no project)";

export interface WholeVoice {
    readonly sample: VoiceSample;
    readonly model: string;
    readonly seconds: number;
}

/**
 * One sample of the origin `voice` for each person and side of a meeting: the whole voice group that a person's answer
 * or a fact of the meeting names, 30 seconds of speech or more. It is worked out from the record as it is now and is
 * never saved in the voice library, so an Undo, an answer that gives the group to another person, or other seats retire
 * it at once. An answer comes before a fact.
 */
export function wholeVoicesOf(
    store: MeetingStore,
    record: MeetingRecord,
    teach: WholeVoiceTeachers = { answers: true, facts: false }
): WholeVoice[] {
    const { project = NO_PROJECT } = record;
    const heard = readHeardVoices(store, record.id);
    if (!heard) {
        return [];
    }

    const same = samePerson(new PeopleBook({ storage: store.storage }).read().merges);
    const claims = claimsOf(record, heard);
    const taught: WholeVoice[] = [];
    const add = (
        group: string | undefined,
        person: string,
        origin: { key: string; confirmedAt: string; question?: string; token: string }
    ) => {
        const voice = heard.voices.find((one) => one.group === group);
        // The longest line of the voice is what `voices` plays.
        const [clip] = heard.lines
            .filter((line) => line.group === group)
            .sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec));
        if (!voice || !clip || claims.get(voice.group)?.some((name) => !same(name, person))) {
            return;
        }

        const known = taught.findIndex(({ sample }) => sample.seat === voice.seat && same(sample.owner.name, person));
        if (known >= 0 && (taught[known]!.seconds >= voice.seconds || origin.key === FACT_VOICE_KEY)) {
            return;
        }

        const { sourceSha, seat, track } = voice;
        const sample: VoiceSample = {
            id: `vs_voice_${sha256Json([record.id, voice.group, origin.token]).slice(0, 32)}`,
            origin: "voice",
            owner: meetingVoiceOwner(record, person),
            project,
            acquiredBy: "live",
            meeting: record.id,
            sourceSha,
            seat,
            track,
            fromSec: clip.fromSec,
            toSec: clip.toSec,
            embedding: voice.vector,
            confirmedAt: origin.confirmedAt,
            ...(origin.question === undefined ? {} : { question: origin.question }),
            source: {
                rootMeeting: voiceRootMeeting(store, record),
                lineKey: SafeJSON.stringify([origin.key, voice.group]),
                recordingKey: SafeJSON.stringify([sourceSha, seat, track]),
            },
        };
        taught.splice(known >= 0 ? known : taught.length, 1, { sample, model: voice.model, seconds: voice.seconds });
    };

    if (teach.answers || teach.stranded) {
        const people = recordPeople(record);
        const items = new Map(record.items.map((item) => [item.id, item]));
        // Here the whole voice stands for the sample that cannot be saved, so whoever gives a sample gives it.
        const stranded = (entry: JournalEntry) => {
            const question = teach.stranded && ownAnswer(entry) ? items.get(entry.question ?? "") : undefined;
            return (
                question !== undefined &&
                isPersonActor(entry.actor.kind) &&
                (record.project === undefined || sharedVoiceOf(question) !== undefined)
            );
        };
        const taughtBy = (entry: JournalEntry) => (teach.answers && teachesWholeVoice(entry)) || stranded(entry);
        for (const entry of new DecisionJournal({ store }).read(record.id).filter(taughtBy)) {
            for (const { item, person } of confirmedVoices(entry, people)) {
                const question = items.get(item);
                if (
                    question?.kind === "question" &&
                    question.status === "confirmed" &&
                    question.decision?.token === entry.token
                ) {
                    add(answeredGroup(record, question, heard), person, {
                        key: "voice-v1",
                        confirmedAt: entry.at,
                        question: item,
                        token: entry.token,
                    });
                }
            }
        }
    }

    if (
        teach.facts &&
        heard.witnessed?.facts === factsDigest(record) &&
        (heard.witnessed.sources === undefined || heard.witnessed.sources === sourcesDigest(store, record))
    ) {
        // The longest voice of a person first: the first one stands.
        const seconds = new Map(heard.voices.map((voice) => [voice.group, voice.seconds]));
        for (const { group, person } of heard.witnessed.voices.toSorted(
            (a, b) => (seconds.get(b.group) ?? 0) - (seconds.get(a.group) ?? 0)
        )) {
            add(group, person, { key: FACT_VOICE_KEY, confirmedAt: record.end ?? record.start, token: person });
        }
    }

    return taught;
}
