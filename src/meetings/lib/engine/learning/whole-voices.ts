import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import {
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
import { standingAssignment } from "../../speaker-assign";
import { lineOf } from "../../transcript-corrections";
import { confirmedVoices, singleSpeaker } from "../../voice-samples";
import { lendsItsName } from "../identity/MainVoice";
import type { GroupVoiceRow, Hearing } from "../input/RecordingObservations";
import { wholeVoicesTeach } from "./guess-sources";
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
});

/**
 * The long voices that a run of the recording stage heard in one meeting, with the lines each one leads. They name
 * nobody: the record's answers do, each time the file is read.
 */
export type HeardVoices = z.infer<typeof heardVoicesSchema>;

export function heardVoicesFile(store: MeetingStore, meeting: string): string {
    return join(store.folder(meeting), "evidence", "heard-voices.json");
}

export function longVoicesOf(input: {
    voices: Iterable<GroupVoiceRow>;
    hearings: readonly Pick<Hearing, "index" | "main" | "fromSec" | "toSec">[];
    transcript: readonly Pick<TranscriptEntry, "speaker" | "startSec">[];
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
    };
}

/** Keeps the long voices beside the meeting, only where whole voices teach. A failed write loses a sample, never the run. */
export function keepHeardVoices(input: {
    store: MeetingStore;
    record: MeetingRecord;
    config: Pick<MeetingsConfig, "meetings" | "projects">;
    heard: HeardVoices;
}): void {
    const { store, record, config, heard } = input;
    if (!record.project || !wholeVoicesTeach(config, record.project)) {
        return;
    }

    try {
        atomicWriteFileSync(heardVoicesFile(store, record.id), SafeJSON.stringify(heard), { mode: 0o600 });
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
    return (
        entry.action.kind === "answer" &&
        !entry.action.knownAnswer &&
        !entry.copiedFrom &&
        TEACHERS.has(entry.actor.kind)
    );
}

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
            claim(one.person, { ...one, labels: [one.label] });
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

export interface WholeVoice {
    readonly sample: VoiceSample;
    readonly model: string;
    readonly seconds: number;
}

/**
 * One sample of the origin `voice` for each person and side of a meeting: the whole voice group that a person's answer
 * names, 30 seconds of speech or more. It is worked out from the record as it is now and is never saved in the voice
 * library, so an Undo, or an answer that gives the group to another person, retires it at once.
 */
export function wholeVoicesOf(store: MeetingStore, record: MeetingRecord): WholeVoice[] {
    const heard = record.project ? readHeardVoices(store, record.id) : undefined;
    if (!heard || !record.project) {
        return [];
    }

    const same = samePerson(new PeopleBook({ storage: store.storage }).read().merges);
    const people = recordPeople(record);
    const claims = claimsOf(record, heard);
    const items = new Map(record.items.map((item) => [item.id, item]));
    const taught: WholeVoice[] = [];
    for (const entry of new DecisionJournal({ store }).read(record.id).filter(teachesWholeVoice)) {
        for (const { item, person } of confirmedVoices(entry, people)) {
            const question = items.get(item);
            if (
                question?.kind !== "question" ||
                question.status !== "confirmed" ||
                question.decision?.token !== entry.token
            ) {
                continue;
            }

            const group = answeredGroup(record, question, heard);
            const voice = heard.voices.find((one) => one.group === group);
            // The longest line of the voice is what `voices` plays.
            const [clip] = heard.lines
                .filter((line) => line.group === group)
                .sort((a, b) => b.toSec - b.fromSec - (a.toSec - a.fromSec));
            if (!voice || !clip || claims.get(voice.group)?.some((name) => !same(name, person))) {
                continue;
            }

            const known = taught.findIndex(
                ({ sample }) => sample.seat === voice.seat && same(sample.owner.name, person)
            );
            if (known >= 0 && taught[known]!.seconds >= voice.seconds) {
                continue;
            }

            const { sourceSha, seat, track } = voice;
            const sample: VoiceSample = {
                id: `vs_voice_${sha256Json([record.id, voice.group, entry.token]).slice(0, 32)}`,
                origin: "voice",
                owner: meetingVoiceOwner(record, person),
                project: record.project,
                acquiredBy: "live",
                meeting: record.id,
                sourceSha,
                seat,
                track,
                fromSec: clip.fromSec,
                toSec: clip.toSec,
                embedding: voice.vector,
                confirmedAt: entry.at,
                question: item,
                source: {
                    rootMeeting: voiceRootMeeting(store, record),
                    lineKey: SafeJSON.stringify(["voice-v1", voice.group]),
                    recordingKey: SafeJSON.stringify([sourceSha, seat, track]),
                },
            };
            const { model, seconds } = voice;
            taught.splice(known >= 0 ? known : taught.length, 1, { sample, model, seconds });
        }
    }

    return taught;
}
