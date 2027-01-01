import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { parseSince, parseUntil } from "@genesiscz/utils/date";
import { logger } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingsStateError } from "@genesiscz/utils/meetings/conflict";
import { PeopleBook } from "@genesiscz/utils/meetings/people-book";
import { foldText } from "@genesiscz/utils/meetings/people-directory";
import { type MeetingRecord, type MeetingStore, voiceRootMeeting } from "@genesiscz/utils/meetings/record";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import {
    type MeetingSearchParams,
    type MeetingSearchResult,
    meetingSearchParamsSchema,
    SEARCH_LIMIT,
} from "./search-schema";
import { type LinkedSource, localMeetingTranscript } from "./sources";
import { correctTranscript } from "./transcript-corrections";

const { log } = logger.scoped("meetings-search");

/** A date flag of a command: a day or an ISO time. */
export function dateBound(flag: "since" | "until", value: string | undefined): Date | undefined {
    if (!value) {
        return undefined;
    }

    const parsed = (flag === "since" ? parseSince : parseUntil)(value);

    if (!parsed) {
        throw new Error(`--${flag} is "${value}", it takes a date (YYYY-MM-DD) or an ISO time.`);
    }

    return parsed;
}

/** The searched meeting that `record` is a duplicate of: the same transcript, so a search would show every line twice. */
function originalOf(
    store: MeetingStore,
    record: MeetingRecord,
    searched: ReadonlyMap<string, MeetingRecord>
): MeetingRecord | undefined {
    try {
        const root = voiceRootMeeting(store, record);
        return root === record.id ? undefined : searched.get(root);
    } catch (error) {
        log.warn({ meeting: record.id, error }, "the meeting's lineage cannot be read; it is searched");
        return undefined;
    }
}

/** Where a line is in the recording and what plays it. */
function playbackOf(record: MeetingRecord, { fromSec, toSec }: { fromSec: number; toSec: number }) {
    const at = formatClock(fromSec);
    const play = toolCommand("meetings", "play", record.id, "--at", at, "--to", formatClock(Math.ceil(toSec)));
    return { fromSec, toSec, at, play };
}

/**
 * The lines of every stored meeting that hold the words, as the transcript shows them: names and terms corrected. It
 * reads each meeting's local transcript and writes nothing; there is no index to go stale.
 */
export async function searchMeetings(
    store: MeetingStore,
    request: MeetingSearchParams,
    {
        linked,
        wordsIn,
    }: {
        /** The source a record is read through instead of its local one; the service's tests give a fake. */
        linked?: (record: MeetingRecord) => LinkedSource | undefined;
        /** How many of the words a line holds, for a caller with its own rule. The default is a part of the line. */
        wordsIn?: (line: string) => number;
    } = {}
): Promise<MeetingSearchResult> {
    const params = meetingSearchParamsSchema.parse(request);
    const words = params.words.map(foldText).filter(Boolean);

    if (words.length === 0) {
        throw new Error("Name at least one word to search for.");
    }

    const person = params.person ? foldText(params.person) : undefined;
    const since = dateBound("since", params.since);
    const until = dateBound("until", params.until);
    const records = store.listBounded({ since }).records.filter((record) => {
        const started = new Date(record.start).getTime();
        return (
            (!params.project || record.project === params.project) &&
            (!since || started >= since.getTime()) &&
            (!until || started <= until.getTime())
        );
    });
    // Only an original that is searched too makes a copy redundant: the filters can leave the original out.
    const searched = new Map(records.map((record) => [record.id, record]));
    const config = await new MeetingsConfigStore().read();
    const merges = new PeopleBook({ storage: store.storage }).read().merges;
    const limit = params.limit ?? SEARCH_LIMIT;
    const any = params.match === "any";
    /** With `any`: the hits by how many of the words their line holds, `limit` of each at most, the newest first. */
    const ranked: MeetingSearchResult["hits"][] = [];
    const result: MeetingSearchResult = {
        hits: [],
        total: 0,
        searched: 0,
        withoutTranscript: 0,
        skippedCopies: 0,
        unreadable: [],
    };

    type Entries = ReturnType<typeof correctTranscript>["entries"];
    const read = async (record: MeetingRecord): Promise<Entries | undefined> => {
        // A record with no linked source and no join has no transcript to read yet.
        if (!record.join && Object.keys(record.sources).length === 0) {
            result.withoutTranscript++;
            return undefined;
        }

        try {
            const given = linked?.(record);
            const transcript = given
                ? (await given.source.load(given.sourceMeetingId, { remote: false })).transcript
                : await localMeetingTranscript(record, store);
            return correctTranscript({ record, transcript, config, format: "json", merges }).entries;
        } catch (error) {
            if (error instanceof MeetingsStateError && error.code === "no-transcript-source") {
                result.withoutTranscript++;
                return undefined;
            }

            log.warn({ meeting: record.id, error }, "the transcript cannot be read; the meeting is not searched");
            result.unreadable.push({
                meeting: record.id,
                reason: error instanceof Error ? error.message : String(error),
            });
            return undefined;
        }
    };
    /** Originals that were read before their turn, because a copy of them came first. */
    const early = new Map<string, Entries | undefined>();
    /** Originals whose lines are in the search, from their own transcript or from one copy of them. */
    const covered = new Set<string>();

    for (const record of records) {
        const original = params.copies ? undefined : originalOf(store, record, searched);

        if (original && !covered.has(original.id) && !early.has(original.id)) {
            const entries = await read(original);
            early.set(original.id, entries);

            if (entries) {
                covered.add(original.id);
            }
        }

        // A copy can still be readable after its original is not, and then it is the only place of these lines.
        if (original && covered.has(original.id)) {
            result.skippedCopies++;
            continue;
        }

        const entries = early.has(record.id) ? early.get(record.id) : await read(record);

        if (!entries) {
            continue;
        }

        covered.add(original?.id ?? record.id);
        // Its copies are skipped from here on, so nothing reads these lines again.
        early.set(record.id, undefined);
        result.searched++;
        const lines = new TranscriptLines(entries);
        entries.forEach((entry, index) => {
            const text = foldText(entry.text);
            const count = wordsIn ? wordsIn(entry.text) : words.filter((word) => text.includes(word)).length;

            if (count < (any ? 1 : words.length) || (person && !foldText(entry.speaker).includes(person))) {
                return;
            }

            result.total++;

            let into = result.hits;

            if (any) {
                into = ranked[count] ?? [];
                ranked[count] = into;
            }

            if (into.length >= limit) {
                return;
            }

            const span = lines.span(index);
            const hit = {
                meeting: record.id,
                title: record.title,
                start: record.start,
                ...(record.project ? { project: record.project } : {}),
                speaker: entry.speaker,
                text: entry.text,
                ...(span ? playbackOf(record, span) : {}),
            };
            into.push(hit);
        });
    }

    if (any) {
        result.hits = ranked.reverse().flat().slice(0, limit);
    }

    log.debug(
        { meetings: records.length, searched: result.searched, total: result.total, copies: result.skippedCopies },
        "meetings searched"
    );
    return result;
}
