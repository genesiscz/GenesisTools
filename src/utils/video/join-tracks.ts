import { rename } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { hasAudio, primaryVideo, readMediaFacts } from "./media-facts";

const JOIN_TIMEOUT_MS = 30 * 60_000;
/** The video and the audio may differ a little in length; more than this means one of them is cut. */
const MAX_LENGTH_GAP_SEC = 3;

export interface JoinTracksInput {
    video: string;
    audio: string;
    output: string;
    signal: AbortSignal;
}

export function joinTracksCommand({
    video,
    audio,
    output,
}: {
    video: string;
    audio: string;
    output: string;
}): string[] {
    return [
        "ffmpeg",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        video,
        "-i",
        audio,
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c",
        "copy",
        ...(/\.(mp4|m4v|mov)$/i.test(output) ? ["-movflags", "+faststart"] : []),
        output,
    ];
}

/**
 * Joins a video file and an audio file into `output` without re-encoding. The result is written beside the output
 * first and gets its name only when it holds a video and an audio track and is not shorter than its inputs, so a cut
 * or half-written file is never published. Returns the joined length in seconds, null when ffprobe gives none.
 */
export async function joinTracks({ video, audio, output, signal }: JoinTracksInput): Promise<number | null> {
    const ext = extname(output);
    const staging = join(dirname(output), `${basename(output, ext)}.joining${ext}`);
    const proc = Bun.spawn(joinTracksCommand({ video, audio, output: staging }), {
        stdout: "ignore",
        stderr: "pipe",
        signal: AbortSignal.any([signal, AbortSignal.timeout(JOIN_TIMEOUT_MS)]),
    });
    const [stderr, status] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

    if (status !== 0) {
        throw new Error(`ffmpeg could not join the video and the audio (exit ${status}): ${stderr.trim().slice(-400)}`);
    }

    const [joined, videoFacts, audioFacts] = await Promise.all([
        readMediaFacts({ input: staging, signal }),
        readMediaFacts({ input: video, signal }),
        readMediaFacts({ input: audio, signal }),
    ]);

    if (!primaryVideo(joined) || !hasAudio(joined)) {
        throw new Error(`The joined file ${staging} lacks a video or an audio track`);
    }

    const expected = Math.min(
        videoFacts.durationSec ?? Number.POSITIVE_INFINITY,
        audioFacts.durationSec ?? Number.POSITIVE_INFINITY
    );

    if (
        Number.isFinite(expected) &&
        joined.durationSec !== null &&
        joined.durationSec < expected - MAX_LENGTH_GAP_SEC
    ) {
        throw new Error(
            `The joined file is ${joined.durationSec.toFixed(1)} s but its inputs are ${expected.toFixed(1)} s; it stays at ${staging}`
        );
    }

    if (
        videoFacts.durationSec !== null &&
        audioFacts.durationSec !== null &&
        Math.abs(videoFacts.durationSec - audioFacts.durationSec) > MAX_LENGTH_GAP_SEC
    ) {
        logger.warn(
            { video: videoFacts.durationSec, audio: audioFacts.durationSec },
            "The video and the audio differ in length by more than a few seconds"
        );
    }

    await rename(staging, output);
    return joined.durationSec;
}
