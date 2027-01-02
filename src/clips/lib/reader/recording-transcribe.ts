import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { downloadVodPart } from "@app/video/clips/vod";
import type { VodHole } from "@app/video/clips/vod-parts";
import { discardParts } from "@app/video/stream/download";
import { SafeJSON } from "@genesiscz/utils/json";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { transcribeArgs, transcriptionFailed } from "../clip-words";
import { cleanTranscript } from "../heard-words";
import { readJsonFile } from "../json-file";
import { soundPlayback } from "../loudness";
import { clipsDir, transcriptPathFor } from "../paths";
import type { LoadSettings } from "../prepare/settings";
import { type SourceSite, vodSourceOf } from "../sites";
import { recordingTranscriptPath } from "./recording-track";

/** A stop loses at most one part. */
export const PART_SEC = 30 * 60;

export interface TranscribedVod {
    id: string;
    url: string;
    site: SourceSite | string;
}

export interface LoadedSound {
    movie: string;
    fromSec: number;
}

/** Where a file begins that was asked from `fromSec`: behind the stretch there that the site no longer has. */
export function soundStart(holes: VodHole[] | null, fromSec: number): number {
    const lost = holes?.find((hole) => hole.kind === "lost" && hole.fromSec <= fromSec && hole.toSec > fromSec);
    return lost?.toSec ?? fromSec;
}

/** The sound of a recording, one stretch at a time. A test passes an invented one. */
export interface SoundSource {
    /** How long the sound of the recording is. */
    durationSec: number;
    /**
     * Puts the sound from `fromSec` to `toSec` into `dir`. It says which file it is, and where in the recording that
     * file begins: later than asked when the site lost the start.
     */
    load(part: { fromSec: number; toSec: number; dir: string; signal: AbortSignal }): Promise<LoadedSound>;
}

export type OpenSound = (vod: TranscribedVod, signal: AbortSignal) => Promise<SoundSource>;

export const openSound: OpenSound = async ({ url }, signal) => {
    const source = vodSourceOf(url);

    if (source.site === "youtube") {
        throw new Error(YOUTUBE_NOT_YET);
    }

    const provider = CLIP_PROVIDERS[source.site];
    const vod = await provider.fetchVod(source.id, signal);
    const playback = await soundPlayback(vod, signal);
    return {
        durationSec: playback.durationSec,
        async load({ fromSec, toSec, dir }) {
            const part = await downloadVodPart({
                vod,
                playback,
                fromSec,
                toSec,
                outDir: dir,
                force: false,
                fetchPlaylist: provider.fetchPlaylist,
                jobs: 8,
                signal,
            });
            return { movie: part.output, fromSec: soundStart(part.holes, fromSec) };
        },
    };
};

export const YOUTUBE_NOT_YET =
    "A YouTube video without captions cannot be written down yet: this Mac has no way to load only its sound.";

const partSchema = z.object({
    /** Where the part's sound begins in the recording. Absent: where the part was asked from. */
    fromSec: z.number().optional(),
    language: z.string().nullish(),
    segments: z.array(z.object({ start: z.number(), end: z.number(), text: z.string() })),
});
type Part = z.infer<typeof partSchema>;

export interface TranscribeRecordingInput {
    vod: TranscribedVod;
    open: OpenSound;
    /** Runs `tools transcribe` with these arguments. */
    transcribe: (args: string[], signal: AbortSignal) => Promise<{ success: boolean; stderr: string }>;
    load?: LoadSettings;
    signal: AbortSignal;
    progress?: (share: number, say: string) => void;
    /** Throws away a folder of the work. A test passes a spy, so that nothing goes to the trash. */
    discard?: (dir: string) => unknown;
}

/**
 * Writes down a whole recording on this Mac, in parts of half an hour, and joins them on the clock of the recording to
 * `recordingTranscriptPath`. A part that is written is kept, so a stop goes on with the next one.
 */
export async function transcribeRecording({
    vod,
    open,
    transcribe,
    load,
    signal,
    progress,
    discard = discardParts,
}: TranscribeRecordingInput): Promise<void> {
    const sound = await open(vod, signal);
    const dir = clipsDir("vods", vod.id, "heard");
    mkdirSync(dir, { recursive: true });
    const starts: number[] = [];

    // A rest of less than a second at the end has no words.
    for (let from = 0; from < sound.durationSec - 1; from += PART_SEC) {
        starts.push(from);
    }

    const parts: Array<{ fromSec: number; part: Part }> = [];

    for (const [index, fromSec] of starts.entries()) {
        signal.throwIfAborted();
        const toSec = Math.min(fromSec + PART_SEC, sound.durationSec);
        const kept = join(dir, `part-${fromSec}-${Math.round(toSec)}.json`);
        let part = existsSync(kept) ? readJsonFile(kept, partSchema) : undefined;

        if (!part) {
            progress?.(index / starts.length, `Writing down part ${index + 1} of ${starts.length}`);
            part = await transcribePart({ fromSec, toSec, kept, dir, sound, transcribe, load, signal, discard });
        }

        parts.push({ fromSec: part.fromSec ?? fromSec, part });
    }

    const segments = parts.flatMap(({ fromSec, part }) =>
        part.segments.map(({ start, end, text }) => ({ start: start + fromSec, end: end + fromSec, text }))
    );
    const language = parts.find(({ part }) => part.language)?.part.language ?? null;
    atomicWriteFileSync(recordingTranscriptPath(vod.id), `${SafeJSON.stringify({ language, segments }, null, 2)}\n`);
    // The joined transcript holds all of it, and the folder is only the way there.
    discard(dir);
}

async function transcribePart({
    fromSec,
    toSec,
    kept,
    dir,
    sound,
    transcribe,
    load,
    signal,
    discard,
}: Pick<TranscribeRecordingInput, "transcribe" | "load" | "signal"> & {
    discard: (dir: string) => unknown;
    fromSec: number;
    toSec: number;
    kept: string;
    dir: string;
    sound: SoundSource;
}): Promise<Part> {
    const soundDir = join(dir, `sound-${fromSec}`);
    mkdirSync(soundDir, { recursive: true });
    const loaded = await sound.load({ fromSec, toSec, dir: soundDir, signal });
    const { movie } = loaded;
    signal.throwIfAborted();
    const written = transcriptPathFor(movie);
    const result = await transcribe(transcribeArgs(movie, null, load), signal);
    signal.throwIfAborted();

    if (!result.success || !existsSync(written)) {
        throw transcriptionFailed(result.stderr);
    }

    cleanTranscript(movie, toSec - loaded.fromSec);
    const part = readJsonFile(written, partSchema);

    if (!part) {
        throw new Error("The transcription failed: its answer has no lines with their times.");
    }

    const placed = { ...part, fromSec: loaded.fromSec };
    atomicWriteFileSync(kept, SafeJSON.stringify(placed));
    discard(soundDir);
    return placed;
}
