import { logger } from "@genesiscz/utils/logger";
import { type MeetingsConfig, matchProjects } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord } from "@genesiscz/utils/meetings/record";
import { MEETING_SOURCE_IDS, type MeetingSourceId, type SourceMeeting } from "@genesiscz/utils/meetings/sources";
import { providerSourceIds, sourceRefOf } from "./sources";

const { log } = logger.scoped("meetings-project-suggestions");

/**
 * The values the settings page offers while a person types a project's rules: what a field can hold that the system
 * already knows. Each list may be empty; a read that failed says why in `reason`, so the field can tell an empty list
 * from a read it could not make.
 */
export interface ProjectSuggestions {
    /** Per source, its folders: its own list with the folders its meetings sit in (`from: "source"`), or only the latter when it keeps no list. Our own recording has no folders and no entry. */
    folders: Partial<Record<MeetingSourceId, { values: string[]; from: "source" | "meetings"; reason?: string }>>;
    /** The calendars of the Calendar app, then the ones the meetings and the rules name. */
    calendars: { values: string[]; reason?: string };
    /** The title words the rules use, then the words most frequent in meeting titles. */
    titleWords: string[];
    /** The labels of every project and meeting. */
    labels: string[];
}

/** What the suggestions read outside the config and the records; a test passes its own. */
export interface SuggestionReads {
    /** A source's folders; null when it keeps none on this Mac. */
    sourceFolders: (source: MeetingSourceId) => Promise<string[] | null>;
    /** The Calendar app's calendar names, or why they cannot be read (no grant, no macOS). */
    calendarNames: () => Promise<{ names: string[] } | { reason: string }>;
}

/** Words of a title that make a rule: letters or digits, three or more, not only digits. */
const STOP_WORDS = new Set(["the", "and", "for", "with", "meeting", "call", "sync", "daily", "weekly"]);
const TITLE_WORD_LIMIT = 60;

function unique(values: Iterable<string>): string[] {
    const seen = new Set<string>();
    const out: string[] = [];

    for (const raw of values) {
        const value = raw.trim();
        const key = value.toLowerCase();

        if (value && !seen.has(key)) {
            seen.add(key);
            out.push(value);
        }
    }

    return out;
}

function byName(values: string[]): string[] {
    return [...values].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

/** The folder names a record's source block holds (`sources.<id>.folders`). */
function recordFolders(record: MeetingRecord, source: MeetingSourceId): string[] {
    const folders = record.sources[source]?.folders;
    return Array.isArray(folders) ? folders.filter((name): name is string => typeof name === "string") : [];
}

export type ContextProject =
    | { kind: "assigned"; project: string; configured: boolean }
    | { kind: "match"; project: string }
    | { kind: "ambiguous"; projects: string[] }
    | { kind: "unassigned" };

/** Project leads from existing metadata. Only the stored selection allows reading a project glossary. */
export function contextProject(options: {
    record: MeetingRecord;
    meeting: SourceMeeting;
    config: MeetingsConfig;
}): ContextProject {
    const { record, meeting, config } = options;
    if (record.project) {
        return {
            kind: "assigned",
            project: record.project,
            configured: Object.hasOwn(config.projects, record.project),
        };
    }

    const ref = sourceRefOf(record);
    const source = MEETING_SOURCE_IDS.find(
        (id) => ref?.sourceId === id && ref.sourceMeetingId === meeting.sourceMeetingId
    );
    const projects = matchProjects(config, {
        title: record.title,
        calendar: record.calendar?.calendar ?? meeting.calendar?.calendar,
        ...(source
            ? { source: { id: source, folders: unique([...recordFolders(record, source), ...meeting.folders]) } }
            : {}),
    });

    if (projects.length > 1) {
        return { kind: "ambiguous", projects };
    }

    return projects[0] ? { kind: "match", project: projects[0] } : { kind: "unassigned" };
}

export function frequentTitleWords(records: MeetingRecord[], limit = TITLE_WORD_LIMIT): string[] {
    const counts = new Map<string, { word: string; count: number }>();

    for (const record of records) {
        const words = record.title.match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? [];

        for (const word of new Set(words)) {
            const key = word.toLowerCase();

            if (word.length < 3 || /^\d+$/.test(word) || STOP_WORDS.has(key)) {
                continue;
            }

            const known = counts.get(key);
            counts.set(key, { word: known?.word ?? word, count: (known?.count ?? 0) + 1 });
        }
    }

    return [...counts.values()]
        .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word))
        .slice(0, limit)
        .map((entry) => entry.word);
}

/** The values each rule field of the settings page offers. Reads only. */
export async function projectSuggestions(options: {
    records: MeetingRecord[];
    config: MeetingsConfig;
    reads: SuggestionReads;
}): Promise<ProjectSuggestions> {
    const { records, config, reads } = options;
    const folders: ProjectSuggestions["folders"] = {};

    for (const source of providerSourceIds()) {
        const ruled = Object.values(config.sources[source]?.match ?? {}).flatMap((match) => match?.folders ?? []);
        const fromMeetings = records.flatMap((record) => recordFolders(record, source));
        const own = await reads.sourceFolders(source).catch((err: unknown) => {
            log.warn({ err, source }, "the source's folders could not be read");
            return null;
        });
        folders[source] = own
            ? { values: byName(unique([...own, ...fromMeetings, ...ruled])), from: "source" }
            : {
                  values: byName(unique([...fromMeetings, ...ruled])),
                  from: "meetings",
                  reason: `${source} keeps no folder list on this Mac, so these are the folders its meetings sit in`,
              };
    }

    const ruledCalendars = Object.values(config.projects).flatMap(
        (project) => project.match?.calendar?.calendars ?? []
    );
    const meetingCalendars = records.flatMap((record) => (record.calendar?.calendar ? [record.calendar.calendar] : []));
    const app = await reads.calendarNames().catch((err: unknown) => ({
        reason: `The Calendar app's calendars could not be read: ${err instanceof Error ? err.message : String(err)}`,
    }));
    const calendars =
        "names" in app
            ? { values: unique([...byName(app.names), ...byName(unique([...meetingCalendars, ...ruledCalendars]))]) }
            : { values: byName(unique([...meetingCalendars, ...ruledCalendars])), reason: app.reason };

    const ruledWords = Object.values(config.projects).flatMap((project) => project.match?.title?.words ?? []);
    const labels = [
        ...Object.values(config.projects).flatMap((project) => project.labels),
        ...records.flatMap((record) => record.labels),
    ];

    return {
        folders,
        calendars,
        titleWords: unique([...byName(unique(ruledWords)), ...frequentTitleWords(records)]),
        labels: byName(unique(labels)),
    };
}
