import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { concurrentMap } from "@genesiscz/utils/async";
import { toFloat32AudioWindow } from "@genesiscz/utils/audio/converter";
import { isInsideDir } from "@genesiscz/utils/fs/canonical";
import { sha256FileAsync } from "@genesiscz/utils/fs/hash";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { MeetingsConfig } from "@genesiscz/utils/meetings/config";
import type { ChannelLayout } from "@genesiscz/utils/meetings/energy";
import type { MeetingSourceId } from "@genesiscz/utils/meetings/sources";
import { AUDIO_SOURCES, type AudioSource } from "@genesiscz/utils/screen-recorder/control";
import { z } from "zod";
import { probeAudio } from "./audio";
import { CallTimeline } from "./call-timeline";
import { channelForSeat } from "./engine/signal/channel";
import { type PieceClockMap, type TranscriptSpan, transcriptToSamples } from "./engine/signal/clock";
import { type PhysicalSpan, VerifiedPcm } from "./engine/signal/VerifiedPcm";
import type { OpenedMeeting } from "./opened-meeting";
import {
    ALIGN_MATCH_SEC,
    ALIGN_SEARCH_SEC,
    alignPiece,
    alignReferenceFromSec,
    joinShapes,
    SHAPE_STEP_SEC,
    type SoundShape,
    soundShape,
} from "./sound-align";
import {
    type ClockCorrections,
    hasClockStep,
    measuredCorrection,
    readSoundClock,
    type SoundClock,
} from "./sound-clock";
import { type ClockSteps, findClockSteps, type StampedPiece } from "./sound-steps";
import { present, recordSourceAudio } from "./source-audio";
import { isMeetingSourceId } from "./sources";

const { log } = logger.scoped("meetings-sound");

/**
 * The sound of one meeting: the source's own recording (its two channels) and the tracks the Meetings recorder kept
 * (`<meeting>/audio/`, listed in `audio.jsonl`). This is the one module that knows pieces, clocks, channels and which
 * track is best for a seat.
 */

export const AUDIO_FOLDER = "audio";
export const AUDIO_INDEX = "audio.jsonl";
const SOURCE_TRACK_KINDS = ["source-mic", "source-call"] as const;
export const TRACK_KINDS = [...SOURCE_TRACK_KINDS, "mic-raw", "system"] as const;
export type TrackKind = (typeof TRACK_KINDS)[number];
export type Seat = "mic" | "call";
export type SoundPurpose = "listen" | "voice";

/** How a row of `audio.jsonl` came to be: absent or `normal` is a track the capture handed over. */
export const AUDIO_ROW_KEPT = ["normal", "salvaged"] as const;

/** `audio/<name>`: one file directly in the audio folder, never a path that climbs out of it. */
function isAudioFolderFile(file: string): boolean {
    const [folder, name, ...rest] = file.split("/");
    return (
        folder === AUDIO_FOLDER && !!name && rest.length === 0 && name !== "." && name !== ".." && !name.includes("\\")
    );
}

/** A row of `<meeting>/audio.jsonl`. Rows from before `zeroAt` and `kept` stay valid. */
export const audioRowSchema = z.object({
    /** The file, relative to the meeting folder (`audio/<frame name>-<source>.m4a`). */
    file: z.string().refine(isAudioFolderFile, "an audio row names a file directly in audio/"),
    source: z.enum(AUDIO_SOURCES),
    /** The capture's first frame on the wall clock. */
    at: z.string(),
    durationMs: z.number().default(0),
    mutedSpans: z.array(z.tuple([z.number(), z.number()])).default([]),
    /** File-relative ms. A span beyond durationMs marks a gap before the next file, without extending playback. */
    lostSpans: z.array(z.tuple([z.number(), z.number()])).optional(),
    /** Same order as lostSpans. Older writers only saved offsets. */
    lostSpanReasons: z.array(z.string()).optional(),
    /** Wall time of the file's second 0 (`at` + the engine's `startOffsetMs`). Absent: readers use `at`. */
    zeroAt: z.string().optional(),
    /** `salvaged`: the file was found in `.piece/` at a start or after the loop; its times come from the file. */
    kept: z.enum(AUDIO_ROW_KEPT).optional(),
});
export type AudioRow = z.infer<typeof audioRowSchema>;

/** The wall time of a row's second 0. */
export function audioRowZeroMs(row: AudioRow): number {
    return Date.parse(row.zeroAt ?? row.at);
}

/**
 * The rows of a meeting's `audio.jsonl`; a malformed row is skipped with a warning, and so is a row whose file
 * resolves (through a symlink) outside the meeting's `audio/` folder.
 */
export function readAudioRows(folder: string): AudioRow[] {
    const index = join(folder, AUDIO_INDEX);

    if (!existsSync(index)) {
        return [];
    }

    return readFileSync(index, "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .flatMap((line) => {
            try {
                const raw: unknown = SafeJSON.parse(line, { strict: true });
                if (raw && typeof raw === "object" && "event" in raw && raw.event === "sound-loss") {
                    return []; // This interval has no media file.
                }
                const row = audioRowSchema.safeParse(raw);

                if (row.success && !isInsideDir(join(folder, AUDIO_FOLDER), join(folder, row.data.file))) {
                    log.warn(
                        { index, file: row.data.file },
                        "skipping an audio row whose file leaves the audio folder"
                    );
                    return [];
                }

                if (row.success) {
                    return [row.data];
                }

                log.warn({ index, issues: row.error.issues.length }, "skipping an audio row of an unknown shape");
                return [];
            } catch (err) {
                log.warn({ err, index }, "skipping a malformed audio row");
                return [];
            }
        });
}

export function appendAudioRow(folder: string, row: AudioRow): void {
    appendFileSync(join(folder, AUDIO_INDEX), `${SafeJSON.stringify(row)}\n`);
}

export interface SoundPiece {
    path: string;
    channel?: 0 | 1;
    /** The piece's second 0 on the transcript clock. */
    zeroSec: number;
    durationSec: number;
    /** Seconds of the file (from its second 0) with no real sound: the microphone was muted or the writer lost it. */
    unheard?: ReadonlyArray<readonly [number, number]>;
    /**
     * Only on a recording whose clock has a step (`SoundClock.later` with `lostFrom`): the seconds of the file that
     * `zeroSec` holds for. A file that a step cuts is a piece on each side, and what lies between is on none.
     */
    stretch?: {
        fromSec: number;
        toSec: number;
        /** Second 0 on its recording's clock before any step: two files that were recorded together stay together. */
        recordedZeroSec: number;
    };
}

/** Where a piece lies on the transcript clock. */
export function pieceSpan(piece: SoundPiece): { fromSec: number; toSec: number } {
    return {
        fromSec: piece.zeroSec + (piece.stretch?.fromSec ?? 0),
        toSec: piece.zeroSec + (piece.stretch?.toSec ?? piece.durationSec),
    };
}

export interface SoundTrack {
    kind: TrackKind;
    seat: Seat;
    processing: "processed" | "raw" | "unknown";
    from: { kind: "source"; source: MeetingSourceId } | { kind: "recorder" };
    /** zeroSec is on the transcript clock. */
    pieces: SoundPiece[];
    /** `source`: the source's own clock; `measured`: matched to the source's sound; `stamp`: the wall-clock stamps. */
    clock: "source" | "measured" | "stamp";
}

export interface SoundSlice {
    track: TrackKind;
    path: string;
    channel?: 0 | 1;
    fileFromSec: number;
    fileToSec: number;
    clock: SoundTrack["clock"];
}

export interface VerifiedSoundSlice extends SoundSlice {
    /** The source or measured recorder piece's zero on this presentation clock. */
    sourceClockZeroSec?: number;
}

export interface SliceRequest {
    seat: Seat;
    fromSec: number;
    toSec: number;
    purpose: SoundPurpose;
    /** This track only, whatever the order of preference says. */
    track?: TrackKind;
}

export interface MeetingSound {
    readonly tracks: readonly SoundTrack[];
    /** The best track of the seat for the purpose that covers the span; undefined when none covers it. */
    slice(request: SliceRequest): SoundSlice | undefined;
    /** A comparison may use only independently routed source channels or measured recorder tracks. */
    verifiedVoiceSlice?(request: Omit<SliceRequest, "purpose">): VerifiedSoundSlice | undefined;
    /**
     * A play from `span.fromSec` on through the track of this kind; `soundRunOf` reads it, with `soundRun` over
     * `tracks` for a sound that has none (a joined meeting's has one: its tracks' pieces sit on the joined clock).
     */
    run?(kind: TrackKind, span: { fromSec: number; toSec?: number }): SoundSlice[];
}

/** Which track kind a recorder source makes. */
const RECORDER_KIND: Record<AudioSource, TrackKind> = { mic: "mic-raw", system: "system" };
const SEAT_OF: Record<TrackKind, Seat> = {
    "source-mic": "mic",
    "mic-raw": "mic",
    "source-call": "call",
    system: "call",
};
const FROM_RECORDER: Record<TrackKind, boolean> = {
    "source-mic": false,
    "source-call": false,
    "mic-raw": true,
    system: true,
};

/**
 * The order of tracks per purpose and seat. The voice purpose takes a recorder track only when its clock is
 * `measured` (a voice sample cut on a stamp can hold the neighbour's words).
 */
export const PREFERENCE: Record<SoundPurpose, Record<Seat, readonly TrackKind[]>> = {
    listen: { mic: ["mic-raw", "source-mic"], call: ["source-call", "system"] },
    voice: { mic: ["mic-raw", "source-mic"], call: ["source-call", "system"] },
};

export interface SoundInputs {
    /** The meeting folder (the `audio.jsonl` rows name files relative to it). */
    folder: string;
    /** The wall time of transcript second 0. */
    timelineZeroMs: number;
    rows: readonly AudioRow[];
    /**
     * The source's recording: its file, its id, which channel is the microphone, its length; `pieces` when the file
     * was put together from several recordings (`meetings join`), each at its second 0 on the transcript clock.
     */
    source?: {
        path: string;
        source: MeetingSourceId;
        layout: ChannelLayout;
        durationSec: number;
        /** Each with its own channel layout when it was calibrated alone; else the record's `layout` applies. */
        pieces?: ReadonlyArray<{ path: string; zeroSec: number; durationSec: number; layout?: ChannelLayout }>;
    };
    clock?: SoundClock;
    /** `source`: the recorder tracks are never chosen by preference (an explicit `track` still is). */
    tracks: MeetingsConfig["global"]["playback"]["tracks"];
}

/** The source channel of each seat; an unknown layout leaves the call on the right channel, as suggest does. */
function sourceChannels(layout: ChannelLayout): Record<Seat, 0 | 1> {
    return layout === "right-mic" ? { mic: 1, call: 0 } : { mic: 0, call: 1 };
}

/** A part of a recorder piece that one correction holds for, in the seconds of the file. */
interface PiecePart {
    row: AudioRow;
    correctionSec: number | undefined;
    fromSec: number;
    toSec: number;
}

/**
 * The parts of a recorder piece by the measured clock: the whole piece with its recording's correction (undefined when
 * not measured), or what the steps of the clock leave of it.
 */
function partsOf(clock: SoundClock | undefined, row: AudioRow): PiecePart[] {
    const zeroMs = audioRowZeroMs(row);
    const durationSec = row.durationMs / 1000;
    const later = (clock?.later ?? []).toSorted((a, b) => Date.parse(a.from) - Date.parse(b.from));
    const correctionIn = (stretch: { sources: ClockCorrections } | undefined) =>
        stretch && measuredCorrection(stretch, row.source);
    const parts: PiecePart[] = [];
    let current: { sources: ClockCorrections } | undefined =
        later.filter((entry) => Date.parse(entry.from) <= zeroMs).at(-1) ?? clock;
    let fromSec = 0;

    for (const entry of later) {
        const resumesSec = (Date.parse(entry.from) - zeroMs) / 1000;

        if (entry.lostFrom === undefined || resumesSec <= 0) {
            continue;
        }

        const lostSec = Math.min(durationSec, Math.max(fromSec, (Date.parse(entry.lostFrom) - zeroMs) / 1000));

        if (lostSec > fromSec) {
            parts.push({ row, correctionSec: correctionIn(current), fromSec, toSec: lostSec });
        }

        if (resumesSec >= durationSec) {
            return parts;
        }

        fromSec = resumesSec;
        current = entry;
    }

    return [...parts, { row, correctionSec: correctionIn(current), fromSec, toSec: durationSec }];
}

function recorderTrackRows(inputs: Pick<SoundInputs, "rows" | "clock">) {
    return AUDIO_SOURCES.flatMap((source) => {
        const rows = inputs.rows.filter((row) => row.source === source);

        if (rows.length === 0) {
            return [];
        }

        const parts = rows.flatMap((row) => partsOf(inputs.clock, row));
        const clock: SoundTrack["clock"] = parts.every((one) => one.correctionSec !== undefined) ? "measured" : "stamp";
        return [{ kind: RECORDER_KIND[source], source, parts, clock }];
    });
}

/** The recorder tracks per source, each piece on the transcript clock, corrected when its source was measured. */
function recorderTracks(inputs: SoundInputs): SoundTrack[] {
    const stepped = hasClockStep(inputs.clock);
    // The recordings of a joined meeting that start in it (an entry without `lostFrom`); each was measured by itself.
    const starts = (inputs.clock?.later ?? [])
        .filter((entry) => entry.lostFrom === undefined)
        .toSorted((a, b) => Date.parse(a.from) - Date.parse(b.from));
    const recordingOf = (row: AudioRow) =>
        starts.filter((entry) => Date.parse(entry.from) <= audioRowZeroMs(row)).at(-1) ?? inputs.clock;
    return recorderTrackRows(inputs).map(({ kind, source, parts, clock }) => {
        const pieces = parts
            .map(({ row, correctionSec, fromSec, toSec }): SoundPiece => {
                const unheard = [...row.mutedSpans, ...(row.lostSpans ?? [])].map(
                    ([fromMs, toMs]) => [fromMs / 1000, toMs / 1000] as const
                );
                const stampSec = (audioRowZeroMs(row) - inputs.timelineZeroMs) / 1000;
                const recordedZeroSec = stampSec + (recordingOf(row)?.sources[source]?.correctionSec ?? 0);
                return {
                    path: join(inputs.folder, row.file),
                    zeroSec: stampSec + (correctionSec ?? 0),
                    durationSec: row.durationMs / 1000,
                    ...(unheard.length > 0 ? { unheard } : {}),
                    ...(stepped ? { stretch: { fromSec, toSec, recordedZeroSec } } : {}),
                };
            })
            .sort((a, b) => pieceSpan(a).fromSec - pieceSpan(b).fromSec);
        return {
            kind,
            seat: SEAT_OF[kind],
            // The engine sets no voice processing; whether the microphone is raw is what sound-probe measures.
            processing: source === "system" ? "raw" : "unknown",
            from: { kind: "recorder" },
            pieces,
            clock,
        };
    });
}

/** The source's two channels, each a piece per recording: the recordings themselves, never a file put together from them. */
function sourceTracks(source: NonNullable<SoundInputs["source"]>, verified = false): SoundTrack[] {
    const listed = source.pieces ?? [{ path: source.path, zeroSec: 0, durationSec: source.durationSec }];
    const recordings = listed.map(({ layout, ...one }, index) => ({
        ...one,
        // A recording holds the time to its end, never past the next one's second 0 (a length that did not read is
        // infinite).
        durationSec: Math.min(one.durationSec, (listed[index + 1]?.zeroSec ?? Number.POSITIVE_INFINITY) - one.zeroSec),
        // Each recording's microphone sits on its own channel; one calibrated as unknown takes the record's layout.
        channels: sourceChannels(layout && layout !== "unknown" ? layout : source.layout),
        verifiedLayout: layout ?? (source.pieces ? "unknown" : source.layout),
    }));
    return SOURCE_TRACK_KINDS.map((kind) => ({
        kind,
        seat: SEAT_OF[kind],
        processing: "unknown",
        from: { kind: "source", source: source.source },
        pieces: recordings.flatMap(({ channels, verifiedLayout, ...one }) => {
            const seat = SEAT_OF[kind];
            const channel = verified ? channelForSeat({ seat, layout: verifiedLayout }) : channels[seat];
            return channel === undefined ? [] : [{ ...one, channel }];
        }),
        clock: "source",
    }));
}

/** The meeting's sound from what was read: the source's two channels first, then the recorder's tracks. */
export function meetingSound(inputs: SoundInputs): MeetingSound {
    const tracks: readonly SoundTrack[] = [
        ...(inputs.source ? sourceTracks(inputs.source) : []),
        ...recorderTracks(inputs),
    ];

    let verifiedTracks: readonly SoundTrack[] | undefined;
    return {
        tracks,
        run(kind, span) {
            const track = tracks.find((one) => one.kind === kind);
            return track ? soundRun(track, span) : [];
        },
        slice(request) {
            return sliceTracks({ request, tracks, preference: inputs.tracks });
        },
        verifiedVoiceSlice(request) {
            verifiedTracks ??= [
                ...(inputs.source ? sourceTracks(inputs.source, true) : []),
                ...tracks.filter((track) => track.from.kind === "recorder" && track.clock === "measured"),
            ];
            return sliceTracks({
                request: { ...request, purpose: "voice" },
                tracks: verifiedTracks,
                preference: inputs.tracks,
                verified: true,
            });
        },
    };
}

function sliceTracks(options: {
    request: SliceRequest;
    tracks: readonly SoundTrack[];
    preference: SoundInputs["tracks"];
    verified?: boolean;
}): VerifiedSoundSlice | undefined {
    const { request, tracks, preference, verified } = options;
    if (request.toSec <= request.fromSec) {
        return undefined;
    }

    const order = request.track
        ? [request.track]
        : PREFERENCE[request.purpose][request.seat].filter((kind) => preference === "best" || !FROM_RECORDER[kind]);

    for (const kind of order) {
        const track = tracks.find((one) => one.kind === kind && one.seat === request.seat);

        if (!track) {
            continue;
        }

        if (request.purpose === "voice" && track.from.kind === "recorder" && track.clock !== "measured") {
            continue;
        }

        // A muted or lost span is silence in the file: neither listening nor a voice sample may take it.
        const covers = (one: SoundPiece) =>
            pieceSpan(one).fromSec <= request.fromSec &&
            request.toSec <= pieceSpan(one).toSec &&
            !one.unheard?.some(
                ([fromSec, toSec]) => request.fromSec - one.zeroSec < toSec && request.toSec - one.zeroSec > fromSec
            );
        if (verified && track.pieces.filter(covers).length > 1) {
            continue;
        }

        const piece = track.pieces.find(covers);

        if (piece) {
            return {
                track: kind,
                path: piece.path,
                ...(piece.channel !== undefined ? { channel: piece.channel } : {}),
                fileFromSec: request.fromSec - piece.zeroSec,
                fileToSec: request.toSec - piece.zeroSec,
                clock: track.clock,
                ...(verified ? { sourceClockZeroSec: piece.zeroSec } : {}),
            };
        }
    }

    return undefined;
}

/**
 * A play from `span.fromSec` on through one track: each of its pieces from there to `span.toSec` (else the track's end),
 * in order, as a slice of its file. A piece starts where the one before it ended, so an overlap plays once, and the
 * time between two pieces (nothing was recorded) is skipped. A muted or lost span plays as the silence the file holds:
 * the asked second chose the track, and a later span that was not heard never switches it.
 */
export function soundRun(track: SoundTrack, span: { fromSec: number; toSec?: number }): SoundSlice[] {
    const parts: SoundSlice[] = [];
    let playedToSec = span.fromSec;

    for (const piece of track.pieces) {
        const { fromSec: startSec, toSec: endSec } = pieceSpan(piece);

        if (span.toSec !== undefined && startSec >= span.toSec) {
            break;
        }

        if (endSec <= playedToSec) {
            continue;
        }

        parts.push({
            track: track.kind,
            path: piece.path,
            ...(piece.channel !== undefined ? { channel: piece.channel } : {}),
            fileFromSec: Math.max(playedToSec, startSec) - piece.zeroSec,
            fileToSec: Math.min(
                piece.stretch?.toSec ?? piece.durationSec,
                (span.toSec ?? Number.POSITIVE_INFINITY) - piece.zeroSec
            ),
            clock: track.clock,
        });
        playedToSec = endSec;
    }

    return parts;
}

/** A play from `span.fromSec` on through the sound's track of `kind`: its own `run`, else `soundRun` over the track. */
export function soundRunOf(
    sound: MeetingSound,
    kind: TrackKind,
    span: { fromSec: number; toSec?: number }
): SoundSlice[] {
    if (sound.run) {
        return sound.run(kind, span);
    }

    const track = sound.tracks.find((one) => one.kind === kind);
    return track ? soundRun(track, span) : [];
}

/** The transcript timeline: the source's when the record has one and it answers, else the stored clock. */
async function soundTimeline(opened: OpenedMeeting): Promise<CallTimeline> {
    if (!opened.sourceRef) {
        return CallTimeline.stored(opened.record, opened.store);
    }

    try {
        return await opened.timeline();
    } catch (err) {
        log.warn({ err, meeting: opened.record.id }, "the source's clock is unavailable; the stored clock is used");
        return CallTimeline.stored(opened.record, opened.store);
    }
}

async function sourceSoundFile(opened: OpenedMeeting): Promise<{ path: string; source: MeetingSourceId } | undefined> {
    const ref = opened.sourceRef;

    if (!ref || !isMeetingSourceId(ref.sourceId)) {
        return undefined;
    }

    try {
        return { path: await opened.audioPath(), source: ref.sourceId };
    } catch (err) {
        log.debug({ err, meeting: opened.record.id }, "the source keeps no sound for this meeting");
        return undefined;
    }
}

/** A file's length; one that does not read counts as covering every span. */
async function soundLength(path: string): Promise<number> {
    try {
        return (await probeAudio(path)).durationSec;
    } catch (err) {
        log.debug({ err, path }, "the source sound's length is unknown; it counts as covering every span");
        return Number.POSITIVE_INFINITY;
    }
}

async function soundSource(opened: OpenedMeeting): Promise<SoundInputs["source"]> {
    const file = await sourceSoundFile(opened);
    if (!file) {
        return undefined;
    }

    // A recording whose file is gone is not offered as a piece: soundLength counts an unreadable file as covering every
    // span, so it would be picked for a time whose sound cannot play. With none left, the combined file plays.
    const kept = recordSourceAudio(opened.record)?.pieces?.filter((piece) => present(piece));
    const pieces = kept?.length ? kept : undefined;
    return {
        ...file,
        layout: opened.record.evidence?.channels?.layout ?? "unknown",
        durationSec: await soundLength(file.path),
        ...(pieces
            ? {
                  pieces: await Promise.all(
                      pieces.map(async (piece) => ({
                          path: piece.path,
                          zeroSec: piece.offsetMs / 1000,
                          durationSec: await soundLength(piece.path),
                          ...(piece.layout ? { layout: piece.layout } : {}),
                      }))
                  ),
              }
            : {}),
    };
}

function readRecorderInputs(opened: OpenedMeeting) {
    const folder = opened.store.folder(opened.record.id);
    const clock = readSoundClock(folder);
    return { folder, rows: readAudioRows(folder), ...(clock ? { clock } : {}) };
}

interface ListedSoundTrack {
    kind: TrackKind;
    holder: "record" | MeetingSourceId;
    clock: SoundTrack["clock"];
}

/** Whether our own microphone track is on disk, only in the index (its files are gone), or was never recorded. */
export function ownMicrophone(opened: OpenedMeeting): "present" | "gone" | "none" {
    const { folder, rows } = readRecorderInputs(opened);
    const mic = rows.filter((row) => row.source === "mic");

    if (mic.length === 0) {
        return "none";
    }

    return mic.some((row) => existsSync(join(folder, row.file))) ? "present" : "gone";
}

/** Listing a track needs its file or recorder rows, without the playback reads for duration and transcript time. */
export async function listSoundTracks(opened: OpenedMeeting): Promise<ListedSoundTrack[]> {
    const file = await sourceSoundFile(opened);
    const tracks: ListedSoundTrack[] = [];
    if (file) {
        const holder = recordSourceAudio(opened.record)?.path === file.path ? "record" : file.source;
        for (const kind of SOURCE_TRACK_KINDS) {
            tracks.push({ kind, holder, clock: "source" });
        }
    }

    for (const { kind, clock } of recorderTrackRows(readRecorderInputs(opened))) {
        tracks.push({ kind, holder: "record", clock });
    }

    return tracks;
}

/** Everything `meetingSound` needs, read from the meeting's folder, its source and the settings. */
export async function readSoundInputs(opened: OpenedMeeting): Promise<SoundInputs> {
    const [timeline, source, config] = await Promise.all([soundTimeline(opened), soundSource(opened), opened.config()]);
    return {
        ...readRecorderInputs(opened),
        timelineZeroMs: timeline.zeroMs,
        ...(source ? { source } : {}),
        tracks: config.global.playback.tracks,
    };
}

/** The meeting's sound; `OpenedMeeting.sound()` memoises it. */
export async function loadMeetingSound(opened: OpenedMeeting): Promise<MeetingSound> {
    return meetingSound(await opened.soundInputs());
}

/** One recorder piece measured against the source: the stamp, the measured second 0 and whether the peak was clear. */
export interface PieceClock {
    source: AudioSource;
    file: string;
    stampSec: number;
    zeroSec: number;
    clear: boolean;
}

/** Decoded at this rate: the envelope needs no more. */
const ALIGN_RATE = 16_000;

/** The longest window that one decode gives. */
const WINDOW_SEC = 60;
const DECODERS = 4;

/** What the steps of a clock are measured on: our tracks in windows, each on the clock of its stamps. */
function stampedPieces(inputs: SoundInputs): StampedPiece[] {
    return inputs.rows.flatMap((row) => {
        const stampSec = (audioRowZeroMs(row) - inputs.timelineZeroMs) / 1000;
        const durationSec = row.durationMs / 1000;
        return Array.from({ length: Math.ceil(durationSec / WINDOW_SEC) }, (_, index) => {
            const fromSec = index * WINDOW_SEC;
            return {
                source: row.source,
                file: row.file,
                fromSec,
                stampSec: stampSec + fromSec,
                durationSec: Math.min(WINDOW_SEC, durationSec - fromSec),
            };
        });
    });
}

/** Where the sound itself puts our tracks (`findClockSteps`); undefined when no minute of them has a clear place. */
async function comparedClock(options: {
    inputs: SoundInputs;
    source: NonNullable<SoundInputs["source"]>;
    signal?: AbortSignal;
}): Promise<ClockSteps | undefined> {
    const { inputs, source, signal } = options;
    const channels = sourceChannels(source.layout);
    const shapes = new Map<string, Promise<SoundShape | undefined>>();
    const decode = (path: string, window: { fromSec: number; toSec: number; channel?: 0 | 1 }) => {
        const key = SafeJSON.stringify([path, window]);
        const shape =
            shapes.get(key) ??
            toFloat32AudioWindow(path, { ...window, signal }).then(
                (samples) => soundShape(samples, ALIGN_RATE),
                (err: unknown) => {
                    signal?.throwIfAborted();
                    log.warn(
                        { err, path, ...window },
                        "a minute of sound does not decode; the clock is measured without it"
                    );
                    return undefined;
                }
            );
        shapes.set(key, shape);
        return shape;
    };
    return findClockSteps({
        pieces: stampedPieces(inputs),
        sourceEndSec: source.durationSec,
        shapeOf: ({ file, fromSec, durationSec }) =>
            decode(join(inputs.folder, file), { fromSec, toSec: fromSec + durationSec }),
        referenceOf: async (recorderSource, fromStep, toStep) => {
            const windowSteps = Math.round(WINDOW_SEC / SHAPE_STEP_SEC);
            const first = Math.max(0, Math.floor(fromStep / windowSteps));
            const last = Math.floor(Math.min(toStep, source.durationSec / SHAPE_STEP_SEC) / windowSteps);
            const windows = Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index);
            const parts = await concurrentMap({
                items: windows,
                concurrency: DECODERS,
                fn: (window) =>
                    decode(source.path, {
                        fromSec: window * WINDOW_SEC,
                        toSec: (window + 1) * WINDOW_SEC,
                        channel: channels[SEAT_OF[RECORDER_KIND[recorderSource]]],
                    }),
            });
            return joinShapes({
                parts: windows.map((window) => parts.get(window)),
                fromStep: fromStep - first * windowSteps,
                steps: toStep - fromStep,
                windowSteps,
            });
        },
    });
}

/** Two places of a track nearer than this are the same one: a clock that was measured before keeps its number. */
export const SAME_PLACE_SEC = 0.1;

/**
 * The corrections by the loudness of a few pieces, moved to where the comparison of the whole sound is sure of another
 * place. A track that it finds nowhere stays.
 */
function comparedCorrections(loudness: ClockCorrections, compared: ClockCorrections): ClockCorrections {
    return Object.fromEntries(
        AUDIO_SOURCES.flatMap((source) => {
            const found = compared[source];
            const known = loudness[source];
            const same =
                known &&
                known.clear > 0 &&
                found &&
                Math.abs(known.correctionSec - found.correctionSec) <= SAME_PLACE_SEC;
            const kept = found && !same ? found : known;
            return kept ? [[source, kept]] : [];
        })
    );
}

function steppedClock({ first, steps }: ClockSteps, timelineZeroMs: number): SoundClock {
    const wallTime = (sec: number) => new Date(Math.round(timelineZeroMs + sec * 1000)).toISOString();
    return {
        version: 1,
        sources: first,
        later: steps.map(({ lostFromSec, fromSec, sources }) => ({
            from: wallTime(fromSec),
            lostFrom: wallTime(lostFromSec),
            sources,
        })),
    };
}

/** The recordings of a joined meeting, each with its own tracks, sound and start; undefined for a single recording. */
function joinedRecordings(inputs: SoundInputs): Array<{ from?: string; inputs: SoundInputs }> | undefined {
    const { source, clock, rows, timelineZeroMs, ...rest } = inputs;
    const starts = (clock?.later ?? [])
        .filter((entry) => entry.lostFrom === undefined)
        .toSorted((a, b) => Date.parse(a.from) - Date.parse(b.from));

    if (!source?.pieces || starts.length === 0 || source.pieces.length !== starts.length + 1) {
        return undefined;
    }

    const { pieces, ...whole } = source;
    return pieces.map(({ path, zeroSec, durationSec, layout }, index) => {
        const from = starts[index - 1]?.from;
        const fromMs = from ? Date.parse(from) : Number.NEGATIVE_INFINITY;
        const toMs = Date.parse(starts[index]?.from ?? "") || Number.POSITIVE_INFINITY;
        return {
            ...(from ? { from } : {}),
            inputs: {
                ...rest,
                timelineZeroMs: timelineZeroMs + zeroSec * 1000,
                rows: rows.filter((row) => fromMs <= audioRowZeroMs(row) && audioRowZeroMs(row) < toMs),
                source: { ...whole, path, durationSec, ...(layout && layout !== "unknown" ? { layout } : {}) },
            },
        };
    });
}

/**
 * Measures where our tracks lie against the source channel of the same seat: up to `maxPieces` pieces per source by
 * their loudness, then the whole recording by its sound (`findClockSteps`), which wins where the two disagree. Where
 * the clock jumps inside the recording, the clock holds a correction for each side of the step (`later` with
 * `lostFrom`). Each recording of a joined meeting is measured by itself. Reads only; `saveSoundClock` keeps the
 * result. Undefined without source sound or ffmpeg.
 */
export async function measureSoundClock(
    inputs: SoundInputs,
    options: { maxPieces?: number; signal?: AbortSignal } = {}
): Promise<{ clock: SoundClock; pieces: PieceClock[] } | undefined> {
    const source = inputs.source;

    if (!source) {
        return undefined;
    }

    const recordings = joinedRecordings(inputs);

    if (recordings) {
        const pieces: PieceClock[] = [];
        const clocks: Array<{ from?: string; clock: SoundClock }> = [];

        for (const { from, inputs: own } of recordings) {
            const one = await measureSoundClock(own, options);
            pieces.push(...(one?.pieces ?? []));
            clocks.push({ ...(from ? { from } : {}), clock: one?.clock ?? { version: 1, sources: {} } });
        }

        return {
            clock: {
                version: 1,
                sources: clocks[0]!.clock.sources,
                later: clocks.flatMap(({ from, clock }) => [
                    ...(from ? [{ from, sources: clock.sources }] : []),
                    ...(clock.later ?? []),
                ]),
            },
            pieces,
        };
    }

    const channels = sourceChannels(source.layout);
    const seatOf: Record<AudioSource, Seat> = { mic: "mic", system: "call" };
    const maxPieces = options.maxPieces ?? 6;
    const measured: PieceClock[] = [];
    const clock: SoundClock = { version: 1, sources: {} };

    for (const recorderSource of AUDIO_SOURCES) {
        const rows = inputs.rows.filter((row) => row.source === recorderSource && row.durationMs > 0);
        const step = Math.max(1, Math.ceil(rows.length / maxPieces));
        const chosen = rows.filter((_row, index) => index % step === 0).slice(0, maxPieces);
        const corrections: number[] = [];

        for (const row of chosen) {
            const stampSec = (audioRowZeroMs(row) - inputs.timelineZeroMs) / 1000;
            const pieceSec = Math.min(row.durationMs / 1000, ALIGN_MATCH_SEC);
            const fromSec = alignReferenceFromSec(stampSec);

            if (stampSec + pieceSec <= 0) {
                continue;
            }

            try {
                const [piece, reference] = await Promise.all([
                    toFloat32AudioWindow(join(inputs.folder, row.file), {
                        fromSec: 0,
                        toSec: pieceSec,
                        signal: options.signal,
                    }),
                    toFloat32AudioWindow(source.path, {
                        fromSec,
                        toSec: stampSec + pieceSec + ALIGN_SEARCH_SEC,
                        channel: channels[seatOf[recorderSource]],
                        signal: options.signal,
                    }),
                ]);
                const aligned = alignPiece({ piece, reference, rate: ALIGN_RATE, stampSec });
                measured.push({ source: recorderSource, file: row.file, stampSec, ...aligned });

                if (aligned.clear) {
                    corrections.push(aligned.zeroSec - stampSec);
                }
            } catch (err) {
                // One line names the piece; a decoder failure of one piece is not a crash of the pass.
                const reason = err instanceof Error ? err.message : String(err);
                log.warn(`a recorder piece could not be measured: ${row.file} (${reason})`);
            }
        }

        if (chosen.length > 0) {
            const sorted = corrections.toSorted((a, b) => a - b);
            clock.sources[recorderSource] = {
                correctionSec: sorted[Math.floor(sorted.length / 2)] ?? 0,
                pieces: chosen.length,
                clear: corrections.length,
            };
        }
    }

    const compared = Number.isFinite(source.durationSec)
        ? await comparedClock({ inputs, source, ...(options.signal ? { signal: options.signal } : {}) })
        : undefined;

    if (compared?.steps.length) {
        const stepped = steppedClock(compared, inputs.timelineZeroMs);
        log.info({ folder: inputs.folder, later: stepped.later }, "the source closed a hole in its recording");
        return { clock: stepped, pieces: measured };
    }

    return {
        clock: { ...clock, sources: comparedCorrections(clock.sources, compared?.first ?? {}) },
        pieces: measured,
    };
}

export interface MeetingPcmDecoder {
    readonly id: string;
    readonly sampleRate: number;
    decode(input: {
        path: string;
        channel: 0 | 1;
        span: PhysicalSpan;
        signal?: AbortSignal;
    }): Promise<{ samples: Float32Array; originSample: number }>;
}

/** An explicit earlier origin exposes seek-dependent PCM as a decoder comparison. */
export function meetingWindowPcmDecoder(originSample?: number): MeetingPcmDecoder {
    const sampleRate = 16_000;
    return {
        id: "ffmpeg-window/f32le-mono-16k-threads1-bounded/2",
        sampleRate,
        async decode({ path, channel, span, signal }) {
            const origin = originSample ?? span.fromSample;
            if (!Number.isSafeInteger(origin) || origin < 0 || origin > span.fromSample) {
                throw new RangeError("PCM decode origin must be at or before the cut");
            }

            const decoded = await toFloat32AudioWindow(path, {
                channel,
                fromSec: origin / sampleRate,
                toSec: span.toSample / sampleRate,
                decoderThreads: 1,
                signal,
            });
            // Opus decoding and resampling can overshoot unity. Bound only this comparison
            // copy before hashing so the diarizer and encoder receive identical samples.
            const samples = decoded.slice(span.fromSample - origin);
            for (let i = 0; i < samples.length; i++) {
                const value = samples[i]!;
                if (!Number.isFinite(value)) {
                    throw new RangeError("Non-finite audio in decoded comparison window");
                }
                samples[i] = Math.max(-1, Math.min(1, value));
            }
            return { samples, originSample: origin };
        },
    };
}

const sampleSeekDecoder = meetingWindowPcmDecoder();

type SoundRegionResult =
    | { kind: "ok"; value: VerifiedPcm }
    | { kind: "unavailable" | "failed" | "cancelled"; reason: string };

/** Read one verified region from an immutable recording. A join or hole requires separate requests. */
export async function decodeSoundRegion(options: {
    path: string;
    sourceRevision: string;
    track: TrackKind;
    channel: 0 | 1;
    clock: PieceClockMap;
    span: TranscriptSpan;
    decoder?: MeetingPcmDecoder;
    signal?: AbortSignal;
}): Promise<SoundRegionResult> {
    const { path, sourceRevision, track, channel, clock, signal, decoder = sampleSeekDecoder } = options;
    if (sourceRevision !== clock.sourceRevision) {
        return { kind: "unavailable", reason: "Recording revision differs from the verified piece clock" };
    }

    const span = transcriptToSamples(clock, options.span);
    if (!span || clock.sampleRate !== decoder.sampleRate) {
        return { kind: "unavailable", reason: "Requested interval or sample rate lacks a verified piece clock" };
    }

    try {
        signal?.throwIfAborted();
        if ((await sha256FileAsync(path, { signal })) !== sourceRevision) {
            return { kind: "unavailable", reason: "Recording revision differs from the verified source" };
        }

        const { samples, originSample } = await decoder.decode({ path, channel, span, signal });
        signal?.throwIfAborted();
        if (
            !Number.isSafeInteger(originSample) ||
            originSample < 0 ||
            originSample > span.fromSample ||
            samples.length !== span.toSample - span.fromSample
        ) {
            return { kind: "failed", reason: "Decoder did not return the exact physical sample interval" };
        }

        if ((await sha256FileAsync(path, { signal })) !== sourceRevision) {
            return { kind: "unavailable", reason: "Recording revision changed during decode" };
        }

        return {
            kind: "ok",
            value: VerifiedPcm.create(samples, {
                ...span,
                sourceRevision,
                track,
                channel,
                sampleRate: decoder.sampleRate,
                pieceId: clock.pieceId,
                presentationId: clock.presentationId,
                clockMapId: clock.id,
                decodeOrigin: `${decoder.id}@${originSample}/${decoder.sampleRate}`,
            }),
        };
    } catch (error) {
        return signal?.aborted
            ? { kind: "cancelled", reason: "PCM decode was cancelled" }
            : { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
}
