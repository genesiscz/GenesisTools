/** One clip of the room-truth listening page. */
import { existsSync, readFileSync } from "node:fs";

const CLIP_TIMEOUT_MS = 60_000;

/** Cuts one clip into a seekable WebM file (a piped WebM has no cues, so a browser cannot seek in it). */
export async function opus(options: {
    tracks: readonly string[];
    fromSec: number;
    seconds: number;
    file: string;
    /** For tests. */
    ffmpeg?: string;
    timeoutMs?: number;
}): Promise<string> {
    const { tracks, fromSec, seconds, file, ffmpeg = "ffmpeg", timeoutMs = CLIP_TIMEOUT_MS } = options;
    const signal = AbortSignal.timeout(timeoutMs);
    const proc = Bun.spawn(
        [
            ffmpeg,
            "-v",
            "error",
            "-nostdin",
            "-y",
            ...tracks.flatMap((track) => ["-ss", fromSec.toFixed(3), "-t", seconds.toFixed(3), "-i", track]),
            ...(tracks.length > 1
                ? ["-filter_complex", `amix=inputs=${tracks.length}:duration=longest:normalize=0,alimiter=limit=0.95`]
                : []),
            "-c:a",
            "libopus",
            "-b:a",
            "32k",
            "-application",
            "voip",
            // The page knows a clip by its bytes: without these a rebuild of the same clip writes another file.
            "-fflags",
            "+bitexact",
            "-flags:a",
            "+bitexact",
            file,
        ],
        { stdout: "ignore", stderr: "pipe", signal, killSignal: "SIGKILL" }
    );
    const [error, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    const failed = `ffmpeg failed on ${tracks.join(" and ")} at ${fromSec}`;
    if (signal.aborted) {
        throw new Error(`${failed}: it did not finish in ${timeoutMs / 1000} s`);
    }

    const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
    if (code !== 0 || bytes.byteLength === 0) {
        throw new Error(`${failed}: ${error.trim()}`);
    }

    return `data:audio/webm;base64,${bytes.toString("base64")}`;
}
