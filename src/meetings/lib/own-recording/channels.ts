import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { concurrentMap } from "@genesiscz/utils/async";
import { decimate } from "@genesiscz/utils/audio/decimate";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { EvidenceSpan } from "@genesiscz/utils/meetings/sources";
import { subtractRanges } from "@genesiscz/utils/recording-editor/waits";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import type { EvidenceSegment } from "@genesiscz/utils/transcribe/evidence";
import { z } from "zod";
import { settings } from "../engine/diarization/native-protocol";
import type { SoundPiece, SoundTrack } from "../sound";
import { ECHO_CELL_SEC, ECHO_RATE, ECHO_REACH_SEC } from "./echo-path";
import { OWN_CHANNELS_FILE } from "./files";
import { type EchoPair, FrameModelListener, type Listener, SPEECH_RATE, type Stretch } from "./listen";
import { decodePiece } from "./track-sound";

const { log } = logger.scoped("meetings-own-channels");

/**
 * Who spoke where, by our own recording: speech on the microphone's track and on the call's track, without another
 * source. The answer has the shape of a source's segments, so every rule about a line's channel reads it unchanged.
 */

export interface OwnChannels {
    /** Speech per channel. One channel's segments never overlap each other; two people at once are one segment each side. */
    segments: EvidenceSegment[];
    /**
     * Where both tracks were heard. Silence in here is a fact; outside it nothing is known about the channel of a line,
     * because one of the two tracks was muted, lost, never recorded or not measured yet.
     */
    coverage: EvidenceSpan[];
    /** Where the call was recorded and nothing of it was heard. Empty when no call was recorded at all. */
    callLost: EvidenceSpan[];
    detector: string;
    /** Files that gave less sound than was recorded into them: a cut one ends early. */
    cut: Array<{ path: string; heardSec: number }>;
}

type Side = EvidenceSegment["channel"];
const SIDE_OF: Partial<Record<SoundTrack["kind"], Side>> = { "mic-raw": "mic", system: "system" };

const stretch = z.tuple([z.number().nonnegative(), z.number().nonnegative()]);
const pieceSchema = z.object({
    /** Relative to the meeting folder. */
    file: z.string(),
    bytes: z.number(),
    /** The length that was asked for, and how much sound the file really gave. */
    durationSec: z.number(),
    heardSec: z.number(),
    speech: z.array(stretch),
    /** A microphone piece: where its sound is the call from the loudspeakers, and the call pieces it was compared with. */
    echo: z.object({ rule: z.number(), against: z.array(z.string()), spans: z.array(stretch) }).optional(),
});
type SavedPiece = z.infer<typeof pieceSchema>;
const fileSchema = z.object({ version: z.literal(1), detector: z.string(), pieces: z.array(pieceSchema) });

/** A pause shorter than this does not end a stretch of speech, and a shorter sound is no speech: the engine's own limits. */
const { minDurationOff: MIN_PAUSE_SEC, minDurationOn: MIN_SPEECH_SEC } = settings;

/** Of 830 files of eight recordings none gave less than 0.4 ms below its length (2026-12-26). */
const CUT_SEC = 1;

interface OwnPiece {
    side: Side;
    file: string;
    bytes: number;
    piece: SoundPiece;
}

/** The recorder's pieces that still have their file, in the order they were recorded. */
function ownPieces(folder: string, tracks: readonly SoundTrack[]): OwnPiece[] {
    return tracks
        .filter((track) => track.from.kind === "recorder")
        .flatMap((track) => {
            const side = SIDE_OF[track.kind];
            return side ? track.pieces.map((piece) => ({ side, piece })) : [];
        })
        .flatMap(({ side, piece }): OwnPiece[] => {
            const bytes = statSync(piece.path, { throwIfNoEntry: false })?.size;
            return bytes && piece.durationSec > 0
                ? [{ side, piece, bytes, file: relative(folder, piece.path).split("\\").join("/") }]
                : [];
        })
        .sort((a, b) => recordedAt(a.piece) - recordedAt(b.piece));
}

/** Sorted, with stretches joined that overlap or stand nearer than `gapSec`. */
function joined(stretches: readonly Stretch[], gapSec = 0): Stretch[] {
    const rows: Array<[number, number]> = [];
    for (const [from, to] of stretches.toSorted((a, b) => a[0] - b[0])) {
        const last = rows.at(-1);
        if (last && from - last[1] <= gapSec) {
            last[1] = Math.max(last[1], to);
        } else {
            rows.push([from, to]);
        }
    }

    return rows;
}

/** The time that both lists hold. */
function common(a: readonly Stretch[], b: readonly Stretch[]): Stretch[] {
    return subtractRanges(a, subtractRanges(a, b));
}

function moved(stretches: readonly Stretch[], bySec: number): Stretch[] {
    return stretches.map(([from, to]) => [from + bySec, to + bySec]);
}

/** What of a file's stretches lies where the piece holds: a step of the clock leaves the rest without a place. */
function placed(stretches: readonly Stretch[], { stretch: part }: SoundPiece): readonly Stretch[] {
    return part ? common(stretches, [[part.fromSec, part.toSec]]) : stretches;
}

/** The part of a piece that was listened to: without what was muted or lost. Seconds of the file. */
function heardOf({ piece }: OwnPiece, saved: SavedPiece): readonly Stretch[] {
    const heard = subtractRanges([[0, Math.min(piece.durationSec, saved.heardSec)]], piece.unheard ?? []);
    return placed(heard, piece);
}

/** The saved measurement of each piece, by file. A changed file or another detector is a piece that nobody measured. */
function readSaved(folder: string, detector: string): Map<string, SavedPiece> {
    const path = join(folder, OWN_CHANNELS_FILE);
    if (!existsSync(path)) {
        return new Map();
    }

    try {
        const saved = fileSchema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
        return saved.detector === detector ? new Map(saved.pieces.map((piece) => [piece.file, piece])) : new Map();
    } catch (error) {
        log.warn({ error, path }, "the saved speech of our own tracks does not read; it counts as not measured");
        return new Map();
    }
}

function measuredBy(pieces: readonly OwnPiece[], saved: ReadonlyMap<string, SavedPiece>) {
    return pieces.flatMap((own) => {
        const row = saved.get(own.file);
        return row && isCurrent(own, row) ? [{ own, row }] : [];
    });
}

function isCurrent({ bytes, piece }: OwnPiece, row: SavedPiece): boolean {
    return row.bytes === bytes && row.durationSec === piece.durationSec;
}

function spansOf(stretches: readonly Stretch[]): EvidenceSpan[] {
    return stretches.flatMap(([fromSec, toSec]) => (toSec > 0 ? [{ fromSec: Math.max(0, fromSec), toSec }] : []));
}

/** Every second in which the recorder wrote the call down, also into a file that is gone. */
function callRecorded(tracks: readonly SoundTrack[]): Stretch[] {
    return tracks
        .filter((track) => track.from.kind === "recorder" && SIDE_OF[track.kind] === "system")
        .flatMap(({ pieces }) =>
            pieces.flatMap((piece) => moved(placed([[0, piece.durationSec]], piece), piece.zeroSec))
        );
}

function ownChannels(options: {
    pieces: readonly OwnPiece[];
    tracks: readonly SoundTrack[];
    saved: ReadonlyMap<string, SavedPiece>;
    detector: string;
}): OwnChannels | undefined {
    const { pieces, tracks, saved, detector } = options;
    const measured = measuredBy(pieces, saved);
    if (!measured.length) {
        return undefined;
    }

    const heard: Record<Side, Stretch[]> = { mic: [], system: [] };
    const speech: Record<Side, Stretch[]> = { mic: [], system: [] };
    for (const { own, row } of measured) {
        const { zeroSec } = own.piece;
        const echo = row.echo?.spans ?? [];
        const spoken = placed(row.speech, own.piece);
        heard[own.side].push(...moved(heardOf(own, row), zeroSec));
        speech[own.side].push(...moved(subtractRanges(spoken, echo), zeroSec));
        // The microphone heard the loudspeakers there, so the words are the call's, also where its own track is faint.
        speech.system.push(...moved(common(spoken, echo), zeroSec));
    }

    const segments = (["mic", "system"] as const).flatMap((channel) =>
        // A pause at the edge of a piece joins like any other. What nobody listened to is cut out after that.
        common(joined(speech[channel], MIN_PAUSE_SEC), joined(heard[channel]))
            .filter(([from, to]) => to - from >= MIN_SPEECH_SEC && to > 0)
            .map(([startSec, endSec]): EvidenceSegment => ({ startSec: Math.max(0, startSec), endSec, channel }))
    );
    return {
        segments: segments.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec),
        // A gap between two pieces that is shorter than any speech hides none.
        coverage: spansOf(joined(common(joined(heard.mic), joined(heard.system)), MIN_SPEECH_SEC)),
        callLost: spansOf(
            subtractRanges(joined(callRecorded(tracks)), joined(heard.system)).filter(
                ([from, to]) => to - from >= MIN_SPEECH_SEC
            )
        ),
        detector,
        cut: measured
            .filter(({ own, row }) => own.piece.durationSec - row.heardSec > CUT_SEC)
            .map(({ own, row }) => ({ path: own.piece.path, heardSec: row.heardSec })),
    };
}

/** Speech on our own tracks, on the transcript clock. Reads the saved measurement; never measures. */
export function readOwnChannels(folder: string, tracks: readonly SoundTrack[]): OwnChannels | undefined {
    const { id } = new FrameModelListener();
    return ownChannels({ pieces: ownPieces(folder, tracks), tracks, saved: readSaved(folder, id), detector: id });
}

/** From this share on, the call explains a sound of the microphone: the engine's own limit for the echo of a line. */
const ECHO_SHARE = 0.5;
/** Another number measures the echo of every piece again, and its speech stays. */
const ECHO_RULE = 1;
/** A good length for the fit of one room response. */
const WINDOW_SEC = 60;
/** Twenty pieces are ten minutes of both tracks: a stop loses no more than their work. */
const BATCH = 20;
const DECODERS = 4;
const SAVE_LOCK_MS = 30_000;

/** Lays a sound into `target`, whose first sample is `fromSec` on the same clock as `zeroSec`. */
function lay(target: Float32Array, fromSec: number, sound: Float32Array, zeroSec: number): void {
    const offset = Math.round((zeroSec - fromSec) * ECHO_RATE);
    const from = Math.max(0, -offset);
    const to = Math.min(sound.length, target.length - offset);
    if (from < to) {
        target.set(sound.subarray(from, to), from + offset);
    }
}

/** When a piece was recorded. A step of the transcript's clock moves two tracks apart that ran side by side. */
function recordedAt(piece: SoundPiece): number {
    return piece.stretch?.recordedZeroSec ?? piece.zeroSec;
}

/**
 * The call pieces whose sound can be in a microphone piece: also one that ended just before it, because the echo comes
 * late, so the reach of the fit (`ECHO_REACH_SEC`) counts on both sides.
 */
function callBeside(mic: OwnPiece, pieces: readonly OwnPiece[]): OwnPiece[] {
    const fromSec = recordedAt(mic.piece) - ECHO_REACH_SEC;
    const toSec = recordedAt(mic.piece) + mic.piece.durationSec + ECHO_REACH_SEC;
    return pieces.filter(
        ({ side, piece }) =>
            side === "system" && recordedAt(piece) < toSec && recordedAt(piece) + piece.durationSec > fromSec
    );
}

/** The minutes of a microphone piece, each beside what the call played then. `atSec` is in the piece's own seconds. */
function echoPairs(mic: OwnPiece, sounds: ReadonlyMap<string, Float32Array>, call: readonly OwnPiece[]) {
    const pairs: Array<EchoPair & { atSec: number }> = [];
    for (let fromSec = 0; fromSec < mic.piece.durationSec; fromSec += WINDOW_SEC) {
        const atSec = fromSec - ECHO_REACH_SEC;
        const seconds = Math.min(WINDOW_SEC, mic.piece.durationSec - fromSec);
        const length = Math.round((seconds + 2 * ECHO_REACH_SEC) * ECHO_RATE);
        const pair = { atSec, mic: new Float32Array(length), call: new Float32Array(length) };
        const until = Math.round((fromSec + seconds) * ECHO_RATE);
        lay(pair.mic, atSec, sounds.get(mic.file)!.subarray(Math.round(fromSec * ECHO_RATE), until), fromSec);
        for (const { file, piece } of call) {
            lay(pair.call, atSec, sounds.get(file)!, recordedAt(piece) - recordedAt(mic.piece));
        }

        pairs.push(pair);
    }

    return pairs;
}

/** Measures what each microphone piece heard of the call, in the seconds of the piece. */
async function measureEcho(options: {
    mics: readonly OwnPiece[];
    pieces: readonly OwnPiece[];
    sounds: ReadonlyMap<string, Float32Array>;
    listener: Listener;
    signal?: AbortSignal;
}): Promise<Map<string, NonNullable<SavedPiece["echo"]>>> {
    const { mics, pieces, sounds, listener, signal } = options;
    const asked = mics.map((mic) => {
        const call = callBeside(mic, pieces).filter(({ file }) => sounds.has(file));
        return { mic, against: call.map(({ file }) => file), pairs: call.length ? echoPairs(mic, sounds, call) : [] };
    });
    const shares = await listener.echo(
        asked.flatMap(({ pairs }) => pairs),
        signal
    );
    let next = 0;
    return new Map(
        asked.map(({ mic, against, pairs }) => {
            const cells = pairs.flatMap(({ atSec }) =>
                shares[next++]!.flatMap((share, index): Stretch[] => {
                    const fromSec = atSec + index * ECHO_CELL_SEC;
                    return share >= ECHO_SHARE ? [[fromSec, fromSec + ECHO_CELL_SEC]] : [];
                })
            );
            const spans = common(joined(cells), [[0, mic.piece.durationSec]]);
            return [mic.file, { rule: ECHO_RULE, against, spans: spans.map(([from, to]) => [from, to]) }];
        })
    );
}

/** Reads, adds and writes under one lock, because a finish and a job can measure one meeting at the same time. */
async function save(folder: string, detector: string, rows: readonly SavedPiece[]): Promise<void> {
    const path = join(folder, OWN_CHANNELS_FILE);
    mkdirSync(dirname(path), { recursive: true });
    await withFileLock(
        `${path}.lock`,
        async () => {
            const saved = readSaved(folder, detector);
            for (const row of rows) {
                saved.set(row.file, row);
            }

            const pieces = [...saved.values()].sort((a, b) => a.file.localeCompare(b.file));
            atomicWriteFileSync(path, SafeJSON.stringify({ version: 1, detector, pieces }));
        },
        SAVE_LOCK_MS
    );
}

/**
 * Measures the tracks that have no saved measurement, and saves it in `evidence/own-channels.json` after every ten
 * minutes of sound, so a stopped run goes on where it was. A piece that does not decode is left out of the coverage.
 * Undefined when nothing is measured: no track of our own, or no model on this Mac.
 */
export async function measureOwnChannels(options: {
    folder: string;
    tracks: readonly SoundTrack[];
    signal?: AbortSignal;
    listener?: Listener;
    /** After each saved batch, so a caller with a deadline hears that a long measurement goes on. */
    onMeasured?: () => void;
    /** A file that gave no sound, and why. The coverage lacks it with and without a listener here. */
    onUnread?: (path: string, error: unknown) => void;
    /** Gets the model, only when a piece has to be measured. Without it a missing model measures nothing. */
    install?: () => Promise<void>;
}): Promise<OwnChannels | undefined> {
    const { folder, tracks, signal, listener = new FrameModelListener(), onMeasured, onUnread, install } = options;
    const placedPieces = ownPieces(folder, tracks);
    // A file that a step of the clock cuts has a piece on each side, and it is measured once, as a file.
    const pieces = [...new Map(placedPieces.toReversed().map((own) => [own.file, own])).values()].toReversed();
    const saved = readSaved(folder, listener.id);
    const speechOf = (own: OwnPiece) => {
        const row = saved.get(own.file);
        return row && isCurrent(own, row) ? row : undefined;
    };
    const echoIsKnown = (own: OwnPiece) => {
        const echo = speechOf(own)?.echo;
        const beside = callBeside(own, pieces).map(({ file }) => file);
        return echo?.rule === ECHO_RULE && Bun.deepEquals(echo.against, beside);
    };
    const open = pieces.filter((own) => !speechOf(own) || (own.side === "mic" && !echoIsKnown(own)));
    if (open.length && !listener.available()) {
        await install?.();
    }

    if (open.length && !listener.available()) {
        log.info({ folder, pieces: open.length }, "our own tracks are not measured: the speech model is not installed");
        return ownChannels({ pieces: placedPieces, tracks, saved, detector: listener.id });
    }

    for (let at = 0; at < open.length; at += BATCH) {
        signal?.throwIfAborted();
        const batch = open.slice(at, at + BATCH);
        const mics = batch.filter(({ side }) => side === "mic");
        const needed = [...new Set([...batch, ...mics.flatMap((mic) => callBeside(mic, pieces))])];
        const failed = new Map<OwnPiece, unknown>();
        const decoded = await concurrentMap({
            items: needed,
            concurrency: DECODERS,
            fn: ({ piece }) => decodePiece(piece, signal),
            onError: (own, error) => {
                const { file } = own;
                failed.set(own, error);

                if (!signal?.aborted) {
                    log.warn({ error, file }, "a piece of our own recording does not decode");
                }
            },
        });
        signal?.throwIfAborted();
        for (const own of batch) {
            if (failed.has(own)) {
                onUnread?.(own.piece.path, failed.get(own));
            }
        }

        const unheard = batch.filter((own) => decoded.has(own) && !speechOf(own));
        const speech = await listener.speech(
            unheard.map((own) => decoded.get(own)!),
            signal
        );
        const sounds = new Map(
            [...decoded].map(([own, samples]) => [own.file, decimate(samples, SPEECH_RATE / ECHO_RATE)])
        );
        const heardMics = mics.filter(({ file }) => sounds.has(file));
        const echoes = await measureEcho({ mics: heardMics, pieces, sounds, listener, signal });
        const rows = batch.flatMap((own): SavedPiece[] => {
            const { file, bytes, piece } = own;
            const samples = decoded.get(own);
            if (!samples) {
                return [];
            }

            const echo = echoes.get(file);
            const found = speech[unheard.indexOf(own)] ?? speechOf(own)?.speech ?? [];
            return [
                {
                    file,
                    bytes,
                    durationSec: piece.durationSec,
                    heardSec: samples.length / SPEECH_RATE,
                    speech: joined(found).map(([from, to]) => [from, to]),
                    ...(echo ? { echo } : {}),
                },
            ];
        });
        await save(folder, listener.id, rows);
        for (const row of rows) {
            saved.set(row.file, row);
        }

        log.debug({ folder, measured: Math.min(open.length, at + BATCH), of: open.length }, "own tracks measured");
        onMeasured?.();
    }

    return ownChannels({ pieces: placedPieces, tracks, saved, detector: listener.id });
}
