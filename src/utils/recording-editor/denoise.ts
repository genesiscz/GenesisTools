import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { kickDrainer, loadRmConfig, moveToTrash, resolveTarget, rmCallerFromRuntime } from "@genesiscz/utils/rm";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";

const { log } = logger.scoped("recording-editor-denoise");

/**
 * Noise reduction of a movie's sound on export. The export renderer (AVFoundation) cannot run ffmpeg filters, so the
 * export renders from a copy of the source whose chosen audio tracks went through the filter (`.denoise/` beside the
 * source, made once per source and settings). The picture is copied, not encoded again.
 */

/** `afftdn`: ffmpeg's FFT denoiser, which learns the noise floor itself; no model file. */
export const DENOISE_METHODS = ["afftdn"] as const;
export type DenoiseMethod = (typeof DENOISE_METHODS)[number];

export const denoiseSchema = z.object({
    method: z.enum(DENOISE_METHODS).default("afftdn"),
    /** How much the noise is turned down, in dB (afftdn `nr`). 12 takes fan and room hum away; 25+ starts to blur words. */
    reductionDb: z.number().min(1).max(40).default(12),
    /** The audio tracks to clean (0 is the first); absent is every track. The tracks follow recording.json's
     * audio.sources: the system sound first, then the mic. */
    tracks: z.array(z.number().int().nonnegative()).optional(),
    /** A strength per track ("1": 20) where it differs from `reductionDb`; absent tracks use `reductionDb`. */
    trackReductionDb: z.record(z.string().regex(/^\d+$/), z.number().min(1).max(40)).optional(),
});
export type DenoiseSettings = z.infer<typeof denoiseSchema>;

/** `afftdn` answers this much late, at every sample rate (measured at 16, 24, 44.1 and 48 kHz). */
const AFFTDN_LATE_SEC = 0.025;

const DENOISE_FILTERS: Record<DenoiseMethod, (reductionDb: number) => string> = {
    // nf: the noise floor it starts from (dB); tn: it keeps tracking the noise, which suits a room that changes. Around
    // it: some silence at the end, so that nothing of the sound stays inside the filter, and its delay taken back.
    afftdn: (reductionDb) =>
        [
            `apad=pad_dur=${AFFTDN_LATE_SEC}`,
            `afftdn=nr=${reductionDb}:nf=-50:tn=1`,
            `atrim=start=${AFFTDN_LATE_SEC}`,
            `asetpts=PTS-${AFFTDN_LATE_SEC}/TB`,
        ].join(","),
};

/** The filter for one audio track: its own strength when it has one, else the settings' `reductionDb`. */
export function denoiseFilter(settings: DenoiseSettings, track: number): string {
    return DENOISE_FILTERS[settings.method](settings.trackReductionDb?.[String(track)] ?? settings.reductionDb);
}

/** The ffmpeg command that copies the picture and cleans the chosen audio tracks (the others are copied). */
export function denoisedSourceArgv(options: {
    source: string;
    output: string;
    audioTracks: number;
    settings: DenoiseSettings;
}): string[] {
    const { audioTracks, settings } = options;
    const cleaned = new Set(settings.tracks ?? [...Array(audioTracks).keys()]);
    const perTrack = [...Array(audioTracks).keys()].flatMap((track) =>
        cleaned.has(track)
            ? [`-filter:a:${track}`, denoiseFilter(settings, track), `-c:a:${track}`, "aac", `-b:a:${track}`, "192k"]
            : [`-c:a:${track}`, "copy"]
    );
    return [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-i",
        options.source,
        "-map",
        "0:v?",
        "-map",
        "0:a?",
        "-c:v",
        "copy",
        ...perTrack,
        "-movflags",
        "+faststart",
        options.output,
    ];
}

/** The number of sound tracks of a file that was asked before, until the file changes. A page asks for sixty at once. */
const trackCounts = new Map<string, { stamp: string; count: number }>();
const MOST_COUNTS = 500;

export async function audioTrackCount(source: string): Promise<number> {
    const file = statSync(source, { throwIfNoEntry: false });
    const stamp = file ? `${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}` : null;
    const known = trackCounts.get(source);

    if (stamp && known?.stamp === stamp) {
        return known.count;
    }

    const count = await probeTrackCount(source);

    if (stamp) {
        if (trackCounts.size >= MOST_COUNTS) {
            trackCounts.clear();
        }

        trackCounts.set(source, { stamp, count });
    }

    return count;
}

async function probeTrackCount(source: string): Promise<number> {
    const stdout = await runVideoCommand({
        command: [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
            source,
        ],
        timeoutMs: 30_000,
    });
    return stdout.split("\n").filter((line) => line.trim()).length;
}

/** `.denoise/<stem>-<hash>.mp4` beside the source: the hash covers the source's size and time, the settings and the filter. */
export function denoisedSourcePath(source: string, settings: DenoiseSettings): string {
    const stat = statSync(source);
    const key = createHash("sha256")
        .update(
            SafeJSON.stringify({ size: stat.size, mtimeMs: stat.mtimeMs, settings, filter: denoiseFilter(settings, 0) })
        )
        .digest("hex")
        .slice(0, 12);
    return join(dirname(source), ".denoise", `${basename(source, extname(source))}-${key}.mp4`);
}

/** The cleaned copy of `source`, made when it does not exist yet. Throws when the source has no audio. */
export async function ensureDenoisedSource(options: {
    source: string;
    settings: DenoiseSettings;
    signal?: AbortSignal;
}): Promise<{ path: string; made: boolean; audioTracks: number }> {
    const output = denoisedSourcePath(options.source, options.settings);
    const audioTracks = await audioTrackCount(options.source);

    if (audioTracks === 0) {
        throw new Error(`${options.source} has no sound to clean`);
    }

    if (existsSync(output)) {
        return { path: output, made: false, audioTracks };
    }

    mkdirSync(dirname(output), { recursive: true });
    const partial = `${output.slice(0, -4)}.${randomUUID()}.partial.mp4`;
    const command = denoisedSourceArgv({
        source: options.source,
        output: partial,
        audioTracks,
        settings: options.settings,
    });
    log.info({ source: options.source, output, settings: options.settings, audioTracks }, "cleaning the sound");
    try {
        await runVideoCommand({
            command,
            timeoutMs: 60 * 60_000,
            ...(options.signal ? { signal: options.signal } : {}),
        });
        renameSync(partial, output);
    } finally {
        rmSync(partial, { force: true });
    }
    return { path: output, made: true, audioTracks };
}

/**
 * Makes the transcript beside the cleaned copy (`copy`, where the renderer's captions and ducking read it) the same as
 * the source's (`transcript`), on every export: the cleaned movie is reused while its words change, so a copy made
 * once goes stale after a new transcription. No source transcript removes the copy. Each write gets its own temporary
 * name, because two exports can share `.denoise/`. Both are transcript cache paths (`transcriptCachePath`), passed in
 * because project.ts imports this module.
 */
export function syncDenoisedTranscript(options: { transcript: string; copy: string }): void {
    if (!existsSync(options.transcript)) {
        if (existsSync(options.copy)) {
            log.debug({ copy: options.copy }, "the source has no transcript, so the cleaned copy's goes too");
        }

        trashCacheFiles([options.copy], "recorder-denoise-transcript");
        return;
    }

    atomicWriteFileSync(options.copy, readFileSync(options.transcript));
    log.debug({ transcript: options.transcript, copy: options.copy }, "the cleaned copy has the current transcript");
}

/** How long the editor's noise reduction preview plays, in seconds. */
export const DENOISE_PREVIEW_SECONDS = 5;

/** One file of a noise reduction preview, from `fromSec` of it, with the audio tracks it mixes in. */
export interface DenoisePreviewInput {
    file: string;
    fromSec: number;
    /** Each track with its filter (`denoiseFilter`, absent: as recorded) and its volume (absent: 1). */
    tracks: Array<{ track: number; filter?: string; volume?: number }>;
}

/**
 * The ffmpeg command for the editor's noise reduction preview: `seconds` of each input from its start time, every track
 * through its filter, mixed into one AAC file of `seconds`. The same filters the export uses (`denoiseFilter`), so the
 * preview sounds as the export will. An input that starts later than the preview (`fromSec` below 0, a sidecar with an
 * offset) plays from its own start after that much silence, as it does in the export.
 */
export function denoisePreviewArgv(options: {
    inputs: DenoisePreviewInput[];
    seconds: number;
    output: string;
}): string[] {
    const { inputs, seconds, output } = options;
    const chains: string[] = [];
    const labels: string[] = [];

    inputs.forEach((input, index) => {
        const delayMs = Math.round(Math.max(0, -input.fromSec) * 1000);
        const delay = delayMs > 0 ? `,adelay=${delayMs}:all=1` : "";

        for (const { track, filter, volume } of input.tracks) {
            const label = `a${labels.length}`;
            chains.push(`[${index}:a:${track}]${filter ?? "anull"}${delay},volume=${volume ?? 1}[${label}]`);
            labels.push(`[${label}]`);
        }
    });

    if (labels.length === 0) {
        throw new Error("the preview has no sound to play");
    }

    const mix =
        labels.length === 1
            ? `${labels[0]}anull[out]`
            : `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest[out]`;
    return [
        "ffmpeg",
        "-nostdin",
        "-v",
        "error",
        "-y",
        ...inputs.flatMap((input) => [
            "-ss",
            String(Math.max(0, input.fromSec)),
            "-t",
            String(seconds),
            "-i",
            input.file,
        ]),
        "-filter_complex",
        [...chains, mix].join(";"),
        "-map",
        "[out]",
        "-vn",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-t",
        String(seconds),
        output,
    ];
}

/** Which version of a preview input file the preview mixed: a new recording of the same name is a new file. */
function inputIdentity(file: string): { size: number; mtimeMs: number; ino: number } | null {
    try {
        const stat = statSync(file);
        return { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
    } catch {
        return null;
    }
}

/**
 * Where a preview of `source` goes: `.denoise/preview-<file name>-<hash>.m4a` beside it, the denoise cache the export
 * uses. The full file name (`demo.mp4`) keeps `demo.mov` and `demo-extra.mp4` apart. The hash covers the start, the
 * length, the settings and the mix (`inputs`: each file, its version, tracks, volumes and start), so a new strength, a
 * muted lane or a moved offset is a new file.
 */
export function denoisePreviewPath(options: {
    source: string;
    settings: DenoiseSettings;
    fromSec: number;
    seconds: number;
    inputs: DenoisePreviewInput[];
}): string {
    const mix = options.inputs.map((input) => ({ ...input, identity: inputIdentity(input.file) }));
    const key = createHash("sha256")
        .update(
            SafeJSON.stringify({ settings: options.settings, fromSec: options.fromSec, seconds: options.seconds, mix })
        )
        .digest("hex")
        .slice(0, 12);
    return join(dirname(options.source), ".denoise", `preview-${basename(options.source)}-${key}.m4a`);
}

/** Whether `name` is a finished preview whose name starts with `prefix`: the prefix, a 12-digit hash, `.m4a`. */
function isFinishedPreview(name: string, prefix: string): boolean {
    return (
        name.startsWith(prefix) &&
        name.endsWith(".m4a") &&
        /^[0-9a-f]{12}$/.test(name.slice(prefix.length, -".m4a".length))
    );
}

/**
 * Moves the earlier finished previews of `source` (`preview-<file name>-<hash>.m4a`, and the older
 * `preview-<stem>-<hash>.m4a`, but never `keep`) to the trash, so only the newest stays. Another movie's previews and a
 * preview still being written (`.<pid>.partial.m4a`) are never selected. Returns the ones that left the cache.
 */
export function removeOldDenoisePreviews(options: { source: string; keep: string }): string[] {
    const folder = join(dirname(options.source), ".denoise");

    if (!existsSync(folder)) {
        return [];
    }

    const prefixes = [
        `preview-${basename(options.source)}-`,
        `preview-${basename(options.source, extname(options.source))}-`,
    ];
    const removed = readdirSync(folder)
        .filter(
            (name) => prefixes.some((prefix) => isFinishedPreview(name, prefix)) && join(folder, name) !== options.keep
        )
        .map((name) => join(folder, name));

    trashCacheFiles(removed, "recorder-denoise-preview");
    return removed.filter((path) => !existsSync(path));
}

/**
 * Moves files of the denoise cache into the GenesisTools trash (src/utils/rm), as every removal of a user's cache
 * does: `tools rm restore <batch>` puts one back until the drain. Absent files are skipped.
 */
function trashCacheFiles(paths: string[], rule: string): void {
    const present = paths.filter((path) => existsSync(path));

    if (present.length === 0) {
        return;
    }

    const config = loadRmConfig();
    const batch = moveToTrash(
        present.map((path) => ({ target: resolveTarget(path, dirname(path)), rule })),
        { config, caller: rmCallerFromRuntime(), graceMinutes: config.grace.otherMinutes }
    );

    if (!batch) {
        log.warn({ paths: present, rule }, "the denoise cache files were not moved to the trash");
        return;
    }

    kickDrainer(config);
    log.debug({ batch: batch.id, paths: present, rule }, "moved denoise cache files to the trash");
}
