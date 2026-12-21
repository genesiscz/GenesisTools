import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileIdentity } from "@genesiscz/utils/fs/identity-cache";
import { sha256Json } from "@genesiscz/utils/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { z } from "zod";
import { DecisionJournal } from "../../decision-journal";
import { readSourceCopy } from "../../source-copy";
import { sourceRefOf } from "../../sources";
import { meetingVoiceSeeds } from "../../speaker-labels/voice-seeds";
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

/** The lines a person named in one meeting, counted for each person. A guess or a rule's name never counts. */
function countMeeting(store: MeetingStore, record: MeetingRecord): MeetingCounts["people"] {
    const ref = sourceRefOf(record);
    const meeting = ref && readSourceCopy(store.folder(record.id), "meeting", ref)?.value;
    if (!meeting) {
        return [];
    }

    const lines = meeting.transcript.flatMap((entry, index) =>
        entry.startSec === undefined
            ? []
            : [{ index, fromSec: entry.startSec, toSec: entry.endSec ?? entry.startSec, seat: "call" as const }]
    );
    const { answered } = meetingVoiceSeeds({
        opened: { record, store },
        context: { lines, attended: [], project: record.project },
        meeting,
        evidence: undefined,
        energy: undefined,
        seats: [],
        applyAbove: 1,
    });
    const people: Array<{ name: string; lines: number; counts: Map<string, number> }> = [];
    for (const [index, name] of answered ?? []) {
        let person = people.find((one) => sameName(one.name, name));
        if (!person) {
            person = { name, lines: 0, counts: new Map() };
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
 * How each person talks, from the lines a person confirmed in the other meetings of the store. The counts of each
 * meeting are kept with the revision of their sources, so a decision or an undo there counts again, and a removed
 * meeting leaves the cache.
 */
export function wordProfiles(options: {
    store: MeetingStore;
    /** The meeting to name: neither it nor another recording of the same time teaches its own names. */
    record: MeetingRecord;
    path?: string;
}): (name: string) => WordProfile | undefined {
    const { store, record } = options;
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
            if (!sameName(person.name, name)) {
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
