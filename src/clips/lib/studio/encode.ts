import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { mayStartChild, noteChild } from "@genesiscz/utils/process/child-scope";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { SKRSContext2D } from "@napi-rs/canvas";
import { FPS } from "./layout";
import { readyToPaint } from "./paint/canvas";

export const PICTURE = { width: 1080, height: 1920 };
/** One kind of file for every part, so that they are joined without a new encoding. */
const ENCODE = [
    ...["-c:v", "h264_videotoolbox", "-b:v", "12M", "-maxrate", "18M", "-bf", "0", "-g", String(FPS), "-allow_sw", "1"],
    ...[
        "-pix_fmt",
        "yuv420p",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        "-color_range",
        "tv",
    ],
    ...["-r", String(FPS), "-video_track_timescale", String(FPS * 1000), "-an"],
];
/** The colors of a drawing are those of a screen; without this ffmpeg writes them as for old television. */
const TO_VIDEO = "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1";
const QUIET = ["-hide_banner", "-loglevel", "error", "-y", "-threads", "4"];

/** Writes a file beside its place and renames it, so that a file under its name is always whole. */
export async function whole(
    path: string,
    write: (part: string) => Promise<void>,
    /** Hears of the whole new file a moment before it takes its place. */
    before?: (part: string) => Promise<void>
): Promise<string> {
    mkdirSync(dirname(path), { recursive: true });
    const part = path.replace(/(\.[^.]+)$/, `.${process.pid}.part$1`);
    await write(part);

    if (!existsSync(part)) {
        throw new Error(`ffmpeg wrote no ${path}`);
    }

    await before?.(part);
    renameSync(part, path);
    return path;
}

export type Paint = (context: SKRSContext2D, at: number) => void;

/** Draws every frame and gives it to ffmpeg as it is made. Nothing is kept in between. */
export async function drawMovie({
    path,
    frames,
    paint,
    size = PICTURE,
    fps = FPS,
    signal,
}: {
    path: string;
    frames: number;
    paint: Paint;
    size?: { width: number; height: number };
    fps?: number;
    signal?: AbortSignal;
}): Promise<string> {
    return whole(path, async (part) => {
        const { createCanvas } = await readyToPaint();
        const command = [
            "ffmpeg",
            ...QUIET,
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            "-s",
            `${size.width}x${size.height}`,
            "-r",
            String(fps),
            "-i",
            "-",
            "-vf",
            TO_VIDEO,
            ...ENCODE,
            part,
        ];
        mayStartChild();
        const ffmpeg = Bun.spawn(command, { stdin: "pipe", stdout: "ignore", stderr: "pipe", signal });
        noteChild(ffmpeg.pid);
        const said = new Response(ffmpeg.stderr).text();
        const canvas = createCanvas(size.width, size.height);
        const context = canvas.getContext("2d");

        try {
            for (let frame = 0; frame < frames; frame++) {
                signal?.throwIfAborted();
                context.reset();
                paint(context, frame / fps);
                ffmpeg.stdin.write(new Uint8Array(canvas.data()));
                await ffmpeg.stdin.flush();
            }

            await ffmpeg.stdin.end();
        } catch (error) {
            ffmpeg.kill();
            signal?.throwIfAborted();
            throw new Error(`The pictures could not be written: ${(await said) || String(error)}`);
        }

        if ((await ffmpeg.exited) !== 0) {
            throw new Error(`ffmpeg could not write the pictures: ${await said}`);
        }
    });
}

/** A stretch of a movie that is there, cut to the upright picture and to an exact number of frames. */
export function cutMovie({
    from,
    fromSec,
    frames,
    path,
    signal,
}: {
    from: string;
    fromSec: number;
    frames: number;
    path: string;
    signal?: AbortSignal;
}): Promise<string> {
    const { width, height } = PICTURE;
    const fill = `fps=${FPS},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},tpad=stop_mode=clone:stop_duration=2,${TO_VIDEO}`;
    return whole(path, async (part) => {
        await runVideoCommand({
            command: [
                "ffmpeg",
                ...QUIET,
                "-nostdin",
                "-ss",
                String(fromSec),
                "-i",
                from,
                "-map",
                "0:v:0",
                "-vf",
                fill,
                "-frames:v",
                String(frames),
                ...ENCODE,
                part,
            ],
            signal,
        });
    });
}

/** AudioToolbox writes the sound of an hour in about half the time that the encoder of ffmpeg needs, in the same place. */
const JOINED_SOUND_ENCODER = process.platform === "darwin" ? "aac_at" : "aac";

/** Puts the parts one after the other under the sound. The pictures are copied and not encoded again. */
export function joinMovie({
    parts,
    seconds,
    sound,
    list,
    path,
    signal,
    timeoutMs,
    before,
}: {
    parts: readonly string[];
    /** The exact length of each part; absent: what its file says. */
    seconds?: readonly number[];
    sound: string;
    list: string;
    path: string;
    signal?: AbortSignal;
    /** A long movie takes longer to copy. */
    timeoutMs?: number;
    /** Hears of the whole new movie a moment before it takes the place of the old one. */
    before?: (part: string) => Promise<void>;
}): Promise<string> {
    const write = async (part: string) => {
        const lines = parts.flatMap((file, index) => [
            `file '${file.replaceAll("'", "'\\''")}'`,
            ...(seconds ? [`duration ${seconds[index]?.toFixed(6)}`] : []),
        ]);
        await Bun.write(list, `${lines.join("\n")}\n`);
        await runVideoCommand({
            command: [
                "ffmpeg",
                ...QUIET,
                "-nostdin",
                "-f",
                "concat",
                "-safe",
                "0",
                "-i",
                list,
                "-i",
                sound,
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "copy",
                "-c:a",
                JOINED_SOUND_ENCODER,
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                part,
            ],
            signal,
            timeoutMs,
        });
    };
    return whole(path, write, before);
}
