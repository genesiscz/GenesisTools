import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { runVideoCommand } from "./process";
import { secondsToMicroseconds, signedSecondsToMicroseconds, timesFromFirst } from "./sampling";
import type { VideoInfo } from "./types";

const probeSchema = z.object({
    streams: z
        .array(
            z.object({
                width: z.number().int().positive(),
                height: z.number().int().positive(),
                duration: z.string().optional(),
                codec_name: z.string().optional(),
                color_space: z.string().optional(),
                color_transfer: z.string().optional(),
                side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
            })
        )
        .min(1),
    format: z.object({ duration: z.string().optional() }).optional(),
});

/** A whole recorded day fits. The limits only catch a file that is no movie a person made: a broken length or size. */
export const VIDEO_PROBE_LIMITS = {
    maxBytes: 64 * 1024 ** 3,
    maxDurationUs: 24 * 3600 * 1_000_000,
    maxPixels: 48_000_000,
};
/** ffmpeg and ffprobe read every frame of the movie, which takes minutes for one of several hours. */
export const WHOLE_VIDEO_TIMEOUT_MS = 2 * 60 * 60_000;
export type VideoProbeLimits = typeof VIDEO_PROBE_LIMITS;

/** The transfers of HDR video (high dynamic range: more brightness and colour, not more pixels), by ffprobe's names. */
export const HDR_TRANSFERS: Readonly<Record<string, "PQ" | "HLG">> = { smpte2084: "PQ", "arib-std-b67": "HLG" };

/**
 * `hdr`: an HDR movie (PQ or HLG) is refused by default, because the frames ffmpeg splits from it carry no tone
 * mapping (a PQ frame comes out dark and grey). `"allow"` is for a reader that plays the movie through AVFoundation,
 * which maps the tones itself: the movie editor (its H.264 export of an HDR movie is SDR, its HEVC export stays HDR;
 * checked 2026-11-22 on PQ and HLG test movies).
 */
export async function probeVideo({
    input,
    signal,
    limits = VIDEO_PROBE_LIMITS,
    hdr = "refuse",
}: {
    input: string;
    signal?: AbortSignal;
    limits?: VideoProbeLimits;
    hdr?: "refuse" | "allow";
}): Promise<VideoInfo> {
    const path = resolve(input);
    const file = await stat(path);
    if (file.isFile() && file.size === 0) {
        throw new Error(`${path} is empty (0 bytes): the recording wrote no movie`);
    }

    if (!file.isFile() || file.size > limits.maxBytes) {
        throw new Error(`Choose a local video file up to ${Math.round(limits.maxBytes / 1024 ** 3)} GiB`);
    }

    let raw: string;
    try {
        raw = await runVideoCommand({
            command: [
                "ffprobe",
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_streams",
                "-show_format",
                "-of",
                "json",
                path,
            ],
            signal,
            timeoutMs: 30_000,
        });
    } catch (error) {
        signal?.throwIfAborted();
        const reason = error instanceof Error ? error.message : String(error);
        // ffprobe names the file in every line; the last line without it is the reason ("moov atom not found").
        const lines = reason
            .split("\n")
            .map((line) =>
                line
                    .replace(/^\[[^\]]*\]\s*/, "")
                    .replace(`${path}: `, "")
                    .trim()
            )
            .filter(Boolean);
        const why = lines.find((line) => /moov atom not found/i.test(line)) ?? lines.at(-1) ?? reason;
        const unfinished = /moov atom not found/i.test(reason) ? "; a recording that did not finish has no index" : "";
        throw new Error(`${path} is not a movie ffprobe can read (${why})${unfinished}`);
    }
    const data = probeSchema.parse(SafeJSON.parse(raw, { strict: true }));
    const video = data.streams[0];
    const durationUs = secondsToMicroseconds(video.duration ?? data.format?.duration ?? "");
    if (durationUs <= 0 || durationUs > limits.maxDurationUs || video.width * video.height > limits.maxPixels) {
        throw new Error(
            `Video is longer than ${Math.round(limits.maxDurationUs / 3_600_000_000)} hours or larger than ${Math.round(limits.maxPixels / 1_000_000)} megapixels`
        );
    }

    if (hdr === "refuse" && HDR_TRANSFERS[video.color_transfer ?? ""]) {
        throw new Error("HDR evidence needs an explicit SDR conversion; export an SDR copy before splitting");
    }

    const rotation =
        (((video.side_data_list?.find((entry) => entry.rotation !== undefined)?.rotation ?? 0) % 360) + 360) % 360;
    if (![0, 90, 180, 270].includes(rotation)) {
        throw new Error("Unsupported video rotation; normalize the source before splitting");
    }

    const portrait = rotation === 90 || rotation === 270;
    return {
        path,
        durationUs,
        width: video.width,
        height: video.height,
        displayWidth: portrait ? video.height : video.width,
        displayHeight: portrait ? video.width : video.height,
        rotation,
        bytes: file.size,
        codec: video.codec_name ?? "unknown",
        colorSpace: video.color_space,
        colorTransfer: video.color_transfer,
    };
}

/**
 * The display time of every frame, from the first one. ffprobe decodes the whole movie for it, so `onTime` tells how far
 * it is: about once for each second of the movie.
 */
export async function readVideoFrameTimes({
    input,
    signal,
    untilUs,
    onTime,
}: {
    input: string;
    signal?: AbortSignal;
    /** Stop after the frames of this time: the rest of a long movie need not be decoded for a moment near its start. */
    untilUs?: number;
    onTime?: (timeUs: number) => void;
}): Promise<number[]> {
    const absolute: (number | null)[] = [];
    const decoder = new TextDecoder();
    let pending = "";
    let start: number | null = null;
    let told = 0;

    const take = (line: string): void => {
        const value = line.split("|", 1)[0].trim();

        if (value === "") {
            return;
        }

        if (value === "N/A") {
            absolute.push(null);
            return;
        }

        const time = signedSecondsToMicroseconds(value);
        start ??= time;
        absolute.push(time);

        if (time - start >= told) {
            told = time - start + 1_000_000;
            onTime?.(time - start);
        }
    };

    await runVideoCommand({
        command: [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            // One second more: the interval counts from the movie's own start time, the frames from the first one.
            ...(untilUs === undefined ? [] : ["-read_intervals", `%${untilUs / 1_000_000 + 1}`]),
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp_time",
            "-of",
            "compact=nokey=1:print_section=0",
            resolve(input),
        ],
        signal,
        timeoutMs: WHOLE_VIDEO_TIMEOUT_MS,
        onStdout: (chunk) => {
            const lines = (pending + decoder.decode(chunk, { stream: true })).split(/\r?\n/);
            pending = lines.pop() ?? "";
            lines.forEach(take);
        },
    });
    take(pending);

    if (start === null) {
        throw new Error(`${input} has no video frame with a time`);
    }

    return timesFromFirst(absolute);
}
