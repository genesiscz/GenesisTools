import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import type { MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { CallTimeline } from "./call-timeline";
import { validUntil } from "./evidence-sources";
import { type EvidencePart, OpenedMeeting } from "./opened-meeting";
import { checkRecordingMarks, hasCallReadings } from "./own-recording/marks-check-read";
import { MEETING_PLATFORMS } from "./platforms";
import { microphoneSentences } from "./recorded-microphones";
import { pieceSpan, type SoundTrack } from "./sound";
import { soundGaps } from "./sound-gaps";
import { describeSources, type SourceReportInput } from "./source-report";
import type { MeetingSourcesReport } from "./source-report-schema";
import { inRecordFolder, type LinkedSource, linkedSources, sourceRefOf } from "./sources";

const { log } = logger.scoped("meetings-sources");

/** Whether a track is a source's own: a provider's recording, or the recorder's files in the meeting folder. */
function belongsTo(track: SoundTrack, sourceId: MeetingSourceId): boolean {
    return track.from.kind === "source" ? track.from.source === sourceId : inRecordFolder(sourceId);
}

/** The tracks whose files are there: a recording that the retention removed keeps its rows and has no sound. */
async function presentTracks(opened: OpenedMeeting): Promise<SoundTrack[]> {
    try {
        return (await opened.sound()).tracks.map((track) => ({
            ...track,
            pieces: track.pieces.filter((piece) => existsSync(piece.path)),
        }));
    } catch (error) {
        log.warn({ error, meeting: opened.record.id }, "the sound cannot be read; the report tells of none");
        return [];
    }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The lines, or why there are none in the words of the source that would give them. */
async function linesOf(opened: OpenedMeeting, parts: readonly EvidencePart[]): Promise<SourceReportInput["lines"]> {
    try {
        const { source, sourceMeetingId } = opened.hasLines ? await opened.linked() : (parts[0]?.linked ?? {});

        if (!source || !sourceMeetingId) {
            return { missing: "Nobody wrote this meeting down." };
        }

        const { transcript, lineShifts, heldLineShifts } = await source.load(sourceMeetingId);
        const shifts = heldLineShifts ?? lineShifts;
        const lines = new TranscriptLines(transcript);
        const starts = lines.entries.map((entry, index) => ({ from: entry.startSec ?? 0, to: lines.end(index) ?? 0 }));
        return {
            count: lines.entries.length,
            fromSec: starts[0]?.from ?? 0,
            toSec: starts.reduce((last, { to }) => Math.max(last, to), 0),
            ...(shifts ? { shifts: { lines: shifts, held: heldLineShifts !== undefined } } : {}),
        };
    } catch (error) {
        log.debug({ error, meeting: opened.record.id }, "the source gives no lines");
        return { missing: messageOf(error) };
    }
}

/**
 * The length on the clock of the lines: to the end of the meeting, and to the last line when that is later. Without an
 * end: to the last thing that any source or track holds.
 */
function lengthOf(input: {
    record: MeetingRecord;
    timeline: CallTimeline;
    lines: SourceReportInput["lines"];
    parts: readonly EvidencePart[];
    tracks: readonly SoundTrack[];
}): number {
    const { record, timeline, lines, parts, tracks } = input;
    const lastLine = "missing" in lines ? 0 : lines.toSec;

    if (record.end) {
        return Math.max(lastLine, timeline.secAt(Date.parse(record.end)));
    }

    const ends = [
        ...parts.flatMap(({ evidence }) => [
            ...(evidence?.segments ?? []).map((segment) => segment.endSec),
            ...(evidence?.speaking ?? []).map(validUntil),
        ]),
        ...tracks.flatMap((track) => track.pieces.map((piece) => pieceSpan(piece).toSec)),
    ];
    return ends.filter(Number.isFinite).reduce((last, end) => Math.max(last, end), lastLine);
}

function noCallWindow({ platform }: MeetingRecord): string | undefined {
    if (!platform) {
        return "No call app is known for this meeting.";
    }

    const { label, capabilities } = MEETING_PLATFORMS[platform];
    return capabilities.speaking ? undefined : `The call window of ${label} cannot be read.`;
}

/**
 * `meetings sources <meeting>` for every door: what each source of a meeting gave. It reads what was saved, starts no
 * measurement and writes nothing, not even the record's copy of a source.
 */
export async function meetingSources(options: {
    store: MeetingStore;
    record: MeetingRecord;
    config: MeetingsConfig;
    /** Replaces the sources of the record (a test's fake ones), the owner of the lines first. */
    linked?: LinkedSource | readonly LinkedSource[];
}): Promise<MeetingSourcesReport> {
    const { store, record, config } = options;
    const linked =
        options.linked ?? (sourceRefOf(record) ? await linkedSources(record, store, { saveCopy: false }) : undefined);
    const opened = OpenedMeeting.of(store, record, linked, config);
    const [parts, tracks] = await Promise.all([opened.evidenceParts(), presentTracks(opened)]);
    const lines = await linesOf(opened, parts);
    const timeline =
        opened.hasLines && !("missing" in lines) ? await opened.timeline() : CallTimeline.stored(record, store);
    const missing = noCallWindow(record);
    const marks = hasCallReadings(store.folder(record.id))
        ? await checkRecordingMarks({ store, record, config, ...(linked ? { linked } : {}) })
        : undefined;
    const lengthSec = lengthOf({ record, timeline, lines, parts, tracks });
    const shifts = "missing" in lines ? [] : (lines.shifts?.lines ?? []);
    const report = describeSources({
        meeting: record.id,
        lengthSec,
        lines,
        ...(missing ? { noCallWindow: missing } : {}),
        sources: parts.map(({ linked: { source }, evidence, failure }, index) => ({
            source,
            ownsWords: opened.hasLines && index === 0,
            evidence,
            ...(failure ? { failure } : {}),
            tracks: tracks.filter((track) => belongsTo(track, source.id)),
            ...(opened.hasLines && index === 0 && !inRecordFolder(source.id)
                ? { soundGaps: soundGaps({ store, record, source, evidence, shifts, lengthSec }) }
                : {}),
            ...(inRecordFolder(source.id)
                ? {
                      microphones: microphoneSentences(record.recording, (iso) =>
                          formatClock(Math.max(0, timeline.secAt(Date.parse(iso))))
                      ),
                  }
                : {}),
        })),
    });
    return marks ? { ...report, marks: { verdict: marks.verdict, text: marks.text } } : report;
}
