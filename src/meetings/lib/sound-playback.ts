import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { toFloat32AudioWindow } from "@genesiscz/utils/audio/converter";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { LISTEN_PLAYERS, MEETING_PLAYERS, MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { lineEvidence } from "@genesiscz/utils/transcribe/evidence";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { formatClock } from "@genesiscz/utils/transcribe/render";
import { segmentsEndSec } from "./audio";
import { channels } from "./engine/signal/ChannelEvidence";
import { gapSentence, joinGapAt } from "./join-clock";
import { momentCacheDir, trimMomentCache } from "./moment";
import { OpenedMeeting } from "./opened-meeting";
import {
    channelFilter,
    choosePlayer,
    PLAYERS,
    type PlaybackPlan,
    type PlayerList,
    pastTheEnd,
    pickPlayer,
    type SeekingPlayer,
} from "./players";
import { type MeetingSound, type Seat, type SoundSlice, soundRunOf, type TrackKind } from "./sound";
import { recordSourceAudio } from "./source-audio";
import { localCompletionSource, sourceRefOf } from "./sources";

const { log } = logger.scoped("meetings-playback");

/** A slice with the meeting it is from and the meeting second it starts at, which name its cut in the clip cache. */
export type MeetingSlice = SoundSlice & { meeting: string; fromSec: number };

/** One file a play goes through: the file seconds it plays, and the one channel heard (both when absent). */
export type PlayPart = Pick<SoundSlice, "path" | "channel" | "fileFromSec" | "fileToSec">;

/** What a player opens for a slice: the first file and the second it starts at, and every part it plays. */
export interface SliceOpening {
    audioPath: string;
    startSec: number;
    /** `audioPath` is a WAV cut into the clip cache from the first `cutParts` parts; it exists once `cutSlice` ran. */
    cut: boolean;
    /** With `cut`: how many of the first `parts` the WAV holds, joined (a range over two pieces holds both). */
    cutParts?: number;
    /** What plays, in order: a range is one part; a play from a time goes on through the track's later pieces. */
    parts: PlayPart[];
    /** The list the player reads the parts from (ffplay's concat list), written into the clip cache at the start. */
    list?: PlayerList;
}

/** A `tools meetings play` plan for a slice: what it opens, in which seeking player, with which command line. */
export type SlicePlaybackPlan = PlaybackPlan & SliceOpening;

/** Keep every part on its requested channel. A single ffplay pan works only when
 * every piece maps to the same input. Otherwise join per-piece cuts before opening. */
export function slicePlaybackPlan(options: {
    slice: MeetingSlice;
    next?: readonly SoundSlice[];
    openEnded: boolean;
    player: SeekingPlayer;
}): SlicePlaybackPlan {
    const { slice, player } = options;
    const parts = [slice, ...(options.next ?? [])].map(playPart);
    const mixedLayout = parts.some((part) => part.channel !== slice.channel);
    if (!options.openEnded || mixedLayout || (slice.channel !== undefined && !player.pans)) {
        const audioPath = sliceCachePath(slice, parts.slice(1));
        return {
            audioPath,
            startSec: 0,
            cut: true,
            cutParts: parts.length,
            parts,
            player: player.id,
            argv: player.fromArgv(audioPath, 0),
        };
    }
    const runKey = Bun.hash(
        SafeJSON.stringify({ player: player.id, channel: slice.channel ?? null, run: parts })
    ).toString(16);
    const listPath = join(momentCacheDir(slice.meeting), `run-${slice.track}-${runKey}.ffconcat`);
    const opening = player.runOpening({
        items: parts.map((part) => ({ path: part.path, fromSec: part.fileFromSec })),
        ...(slice.channel === undefined ? {} : { channel: slice.channel }),
        listPath,
    });
    return {
        audioPath: slice.path,
        startSec: slice.fileFromSec,
        cut: false,
        parts,
        ...(opening.list ? { list: opening.list } : {}),
        player: player.id,
        argv: opening.argv,
    };
}

async function openedForTrack(store: MeetingStore, record: MeetingRecord, track?: TrackKind) {
    if (
        (track !== "source-mic" && track !== "source-call") ||
        record.join ||
        !recordSourceAudio(record) ||
        (record.evidence?.channels && record.evidence.channels.layout !== "unknown")
    ) {
        return OpenedMeeting.of(store, record);
    }
    const linked = await localCompletionSource(record, store);
    const opened = OpenedMeeting.of(store, record, linked);
    await opened.prepareChannels(channels.create("measured"));
    const calibration = (await opened.energy()).calibration;
    if (!calibration || calibration.layout === "unknown") {
        throw new Error("Cannot isolate this track because the microphone channel is unknown.");
    }
    // Calibration is local to this request. A listening plan never writes to the record.
    return OpenedMeeting.of(store, { ...record, evidence: { ...record.evidence, channels: calibration } }, linked);
}

/** A precise channel cut does not need an installed player. Dry plans do not touch the cache. */
export async function trackClip(options: {
    store: MeetingStore;
    record: MeetingRecord;
    track: TrackKind;
    fromSec: number;
    toSec: number;
    planOnly: boolean;
}) {
    const { store, record, track, fromSec, toSec } = options;
    if (!(toSec > fromSec)) {
        throw new Error("The end of the clip must follow its start.");
    }
    const opened = await openedForTrack(store, record, track);
    const [first, ...next] = await playbackRange({ opened, atSec: fromSec, fromSec, toSec, track });
    const parts = [first, ...next].map(playPart);
    const audioPath = sliceCachePath({ ...first, meeting: record.id, fromSec }, parts.slice(1));
    const details = { track, startSec: fromSec, endSec: toSec, parts };
    if (options.planOnly) {
        return {
            ...details,
            cut: false as const,
            plannedCut: {
                audioPath,
                cutParts: parts.length,
                ...(first.channel !== undefined ? { channel: first.channel, channels: 1 } : {}),
            },
        };
    }
    await cutSlice({ slice: first, next, path: audioPath });
    const quiet = await quietStart(track, first);
    return { ...details, cut: true as const, path: audioPath, ...(quiet ? { quiet } : {}) };
}

/** How much of the start of a play is measured, and what counts as silent there. */
const QUIET = { windowSec: 10, blockSec: 0.1, dbfs: -50, loudShare: 0.05 } as const;

/**
 * Says that a play starts almost silent: under 5 % of its first ten seconds are louder than -50 dBFS. A person who chose
 * the other side's track hears nothing then and cannot tell it from a broken player. Undefined when there is sound, and
 * when the sound could not be measured (it still plays).
 */
export async function quietStart(track: TrackKind, part: PlayPart): Promise<string | undefined> {
    const toSec = Math.min(part.fileToSec, part.fileFromSec + QUIET.windowSec);

    try {
        const samples = await toFloat32AudioWindow(part.path, {
            ...(part.channel === undefined ? {} : { channel: part.channel }),
            fromSec: part.fileFromSec,
            toSec,
        });
        const size = Math.round(QUIET.blockSec * 16_000);
        const limit = 10 ** (QUIET.dbfs / 20);
        let blocks = 0;
        let loud = 0;

        for (let from = 0; from + size <= samples.length; from += size) {
            const block = samples.subarray(from, from + size);
            blocks += 1;
            loud += Math.sqrt(block.reduce((sum, value) => sum + value * value, 0) / size) > limit ? 1 : 0;
        }

        return blocks > 0 && loud < blocks * QUIET.loudShare
            ? `${track} is almost silent for the first ${Math.round(toSec - part.fileFromSec)} s of this play. Another --track may hold the sound.`
            : undefined;
    } catch (error) {
        log.debug({ error, path: part.path }, "the start of a play was not measured");
        return undefined;
    }
}

function playPart(slice: PlayPart): PlayPart {
    return {
        path: slice.path,
        ...(slice.channel !== undefined ? { channel: slice.channel } : {}),
        fileFromSec: slice.fileFromSec,
        fileToSec: slice.fileToSec,
    };
}

/**
 * Starts a plan: its WAV is cut and its list written first, then the player runs detached, so it plays on after
 * `play`. A list is renamed into place, so a player never reads it half written.
 */
export async function startPlaybackPlan(plan: SlicePlaybackPlan): Promise<number> {
    const [first, ...rest] = plan.parts.slice(0, plan.cutParts ?? 1);

    if (plan.cut && first) {
        await cutSlice({ slice: first, next: rest, path: plan.audioPath });
    }

    if (plan.list) {
        mkdirSync(dirname(plan.list.path), { recursive: true });
        const partial = join(dirname(plan.list.path), `.${basename(plan.list.path)}-${randomUUID()}`);
        await Bun.write(partial, plan.list.text);
        renameSync(partial, plan.list.path);
    }

    const child = Bun.spawn(plan.argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", detached: true });
    child.unref();
    log.debug({ argv: plan.argv, pid: child.pid }, "player started");
    return child.pid;
}

/**
 * Where a cut slice goes: `<clip cache>/<meeting>/<time>-<track>-<key>.wav`, the key from the recording (its path, time
 * and size), the channel and the file seconds, so the same slice of the same recording is cut once.
 */
function sliceCachePath(slice: MeetingSlice, next: readonly PlayPart[] = []): string {
    const { mtimeMs, size } = statSync(slice.path);
    const key = Bun.hash(
        SafeJSON.stringify([
            "slice-v1",
            slice.path,
            mtimeMs,
            size,
            slice.channel ?? null,
            slice.fileFromSec,
            slice.fileToSec,
            // A cut that joins later pieces names them; a cut of one file keeps its earlier key.
            ...(next.length > 0
                ? [
                      next.map((part) => {
                          const later = statSync(part.path);
                          return [
                              part.path,
                              later.mtimeMs,
                              later.size,
                              part.channel ?? null,
                              part.fileFromSec,
                              part.fileToSec,
                          ];
                      }),
                  ]
                : []),
        ])
    ).toString(36);
    const name = `${formatClock(slice.fromSec)}-${slice.track}`.replace(/[^\p{L}\p{N}]+/gu, "-");
    return join(momentCacheDir(slice.meeting), `${name}-${key}.wav`);
}

/**
 * Cuts a slice to the WAV `path` at the recording's own rate, one channel when the slice names one; `next` parts (the
 * later pieces of a range) are joined after it. A cut made before is used again (its time is touched, so the cache
 * keeps it longest); a new one is written beside it and renamed over it, so a player never opens it half written.
 */
export async function cutSlice(options: { slice: PlayPart; next?: readonly PlayPart[]; path: string }): Promise<void> {
    const { slice, path } = options;
    const parts = [slice, ...(options.next ?? [])];

    if (existsSync(path)) {
        const now = new Date();
        utimesSync(path, now, now);
        log.debug({ path }, "sound slice from the cache");
        return;
    }

    if (!Bun.which("ffmpeg")) {
        throw new Error("ffmpeg is not installed (brew install ffmpeg); it cuts the sound to play.");
    }

    const partial = join(dirname(path), `.${basename(path, ".wav")}-${randomUUID()}.wav`);
    mkdirSync(dirname(path), { recursive: true });
    const argv = [
        "ffmpeg",
        "-v",
        "error",
        "-nostdin",
        "-y",
        ...(parts.length === 1
            ? [
                  "-ss",
                  String(slice.fileFromSec),
                  "-i",
                  slice.path,
                  "-t",
                  String(slice.fileToSec - slice.fileFromSec),
                  ...(slice.channel === undefined ? [] : ["-af", channelFilter(slice.channel)]),
              ]
            : [
                  ...parts.flatMap((part) => [
                      "-ss",
                      String(part.fileFromSec),
                      "-t",
                      String(part.fileToSec - part.fileFromSec),
                      "-i",
                      part.path,
                  ]),
                  "-filter_complex",
                  `${parts
                      .map(
                          (part, index) =>
                              `[${index}:a]${part.channel === undefined ? "anull" : channelFilter(part.channel)}[a${index}]`
                      )
                      .join(
                          ";"
                      )};${parts.map((_, index) => `[a${index}]`).join("")}concat=n=${parts.length}:v=0:a=1[out]`,
                  "-map",
                  "[out]",
              ]),
        "-c:a",
        "pcm_s16le",
        partial,
    ];
    const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 600_000 });
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    log.debug({ argv, code }, "sound slice cut");

    if (code !== 0) {
        if (existsSync(partial)) {
            unlinkSync(partial);
        }

        throw new Error(`ffmpeg could not cut the sound (exit ${code}): ${stderr.trim().slice(0, 300)}`);
    }

    renameSync(partial, path);
    trimMomentCache({ keep: path });
}

/** Cuts a slice into the clip cache and plays it once, to its end, in the Moment player (`playback.listen.player`). */
export async function playSoundSlice(options: {
    slice: MeetingSlice;
    player?: string;
}): Promise<{ pid: number; player: (typeof LISTEN_PLAYERS)[number] }> {
    const listen = (await new MeetingsConfigStore().read()).global.playback.listen;
    const requested = options.player === undefined ? undefined : LISTEN_PLAYERS.find((id) => id === options.player);
    if (options.player !== undefined && !requested) {
        throw new Error(`--player needs ${LISTEN_PLAYERS.join(", ")}.`);
    }
    const player = requested ? PLAYERS[requested] : pickPlayer(listen.player, LISTEN_PLAYERS);
    if (!player?.available()) {
        throw new Error("No Moment player available (afplay, VLC, ffplay).");
    }
    const path = sliceCachePath(options.slice);
    await cutSlice({ slice: options.slice, path });
    const argv = player.clipArgv(path);
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", timeout: 3_600_000 });
    const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    log.debug({ argv, code }, "sound slice played");

    if (code !== 0) {
        throw new Error(`Sound playback failed (exit ${code}): ${stderr.trim()}`);
    }
    return { pid: child.pid, player: player.id };
}

/**
 * The end of the last speech the source keeps (its speech segments), which bounds a play. A native recording takes it
 * from the source too: the recorder's pieces hold sound, not speech, and run on as long as the recorder did. Undefined
 * when the meeting has no source or the source keeps no segments; a source that cannot be read is logged and sets no
 * bound, so a recorder track still plays.
 */
async function lastSpeechSec(opened: OpenedMeeting): Promise<number | undefined> {
    if (!sourceRefOf(opened.record)) {
        return undefined;
    }

    try {
        return segmentsEndSec((await opened.evidence())?.segments ?? []);
    } catch (error) {
        log.debug({ error, meeting: opened.record.id }, "source evidence unreadable; no speech end");
        return undefined;
    }
}

/**
 * The seat heard at `atSec`, and the slice of the track that plays it there: `track`, else the seat's best one. A time
 * more than `PAST_END_GRACE_SEC` after the last speech is refused first.
 */
async function listenAt(options: {
    opened: OpenedMeeting;
    atSec: number;
    /** The end of a range, so a range that runs into a gap of a joined meeting is refused. */
    toSec?: number;
    track?: TrackKind;
}): Promise<{ sound: MeetingSound; seat: Seat; at?: SoundSlice }> {
    const { opened, atSec, track } = options;
    // On a joined meeting, a time in the gap between two recordings has no sound, and a range over it plays none.
    const gap = joinGapAt(opened.record, atSec, Math.max(atSec, options.toSec ?? atSec));

    if (gap) {
        throw new Error(gapSentence(gap));
    }

    const late = pastTheEnd(atSec, await lastSpeechSec(opened));

    if (late) {
        throw new Error(late);
    }

    const sound = await opened.sound();
    let seat: Seat | undefined = track ? sound.tracks.find((one) => one.kind === track)?.seat : undefined;
    if (!seat && !track) {
        // Find the one line spoken at atSec first (its end comes from the next line), then measure only that line.
        const entries = (await opened.meeting()).transcript;
        const transcript = new TranscriptLines(entries);
        const at = entries.findIndex((_, index) => {
            const span = transcript.span(index);
            return span !== undefined && span.fromSec <= atSec && atSec < span.toSec;
        });
        const startSec = entries[at]?.startSec;
        const line =
            startSec === undefined
                ? undefined
                : lineEvidence(
                      entries,
                      (await opened.evidence()) ?? { segments: [], speaking: [] },
                      undefined,
                      (await opened.energy()).share,
                      { window: { fromSec: startSec, toSec: startSec } }
                  ).find((one) => one.index === at);
        const share = line?.micShare ?? line?.energyMic;
        seat = share === undefined || share === 0.5 ? undefined : share > 0.5 ? "mic" : "call";
    }
    if (!seat) {
        throw new Error("No known seat at this time; choose --track with a track listed by show.");
    }
    const at = sound.slice({
        seat,
        fromSec: atSec,
        toSec: atSec + 0.001,
        purpose: "listen",
        ...(track ? { track } : {}),
    });
    return { sound, seat, ...(at ? { at } : {}) };
}

/**
 * A range: the best track of the seat heard at `atSec` (or `track`) from `fromSec` to `toSec`, in one file when one
 * piece holds it. A range over a piece boundary of a recorder track is the pieces it covers (`soundRun`), cut joined;
 * a muted or lost span in it plays as the silence the file holds.
 */
export async function playbackRange(options: {
    opened: OpenedMeeting;
    atSec: number;
    fromSec: number;
    toSec: number;
    track?: TrackKind;
}): Promise<[SoundSlice, ...SoundSlice[]]> {
    const { sound, seat, at } = await listenAt(options);
    const slice = sound.slice({
        seat,
        fromSec: options.fromSec,
        toSec: options.toSec,
        purpose: "listen",
        ...(options.track ? { track: options.track } : {}),
    });

    if (slice) {
        return [slice];
    }

    const [first, ...next] = at ? soundRunOf(sound, at.track, { fromSec: options.fromSec, toSec: options.toSec }) : [];

    // A run over several pieces must also reach the end: a track that stops inside the range would cut it short.
    const reaches = sound.tracks
        .filter((one) => one.kind === at?.track)
        .some((one) => one.pieces.some((piece) => piece.zeroSec + piece.durationSec >= options.toSec - 0.001));

    if (!first || next.length === 0 || !reaches) {
        throw new Error("No audible track covers this interval; choose a shorter interval or another --track.");
    }

    return [first, ...next];
}

/**
 * A play from `atSec` on: the track heard there (`track`, else the best one of the line's seat), from `fromSec`
 * through its later pieces to its end (`soundRun`), so a native recording plays on past its 60 s piece.
 */
export async function playbackRun(options: {
    opened: OpenedMeeting;
    atSec: number;
    fromSec: number;
    track?: TrackKind;
}): Promise<[SoundSlice, ...SoundSlice[]]> {
    const { sound, at } = await listenAt(options);
    const [first, ...next] = at ? soundRunOf(sound, at.track, { fromSec: options.fromSec }) : [];
    if (!first) {
        throw new Error("No audible track covers this time; choose another --track with a track listed by show.");
    }
    return [first, ...next];
}

/** What `tools meetings play <meeting> <time> --json` prints: the first part's slice, the plan, the transcript second the play starts at, and the player's pid once started. */
type DryCut = Omit<SlicePlaybackPlan, "cut" | "audioPath" | "cutParts"> & {
    cut: false;
    pid?: never;
    plannedCut: { audioPath: string; cutParts: number };
};

export type MeetingPlay = SoundSlice & {
    fromSec: number;
    /** Set when the play started almost silent (`quietStart`), with what to do. */
    quiet?: string;
} & ((SlicePlaybackPlan & { pid?: number }) | DryCut);

/**
 * The one core of `tools meetings play <meeting> <time>` (and `--to` with `--track`) and of the REPL's `meetings.play`:
 * the track heard at `atSec` (`track`, else the line seat's best one), from `beforeSec` earlier (default
 * `playback.beforeSec`; 0 for a range), on through its later pieces, or the range to `toSec`, in `player` (default
 * `playback.player`). With `start` false it only plans: nothing is cut or written and no player starts.
 */
export async function playMeetingSound(options: {
    store: MeetingStore;
    record: MeetingRecord;
    atSec: number;
    toSec?: number;
    beforeSec?: number;
    track?: TrackKind;
    player?: string;
    start: boolean;
}): Promise<MeetingPlay> {
    const { record, atSec, toSec, track } = options;
    const playback = (await new MeetingsConfigStore().read()).global.playback;
    const chosen = choosePlayer({ requested: options.player, configured: playback.player, all: MEETING_PLAYERS });

    if ("error" in chosen) {
        throw new Error(chosen.error);
    }

    const fromSec = Math.max(0, atSec - (options.beforeSec ?? (toSec === undefined ? playback.beforeSec : 0)));
    const opened = await openedForTrack(options.store, record, track);
    // A range is the slice, or the pieces it covers; a play from a time runs on through the track's later pieces.
    const [slice, ...next] =
        toSec === undefined
            ? await playbackRun({ opened, atSec, fromSec, ...(track ? { track } : {}) })
            : await playbackRange({ opened, atSec, fromSec, toSec, ...(track ? { track } : {}) });
    // Open-ended from a time: the recording itself at its second; a range or one channel of a stereo source: a cut.
    const plan = slicePlaybackPlan({
        slice: { ...slice, meeting: record.id, fromSec },
        next,
        openEnded: toSec === undefined,
        player: chosen.player,
    });
    if (!options.start && plan.cut) {
        const { audioPath, cutParts, ...dry } = plan;
        return { ...slice, ...dry, fromSec, cut: false, plannedCut: { audioPath, cutParts: cutParts ?? 1 } };
    }
    if (!options.start) {
        return { ...slice, ...plan, fromSec };
    }

    const [pid, quiet] = await Promise.all([startPlaybackPlan(plan), quietStart(slice.track, slice)]);
    return { ...slice, ...plan, fromSec, pid, ...(quiet ? { quiet } : {}) };
}
