import { rename } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { loadSignal, mayStartChild, noteChild } from "@genesiscz/utils/process/child-scope";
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
 * Why a joined file must not get its name, or null: it is shorter than its inputs, or the inputs differ so much in
 * length that one of them is cut. A length ffprobe did not give is not judged.
 */
export function joinRefusal({
    staging,
    joined,
    video,
    audio,
}: {
    staging: string;
    joined: number | null;
    video: number | null;
    audio: number | null;
}): string | null {
    const expected = Math.min(video ?? Number.POSITIVE_INFINITY, audio ?? Number.POSITIVE_INFINITY);

    if (Number.isFinite(expected) && joined !== null && joined < expected - MAX_LENGTH_GAP_SEC) {
        return `The joined file is ${joined.toFixed(1)} s but its inputs are ${expected.toFixed(1)} s; it stays at ${staging}`;
    }

    if (video !== null && audio !== null && Math.abs(video - audio) > MAX_LENGTH_GAP_SEC) {
        return `The video is ${video.toFixed(1)} s and the audio ${audio.toFixed(1)} s, so one of them is cut; the joined file stays at ${staging}`;
    }

    return null;
}

/**
 * Joins a video file and an audio file into `output` without re-encoding. The result is written beside the output
 * first and gets its name only when it holds a video and an audio track, is not shorter than its inputs, and the two
 * inputs are about as long as each other, so a cut or half-written file is never published. A refused join keeps the
 * file it wrote and both inputs. Returns the joined length in seconds, null when ffprobe gives none.
 */
export async function joinTracks({ video, audio, output, signal }: JoinTracksInput): Promise<number | null> {
    const ext = extname(output);
    const staging = join(dirname(output), `${basename(output, ext)}.joining${ext}`);
    mayStartChild();
    const proc = Bun.spawn(joinTracksCommand({ video, audio, output: staging }), {
        stdout: "ignore",
        stderr: "pipe",
        signal: loadSignal(signal, JOIN_TIMEOUT_MS),
    });
    noteChild(proc.pid);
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

    const refusal = joinRefusal({
        staging,
        joined: joined.durationSec,
        video: videoFacts.durationSec,
        audio: audioFacts.durationSec,
    });

    if (refusal) {
        logger.warn(
            { staging, joined: joined.durationSec, video: videoFacts.durationSec, audio: audioFacts.durationSec },
            "The joined file is refused"
        );
        throw new Error(refusal);
    }

    await rename(staging, output);
    return joined.durationSec;
}
