import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { MeetingsStateError } from "@genesiscz/utils/meetings/conflict";
import { isRosterControl } from "@genesiscz/utils/meetings/people";
import { type JoinPart, type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import {
    MEETING_SOURCE_IDS,
    type MeetingSourceId,
    type SourceMeeting,
    type TranscriptSource,
} from "@genesiscz/utils/meetings/sources";
import type { TranscriptEntry } from "@genesiscz/utils/transcribe/types";
import { joinedCopyRef, type RecordingRef } from "./joined-source";
import { hasOwnRecording } from "./own-recording/files";
import { readOwnWords } from "./own-recording/words";
import type { LocalSourceAudio } from "./source-audio-discovery";
import {
    copyBackedSource,
    copyOnlySource,
    hasLinesElsewhere,
    hasSourceCopy,
    ownedCopySource,
    readSourceCopy,
    recordingCopyFolder,
    type SourceCopyRef,
} from "./source-copy";

const { log } = logger.scoped("meetings-sources");

/** Source capabilities live together; a local preview must never use an automatic remote fallback. */
const MEETING_SOURCES: Record<
    MeetingSourceId,
    {
        open: (store: MeetingStore) => Promise<TranscriptSource>;
        localTranscript: (
            sourceMeetingId: string,
            store: MeetingStore
        ) => Promise<Pick<SourceMeeting, "transcript" | "lineShifts">>;
        /**
         * The source's own files are in the meeting folder: a read of it is always local and never old, and there is
         * no sound of a provider to preserve.
         */
        inRecordFolder: boolean;
    }
> = {
    wisprflow: {
        inRecordFolder: false,
        // lint-rules-ignore: each meeting source brings its own reader, loaded on demand
        open: () => import("@app/wisprflow/lib/meeting-source").then((module) => module.wisprflowSource),
        localTranscript: async (sourceMeetingId) => {
            // lint-rules-ignore: each meeting source brings its own reader, loaded on demand
            const { loadMeeting } = await import("@app/wisprflow/lib/source");
            return (await loadMeeting(sourceMeetingId, { source: "local", transcript: true })).data;
        },
    },
    recorder: {
        inRecordFolder: true,
        // lint-rules-ignore: each meeting source brings its own reader, loaded on demand
        open: (store) => import("./own-recording/source").then((module) => module.ownRecordingSource(store)),
        localTranscript: async (sourceMeetingId, store) => {
            const words = readOwnWords(store.folder(sourceMeetingId));

            if (!words) {
                throw new Error(`The recording of ${sourceMeetingId} has no words yet.`);
            }

            return { transcript: words.transcript };
        },
    },
};

/** Whether the source keeps its files in the meeting folder; false for a source this code does not know. */
export function inRecordFolder(sourceId: string): boolean {
    return isMeetingSourceId(sourceId) && MEETING_SOURCES[sourceId].inRecordFolder;
}

const LOCAL_SOURCE_AUDIO: Record<MeetingSourceId, () => Promise<LocalSourceAudio>> = {
    // lint-rules-ignore: each meeting source brings its own reader, loaded on demand
    wisprflow: () => import("@app/wisprflow/lib/source-audio").then((module) => module.wisprLocalAudio),
    // Our tracks are in the meeting folder from the start, so a pass that copies a provider's sound finds none.
    recorder: async () => ({
        id: "recorder",
        files: async () => [],
        legacyFiles: async () => [],
        load: async () => null,
    }),
};

/** The sources that keep meetings of their own, which a person can link to a record. */
export function providerSourceIds(): readonly MeetingSourceId[] {
    return MEETING_SOURCE_IDS.filter((id) => !MEETING_SOURCES[id].inRecordFolder);
}

/** Local media only: never loads provider evidence or falls back to a remote service. */
export async function localSourceAudio(id: string): Promise<LocalSourceAudio> {
    if (!isMeetingSourceId(id)) {
        throw new Error(`Unknown local audio source: ${id}`);
    }
    return LOCAL_SOURCE_AUDIO[id]();
}

export function isMeetingSourceId(value: string): value is MeetingSourceId {
    return (MEETING_SOURCE_IDS as readonly string[]).includes(value);
}

export async function meetingSource(id: string, store = new MeetingStore()): Promise<TranscriptSource> {
    if (!isMeetingSourceId(id)) {
        throw new Error(`Unknown source "${id}". Known: ${MEETING_SOURCE_IDS.join(", ")}`);
    }

    const source = await MEETING_SOURCES[id].open(store);
    return {
        ...source,
        load: async (sourceMeetingId, options) => composedMeeting(await source.load(sourceMeetingId, options)),
    };
}

/** The meeting this Mac's provider records right now (the source-audio passes' live lookup in production). */
export async function liveSourceMeetingId(id: MeetingSourceId): Promise<string | undefined> {
    return (await (await meetingSource(id)).liveRecording())?.sourceMeetingId;
}

/**
 * The meeting as every source gives it: no control or bot of the call window among its people, and its speaker labels
 * and names composed (NFC). The CLI composes its arguments (`src/meetings/index.ts`),
 * so a label typed or answered in the window matches a source label only when the source's is composed too.
 */
export function composedMeeting(meeting: SourceMeeting): SourceMeeting {
    return {
        ...meeting,
        participants: meeting.participants.flatMap((person) =>
            isRosterControl(person.name) ? [] : [{ ...person, name: person.name.normalize("NFC") }]
        ),
        speakers: meeting.speakers.map((speaker) => ({ ...speaker, name: speaker.name.normalize("NFC") })),
        transcript: composedTranscript(meeting.transcript),
    };
}

/** A source and the meeting it calls its own. */
export interface SourceRef {
    sourceId: string;
    sourceMeetingId: string;
}

/**
 * The source that owns the record's lines: the first source block that names a meeting of its own. Answers, guesses and
 * questions are saved by line, so exactly one source owns them. Undefined when no source names one.
 */
export function sourceRefOf(record: MeetingRecord): SourceRef | undefined {
    for (const [sourceId, block] of Object.entries(record.sources)) {
        if (typeof block.meetingId === "string") {
            return { sourceId, sourceMeetingId: block.meetingId };
        }
    }

    return undefined;
}

/**
 * Every source that knows this meeting. The first one owns the lines. Our own recording needs no block in the record:
 * its files prove it (`ownRecording`). It comes last, unless its own words are the lines (then it has a block).
 */
export function sourceRefsOf(record: MeetingRecord, options: { ownRecording: boolean }): readonly SourceRef[] {
    const owner = sourceRefOf(record);
    // The blocks of a joined record are recordings on their own clocks; its joined copy holds what they said.
    const blocks = record.join
        ? owner
            ? [owner]
            : []
        : Object.entries(record.sources).flatMap(([sourceId, block]) =>
              typeof block.meetingId === "string" ? [{ sourceId, sourceMeetingId: block.meetingId }] : []
          );
    const listed = blocks.some((ref) => ref.sourceId === "recorder");
    return options.ownRecording && !listed ? [...blocks, { sourceId: "recorder", sourceMeetingId: record.id }] : blocks;
}

export interface LinkedSource {
    source: TranscriptSource;
    sourceMeetingId: string;
}

/**
 * Where the record keeps its copy of one source's answers: its own folder for the owner of the lines, a folder of its
 * own for every other source, so a second source never writes over the lines.
 */
export function sourceCopyHolder(store: MeetingStore, record: MeetingRecord, ref: SourceRef): string {
    const folder = store.folder(record.id);
    const owner = sourceRefOf(record);
    return !owner || (owner.sourceId === ref.sourceId && owner.sourceMeetingId === ref.sourceMeetingId)
        ? folder
        : recordingCopyFolder(folder, ref.sourceMeetingId);
}

/**
 * The sources beside the owner of the lines. One that this code cannot open is logged and left out, because a meeting
 * reads without it. `local` answers only from this Mac: the record's copy, or files in its folder.
 */
export async function otherSources(
    record: MeetingRecord,
    store: MeetingStore,
    options: { saveCopy?: boolean; local?: boolean } = {}
): Promise<readonly LinkedSource[]> {
    const owner = sourceRefOf(record);
    const refs = sourceRefsOf(record, { ownRecording: hasOwnRecording(store.folder(record.id)) });
    const opened = await Promise.all(
        (owner ? refs.slice(1) : refs).map(async (ref): Promise<LinkedSource[]> => {
            const { sourceMeetingId } = ref;

            try {
                if (inRecordFolder(ref.sourceId)) {
                    return [{ source: await meetingSource(ref.sourceId, store), sourceMeetingId }];
                }

                const folder = sourceCopyHolder(store, record, ref);

                if (!options.local) {
                    return [
                        { source: await backedSource(ref, folder, { store, save: options.saveCopy }), sourceMeetingId },
                    ];
                }

                const copy = isMeetingSourceId(ref.sourceId)
                    ? copyOnlySource(ref.sourceId, folder, sourceMeetingId)
                    : undefined;
                return copy ? [{ source: copy, sourceMeetingId }] : [];
            } catch (error) {
                log.warn({ error, meeting: record.id, source: ref.sourceId }, "a second source cannot be opened");
                return [];
            }
        })
    );
    return opened.flat();
}

/** Every source of the meeting, opened, the owner of the lines first. An owner that cannot be opened throws. */
export async function linkedSources(
    record: MeetingRecord,
    store: MeetingStore,
    options: { saveCopy?: boolean } = {}
): Promise<readonly LinkedSource[]> {
    const others = await otherSources(record, store, options);
    return sourceRefOf(record) ? [await linkedSource(record, store, options), ...others] : others;
}

/**
 * The source that owns the lines, with its meeting's id. Throws a message ready to print.
 * With the record's `store`, the source keeps the record's own copy of its answers (source-copy.ts) and answers from
 * that copy when it cannot read: its source code cannot be opened, or a read fails. `saveCopy: false` still answers from
 * the copy but never writes it (a probe).
 * A joined record answers from its own copy of the joined meeting (`joinedRecordSource`), with the first recording's
 * meeting id, which that source does not read.
 */
export async function linkedSource(
    record: MeetingRecord,
    store?: MeetingStore,
    options: { saveCopy?: boolean } = {}
): Promise<LinkedSource> {
    if (record.join) {
        return {
            source: await joinedRecordSource(record, store),
            sourceMeetingId: record.join.parts[0]!.sourceMeetingId,
        };
    }

    const ref = sourceRefOf(record);

    if (!ref) {
        throw new MeetingsStateError(
            "no-transcript-source",
            `${record.id} has no source with a transcript. Link one: ${toolCommand("meetings", "link", record.id, "wisprflow:<id>")}`
        );
    }

    if (!store) {
        return { source: await meetingSource(ref.sourceId), sourceMeetingId: ref.sourceMeetingId };
    }

    return {
        source: await backedSource(ref, store.folder(record.id), { store, save: options.saveCopy }),
        sourceMeetingId: ref.sourceMeetingId,
    };
}

/** No provider lookup. Joined recordings own one combined copy, not the first part's transcript. */
export function savedMeetingSource(record: MeetingRecord, store: MeetingStore): LinkedSource | undefined {
    const ref = record.join ? ownedJoinedCopy(record, store)?.ref : sourceRefOf(record);
    if (!ref || !isMeetingSourceId(ref.sourceId)) {
        return;
    }
    const source = copyOnlySource(ref.sourceId, store.folder(record.id), ref.sourceMeetingId);
    return source && { source, sourceMeetingId: ref.sourceMeetingId };
}

/**
 * Brings the record's copy to what its source on this Mac says now, before a step that reads only the copy. A copy made
 * right after a call holds the source's draft: 16 of 73 meetings kept one, with "Me" on every line, while the window
 * showed the final speakers. A source that cannot answer from this Mac leaves the copy as it is, and so does a joined
 * record, which owns its copy.
 */
export async function refreshSavedSource(record: MeetingRecord, store: MeetingStore): Promise<void> {
    const saved = record.join ? undefined : savedMeetingSource(record, store);

    if (!saved || inRecordFolder(saved.source.id)) {
        return;
    }

    try {
        const { source, sourceMeetingId } = await linkedSource(record, store);
        await source.load(sourceMeetingId);
        await Promise.all([source.evidence(sourceMeetingId), source.recordingClock(sourceMeetingId)]);
    } catch (error) {
        log.warn({ error, meeting: record.id }, "the saved source copy could not be brought up to date");
    }
}

/** A saved answer always wins during local completion. No provider dictionary or live evidence calls. */
export async function localCompletionSource(
    record: MeetingRecord,
    store: MeetingStore,
    options: { requireCopy?: boolean } = {}
): Promise<LinkedSource> {
    const folder = store.folder(record.id);
    const owner = record.join ? undefined : sourceRefOf(record);
    if (owner && inRecordFolder(owner.sourceId)) {
        // Its files are on this Mac and can be newer than the copy.
        return {
            source: await meetingSource(owner.sourceId, store),
            sourceMeetingId: owner.sourceMeetingId,
        };
    }
    const saved = savedMeetingSource(record, store);
    if (saved) {
        // The provider declares the physical layout. Reading the declaration opens no provider data.
        const sourceLayout = (
            await meetingSource(saved.source.id).catch((error) => {
                log.debug({ error, sourceId: saved.source.id }, "source layout unavailable");
                return undefined;
            })
        )?.sourceLayout;
        return { ...saved, source: { ...saved.source, sourceLayout } };
    }
    if (options.requireCopy) {
        throw new Error(`${record.id} has no saved transcript copy. No provider data was requested.`);
    }
    if (record.join) {
        throw uncopiedJoin(record, store);
    }
    const { source, sourceMeetingId } = await linkedSource(record);
    return {
        sourceMeetingId,
        source: copyBackedSource(
            {
                ...source,
                load: (id) => source.load(id, { remote: false }),
                recordingClock: (id) => source.recordingClock(id, { remote: false }),
                evidence: async () => null,
                dictionary: async () => [],
            },
            folder,
            { save: false }
        ),
    };
}

/** The source behind the copy kept in `folder`; the copy alone when the running code cannot open the source. */
async function backedSource(
    ref: SourceRef,
    folder: string,
    options: { store: MeetingStore; save?: boolean }
): Promise<TranscriptSource> {
    try {
        return copyBackedSource(await meetingSource(ref.sourceId, options.store), folder, { save: options.save });
    } catch (error) {
        const copy = isMeetingSourceId(ref.sourceId)
            ? copyOnlySource(ref.sourceId, folder, ref.sourceMeetingId)
            : undefined;

        if (!copy) {
            throw error;
        }

        log.warn({ error, folder }, "the source cannot be opened; the record's own copy answers");
        return copy;
    }
}

/**
 * One recording of a joined record as its own source: its source meeting, with that recording's own copy behind it.
 * The copy answers when the provider lost the meeting and is never written, so reading one recording (the join, its
 * repair, a polished file's part) never changes a folder.
 */
export function recordingSource(
    store: MeetingStore,
    recording: RecordingRef,
    joinedId?: string
): Promise<TranscriptSource> {
    return backedSource(recording, recordingCopyHolder(store, recording, joinedId), { store, save: false });
}

/**
 * The folder that keeps one recording's own copy: the joined record's copy of it (`recordingCopyFolder`, written by the
 * join and its repair), else the folder of the record it was (before the join, or a join made before that copy).
 */
export function recordingCopyHolder(store: MeetingStore, recording: RecordingRef, joinedId?: string): string {
    const kept = joinedId ? recordingCopyFolder(store.folder(joinedId), recording.sourceMeetingId) : undefined;
    return kept && hasSourceCopy(kept, recording) ? kept : store.folder(recording.record);
}

/**
 * A joined record's source: its own copy of the joined meeting (`saveJoinedCopy`, written by `join` and
 * `join --repair`), so no read loads a recording's source meeting. The live source answers only the source's own
 * reads (its word list, calendar). A record joined before the join kept that copy is refused with the repair command.
 */
async function joinedRecordSource(record: MeetingRecord, store: MeetingStore | undefined): Promise<TranscriptSource> {
    const owned = store ? ownedJoinedCopy(record, store) : undefined;

    if (!owned) {
        throw uncopiedJoin(record, store);
    }

    const base = await meetingSource(owned.ref.sourceId, store).catch((error: unknown) => {
        log.warn({ error, meeting: record.id }, "the source cannot be opened; the joined record's own copy answers");
        return isMeetingSourceId(owned.ref.sourceId)
            ? copyOnlySource(owned.ref.sourceId, owned.folder, owned.ref.sourceMeetingId)
            : undefined;
    });

    if (!base) {
        throw new Error(`Unknown source "${owned.ref.sourceId}". Known: ${MEETING_SOURCE_IDS.join(", ")}`);
    }

    const source = ownedCopySource({ ...owned, base });

    if (!source) {
        throw uncopiedJoin(record, store);
    }

    return source;
}

/** Why a joined record has no transcript to read: it keeps no copy of it yet, or it was read without its store. */
function uncopiedJoin(record: MeetingRecord, store: MeetingStore | undefined): Error {
    return new Error(
        store
            ? `${record.id} was joined before the join kept its transcript as its own copy; copy it once: ${toolCommand("meetings", "join", record.id, "--repair")}`
            : `${record.id} is a joined meeting, whose transcript is its own copy; it is read with its meeting store.`
    );
}

/** Where a joined record keeps its own copy, when it keeps one. */
function ownedJoinedCopy(
    record: MeetingRecord,
    store: MeetingStore
): { folder: string; ref: SourceCopyRef } | undefined {
    const parts: JoinPart[] = record.join?.parts ?? [];

    if (parts.length === 0) {
        return undefined;
    }

    const folder = store.folder(record.id);
    const ref = joinedCopyRef(parts);
    return hasSourceCopy(folder, ref) ? { folder, ref } : undefined;
}

/** The linked source's transcript, on its own labels; with `store`, the record's copy answers when the source cannot. */
export async function meetingTranscript(record: MeetingRecord, store?: MeetingStore): Promise<TranscriptEntry[]> {
    const { source, sourceMeetingId } = await linkedSource(record, store);
    return (await source.load(sourceMeetingId)).transcript;
}

function composedTranscript(entries: TranscriptEntry[]): TranscriptEntry[] {
    return entries.map((entry) => ({ ...entry, speaker: entry.speaker.normalize("NFC") }));
}

/** The record's own copy of its source, read at once. Undefined when the record keeps no copy. */
export function copiedMeeting(record: MeetingRecord, store: MeetingStore): SourceMeeting | undefined {
    const ref = record.join ? ownedJoinedCopy(record, store)?.ref : sourceRefOf(record);
    const copy = ref && readSourceCopy(store.folder(record.id), "meeting", ref);
    return copy ? { ...copy.value, transcript: composedTranscript(copy.value.transcript) } : undefined;
}

/** The speaker evidence in the record's own copy of its source, with the name of the account that recorded it. */
export function copiedEvidence(record: MeetingRecord, store: MeetingStore) {
    const ref = record.join ? ownedJoinedCopy(record, store)?.ref : sourceRefOf(record);
    return (ref && readSourceCopy(store.folder(record.id), "evidence", ref)?.value) ?? undefined;
}

/** The transcript in the record's own copy of its source. */
export function copiedTranscript(record: MeetingRecord, store: MeetingStore): TranscriptEntry[] | undefined {
    return copiedMeeting(record, store)?.transcript;
}

/**
 * Explicit local-only read for previews: the source registry owns the capability and no remote fallback runs. A joined
 * record reads its own copy, which is local by nature.
 */
export async function localMeetingTranscript(record: MeetingRecord, store?: MeetingStore): Promise<TranscriptEntry[]> {
    if (record.join) {
        const owned = store ? ownedJoinedCopy(record, store) : undefined;
        const copy = owned ? readSourceCopy(owned.folder, "meeting", owned.ref) : undefined;

        if (!copy) {
            throw uncopiedJoin(record, store);
        }

        return copy.value.transcript;
    }

    const ref = sourceRefOf(record);
    if (!ref) {
        throw new MeetingsStateError("no-transcript-source", `${record.id} has no linked local transcript to preview.`);
    }
    if (!isMeetingSourceId(ref.sourceId)) {
        throw new Error(`Unknown source "${ref.sourceId}". Known: ${MEETING_SOURCE_IDS.join(", ")}`);
    }
    try {
        const meetings = store ?? new MeetingStore();
        const local = await MEETING_SOURCES[ref.sourceId].localTranscript(ref.sourceMeetingId, meetings);
        const saved = readSourceCopy(meetings.folder(record.id), "meeting", ref)?.value;
        // The items of this record name its lines by the times of its copy, also when the source has since lost the
        // live lines that showed where they stand (`heldLines`).
        const held =
            saved && (local.lineShifts || saved.lineShifts) && hasLinesElsewhere(saved.transcript, local.transcript);
        return composedTranscript(held ? saved.transcript : local.transcript);
    } catch (error) {
        const saved = store ? readSourceCopy(store.folder(record.id), "meeting", ref) : undefined;

        if (!saved) {
            throw error;
        }

        log.warn({ error, meeting: record.id }, "the source cannot answer a local read; the record's own copy answers");
        return composedTranscript(saved.value.transcript);
    }
}
