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

/** A duplicate holds the same transcript as its original, so a search would show every line twice. */
function isCopy(store: MeetingStore, record: MeetingRecord, ids: ReadonlySet<string>): boolean {
    try {
        const root = voiceRootMeeting(store, record);
        return root !== record.id && ids.has(root);
    } catch (error) {
        log.warn({ meeting: record.id, error }, "the meeting's lineage cannot be read; it is searched");
        return false;
    }
}

/**
 * The lines of every stored meeting that hold the words, as the transcript shows them: names and terms corrected. It
 * reads each meeting's local transcript and writes nothing; there is no index to go stale.
 */
export async function searchMeetings(
    store: MeetingStore,
    request: MeetingSearchParams,
    /** The source a record is read through instead of its local one; the service's tests give a fake. */
    linked?: (record: MeetingRecord) => LinkedSource | undefined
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
    const ids = new Set(records.map((record) => record.id));
    const config = await new MeetingsConfigStore().read();
    const merges = new PeopleBook({ storage: store.storage }).read().merges;
    const limit = params.limit ?? SEARCH_LIMIT;
    const result: MeetingSearchResult = {
        hits: [],
        total: 0,
        searched: 0,
        withoutTranscript: 0,
        skippedCopies: 0,
        unreadable: [],
    };

    for (const record of records) {
        // A record with no linked source and no join has no transcript to read yet.
        if (!record.join && Object.keys(record.sources).length === 0) {
            result.withoutTranscript++;
            continue;
        }

        if (!params.copies && isCopy(store, record, ids)) {
            result.skippedCopies++;
            continue;
        }

        let entries: ReturnType<typeof correctTranscript>["entries"];

        try {
            const given = linked?.(record);
            const transcript = given
                ? (await given.source.load(given.sourceMeetingId, { remote: false })).transcript
                : await localMeetingTranscript(record, store);
            entries = correctTranscript({ record, transcript, config, format: "json", merges }).entries;
        } catch (error) {
            if (error instanceof MeetingsStateError && error.code === "no-transcript-source") {
                result.withoutTranscript++;
                continue;
            }

            log.warn({ meeting: record.id, error }, "the transcript cannot be read; the meeting is not searched");
            result.unreadable.push({
                meeting: record.id,
                reason: error instanceof Error ? error.message : String(error),
            });
            continue;
        }

        result.searched++;
        const lines = new TranscriptLines(entries);
        entries.forEach((entry, index) => {
            const text = foldText(entry.text);

            if (!words.every((word) => text.includes(word)) || (person && !foldText(entry.speaker).includes(person))) {
                return;
            }

            result.total++;
            const span = lines.span(index);

            if (!span || result.hits.length >= limit) {
                return;
            }

            const from = formatClock(span.fromSec);
            result.hits.push({
                meeting: record.id,
                title: record.title,
                start: record.start,
                ...(record.project ? { project: record.project } : {}),
                fromSec: span.fromSec,
                toSec: span.toSec,
                at: from,
                speaker: entry.speaker,
                text: entry.text,
                play: toolCommand(
                    "meetings",
                    "play",
                    record.id,
                    "--at",
                    from,
                    "--to",
                    formatClock(Math.ceil(span.toSec))
                ),
            });
        });
    }

    log.debug(
        { meetings: records.length, searched: result.searched, total: result.total, copies: result.skippedCopies },
        "meetings searched"
    );
    return result;
}
