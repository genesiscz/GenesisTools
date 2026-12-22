import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import { DecisionJournal } from "../../decision-journal";
import { readSourceCopy } from "../../source-copy";
import { sourceRefOf } from "../../sources";
import { profileFeatures, type WordProfile, wordProfile } from "./profile";

const { log } = logger.scoped("meetings-suggest");

/** Raise it when `profileFeatures` or what counts as a confirmed line changes. */
const VERSION = 1;

const meetingCounts = z.object({
    /** What the counts were made from: the record, its journal and its source copy. */
    revision: z.string(),
    people: z.array(z.object({ name: z.string(), lines: z.number(), counts: z.record(z.string(), z.number()) })),
});
type MeetingCounts = z.infer<typeof meetingCounts>;
const cacheSchema = z.object({ version: z.literal(VERSION), meetings: z.record(z.string(), meetingCounts) });

/** Derived data only: the file can go away at any time, and it never enters the voice library. */
export function wordProfilePath(): string {
    return toolDataDir("meetings-cache", "word-profiles.json");
}

function readCache(path: string): Record<string, MeetingCounts> {
    if (!existsSync(path)) {
        return {};
    }

    try {
        const parsed = cacheSchema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
        return parsed.success ? parsed.data.meetings : {};
    } catch (error) {
        log.debug({ error, path }, "the word profile cache is not readable; it is built again");
        return {};
    }
}

/** Items a threshold confirmed all at once: guesses nobody looked at one by one, so they teach nothing. */
function confirmedByThreshold(store: MeetingStore, record: MeetingRecord): ReadonlySet<string> {
    return new Set(
        new DecisionJournal({ store })
            .read(record.id)
            .flatMap((entry) =>
                !entry.revertedBy && entry.action.kind === "confirm" && entry.action.minConfidence !== undefined
                    ? entry.decided
                    : []
            )
    );
}

/** The confirmed lines of one meeting, counted for each person. A guess never counts, and neither does a line cut between people. */
function countMeeting(store: MeetingStore, record: MeetingRecord): MeetingCounts["people"] {
    const ref = sourceRefOf(record);
    const meeting = ref && readSourceCopy(store.folder(record.id), "meeting", ref)?.value;
    if (!meeting) {
        return [];
    }

    const byThreshold = confirmedByThreshold(store, record);
    const lines = new TranscriptLines(meeting.transcript);
    const names = new Map<number, string | undefined>();
    const name = (row: { label: string; fromSec: number; toSec: number; line?: unknown }, person?: string) => {
        for (const { index, entry } of lines.startingBetween(row.fromSec, row.toSec)) {
            if (entry.speaker !== row.label || (typeof row.line === "number" && row.line !== index)) {
                continue;
            }

            const other = names.get(index);
            const same = !names.has(index) || (other !== undefined && person !== undefined && sameName(other, person));
            names.set(index, same ? person : undefined);
        }
    };
    for (const row of record.speakers.assignments ?? []) {
        name(row, row.person);
    }

    for (const item of record.items) {
        if (item.kind === "speaker-range" && item.status === "confirmed" && !byThreshold.has(item.id)) {
            const whole = !item.segments?.length && !item.voices?.length;
            name({ ...item, line: item.evidence?.transcriptLine }, whole ? item.speaker : undefined);
        }
    }

    const people: Array<{ name: string; lines: number; counts: Map<string, number> }> = [];
    for (const [index, who] of names) {
        if (who === undefined) {
            continue;
        }

        let person = people.find((one) => sameName(one.name, who));
        if (!person) {
            person = { name: who, lines: 0, counts: new Map() };
            people.push(person);
        }

        person.lines += 1;
        for (const feature of profileFeatures(meeting.transcript[index]!.text)) {
            person.counts.set(feature, (person.counts.get(feature) ?? 0) + 1);
        }
    }

    return people.map((person) => ({ ...person, counts: Object.fromEntries(person.counts) }));
}

function hasNamedLines(record: MeetingRecord): boolean {
    return Boolean(
        record.speakers.assignments?.length ||
            record.items.some((item) => item.status === "confirmed" && item.kind !== "term")
    );
}

const times = (record: MeetingRecord) => {
    const from = Date.parse(record.start);
    return { from, to: record.end ? Date.parse(record.end) : from };
};

/** Two recordings of one time are one meeting, whichever source made them. */
function sameTime(a: MeetingRecord, b: MeetingRecord): boolean {
    const [one, other] = [times(a), times(b)];
    return one.from <= other.to && other.from <= one.to;
}

/**
 * How each person talks, from the confirmed lines of the other meetings of the store. The counts of each
 * meeting are kept with the revision of their sources, so a decision or an undo there counts again, and a removed
 * meeting leaves the cache.
 */
export function wordProfiles(options: {
    store: MeetingStore;
    /** The meeting to name: neither it nor another recording of the same time teaches its own names. */
    record: MeetingRecord;
    /** The one name a person stands under now (`meetingNamer`). The cache keeps the names the meetings had. */
    personName: (name: string) => string;
    path?: string;
}): (name: string) => WordProfile | undefined {
    const { store, record, personName } = options;
    const path = options.path ?? wordProfilePath();
    const saved = readCache(path);
    const next: Record<string, MeetingCounts> = {};
    const journal = new DecisionJournal({ store });
    const used: MeetingCounts[] = [];
    for (const other of store.list()) {
        if (!hasNamedLines(other)) {
            continue;
        }

        const folder = store.folder(other.id);
        const revision = sha256Json([
            fileIdentity(join(folder, "meeting.json")),
            fileIdentity(journal.path(other.id)),
            fileIdentity(join(folder, "source-copy", "meeting.json")),
        ]);
        const kept = saved[other.id];
        const counts = kept?.revision === revision ? kept : { revision, people: countMeeting(store, other) };
        next[other.id] = counts;
        if (other.id !== record.id && !sameTime(other, record)) {
            used.push(counts);
        }
    }

    if (!Bun.deepEquals(saved, next)) {
        try {
            atomicWriteFileSync(path, SafeJSON.stringify({ version: VERSION, meetings: next }, { strict: true }), {
                mode: 0o600,
            });
        } catch (error) {
            log.warn({ error, path }, "the word profile cache was not saved; the next run counts again");
        }
    }

    return (name) => {
        const counts = new Map<string, number>();
        let lines = 0;
        for (const person of used.flatMap((meeting) => meeting.people)) {
            if (!sameName(personName(person.name), name)) {
                continue;
            }

            lines += person.lines;
            for (const [feature, count] of Object.entries(person.counts)) {
                counts.set(feature, (counts.get(feature) ?? 0) + count);
            }
        }

        return wordProfile({ lines, counts });
    };
}
