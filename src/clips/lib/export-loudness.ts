import { existsSync, mkdtempSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { join, parse } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import type { Clip } from "./clip";
import { movieLoudness } from "./loudness";

const { log } = logger.scoped("clips-export");

/** "apps": as loud as the apps play every post. "as-is": as it was rendered. */
export const EXPORT_LOUDNESS = ["apps", "as-is"] as const;
export type ExportLoudness = (typeof EXPORT_LOUDNESS)[number];

/** The level of TikTok, Instagram and YouTube. A quieter post stands beside louder ones. */
export const APPS_LUFS = -14;
/** With more than this a clip of near silence would come out as noise. */
export const MOST_GAIN_DB = 12;
/** Nobody hears less than this, so the sound is not encoded a second time for it. */
const NEAR_DB = 0.5;
const SILENT_LUFS = -60;
/** The encoder lifts the peaks once more; from here they stay under -1 dB in the file. */
const LIMIT_DB = -2;
/** A peak between two samples is seen only at a finer rate. */
const FINE_RATE = 192_000;
const RATE = 48_000;

export const exportSoundSchema = z.object({
    /** How loud the movie is over its whole length, in LUFS: as it was rendered, and as the file is now. */
    from: z.number().nullable(),
    to: z.number().nullable(),
    /** Why it stayed as it was rendered; absent when it was changed or was right already. */
    note: z.string().optional(),
});
export type ExportSound = z.infer<typeof exportSoundSchema>;

export const gainFor = (lufs: number, aim = APPS_LUFS) => Math.min(MOST_GAIN_DB, aim - lufs);

/** Why this clip keeps the sound that it was rendered with, or null. */
export function whyKept({ origin }: Pick<Clip, "origin">, mode: ExportLoudness): string | null {
    if (mode === "as-is") {
        return "It is set to stay as it is";
    }

    return origin?.kind === "studio" ? "The Studio made it at the right level already" : null;
}

/**
 * Brings a rendered movie to the loudness of the apps, in its place. It is one gain for the whole clip and a limiter for
 * the peaks, so the quiet moment before a shout stays quiet. The picture is copied. Whatever fails here, the movie stays.
 */
export async function evenSound({
    movie,
    kept,
    aim = APPS_LUFS,
    signal,
}: {
    movie: string;
    kept: string | null;
    /** The level in LUFS, when it is another one than the apps'. */
    aim?: number;
    signal: AbortSignal;
}): Promise<ExportSound> {
    const { dir, name, ext } = parse(movie);
    let scratch: string | null = null;
    let made: string | null = null;
    let from: number | null = null;

    try {
        const lufs = (await movieLoudness(movie, signal))?.lufs ?? null;
        from = lufs;

        if (kept || lufs === null || lufs < SILENT_LUFS) {
            return { from, to: from, note: kept ?? "There is nothing to hear in it" };
        }

        const gain = gainFor(lufs, aim);

        if (Math.abs(gain) <= NEAR_DB) {
            return { from, to: from };
        }

        const limit = (10 ** (LIMIT_DB / 20)).toFixed(4);
        // A folder of this run alone, so no file that somebody else has beside the movie is written over or removed.
        scratch = mkdtempSync(join(dir, `.${name}.sound-`));
        made = join(scratch, `${name}${ext || ".mp4"}`);
        await runVideoCommand({
            command: [
                ..."ffmpeg -v error -nostdin -y -i".split(" "),
                movie,
                ..."-map 0:v:0 -map 0:a:0 -c:v copy -af".split(" "),
                [
                    `volume=${gain.toFixed(2)}dB`,
                    `aresample=${FINE_RATE}`,
                    `alimiter=limit=${limit}:level=0:latency=1:attack=5:release=50`,
                    `aresample=${RATE}`,
                ].join(","),
                ..."-c:a aac -b:a 256k -movflags +faststart".split(" "),
                made,
            ],
            signal,
        });
        const to = (await movieLoudness(made, signal))?.lufs ?? null;

        if (to === null) {
            throw new Error("the new file has no sound");
        }

        renameSync(made, movie);
        return { from, to };
    } catch (error) {
        signal.throwIfAborted();
        log.warn({ error, movie }, "the loudness of an export was not changed; the rendered movie stays as it is");
        const [why] = (error instanceof Error ? error.message : String(error)).split("\n");
        return { from, to: from, note: `The loudness is as it was rendered, because the step for it failed: ${why}` };
    } finally {
        if (made && existsSync(made)) {
            unlinkSync(made);
        }

        if (scratch) {
            rmdirSync(scratch);
        }
    }
}
