import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { downloadVodPart } from "@app/video/clips/vod";
import { logger, out } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { type Levels, type SnappedCut, type SpokenWord, snapCut } from "./cut-edges";
import { soundLevels, soundPlayback } from "./loudness";
import { clipsDir } from "./paths";
import type { VodSource } from "./sites";

/** How much sound around the asked range is heard, so a cut can move out to a pause. */
const BEFORE_SEC = 10;
const AFTER_SEC = 14;
const STEP_SEC = 0.25;

interface RangeInput {
    url: string;
    source: VodSource;
    fromSec: number;
    toSec: number;
    durationSec: number;
    signal?: AbortSignal;
}

/** The levels of one stretch of a recording, from its sound alone (a few hundred kB), deleted after reading. */
export async function levelsOf({ url, source, fromSec, toSec, signal }: RangeInput): Promise<Levels> {
    const dir = clipsDir("snap", `${source.site}-${source.id}-${Math.round(fromSec)}`);
    mkdirSync(dir, { recursive: true });

    try {
        let path = join(dir, "sound.m4a");

        if (source.site === "youtube") {
            await runVideoCommand({
                command: [
                    "yt-dlp",
                    "--no-warnings",
                    "--no-playlist",
                    "-f",
                    "ba/worst",
                    "--download-sections",
                    `*${fromSec}-${toSec}`,
                    "-o",
                    path,
                    url,
                ],
                signal,
                timeoutMs: 5 * 60_000,
            });
        } else {
            const provider = CLIP_PROVIDERS[source.site];
            const vod = await provider.fetchVod(source.id, signal);
            const playback = await soundPlayback(vod, signal);
            const part = await downloadVodPart({
                vod,
                playback,
                fromSec,
                toSec: Math.min(toSec, playback.durationSec),
                outDir: dir,
                force: false,
                fetchPlaylist: provider.fetchPlaylist,
                jobs: 4,
                signal,
            });
            path = part.output;
        }

        return { fromSec, stepSec: STEP_SEC, db: await soundLevels({ path, windowSec: STEP_SEC, signal }) };
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * The asked range of a recording moved to clean cuts (cut-edges.ts). A sound that cannot be loaded is no reason to stop:
 * the words alone decide then, and without them the asked seconds stay.
 */
export async function snapRange(input: RangeInput & { words: readonly SpokenWord[] | null }): Promise<SnappedCut> {
    const { fromSec, toSec, durationSec, words, signal } = input;
    const within = { fromSec: Math.max(0, fromSec - BEFORE_SEC), toSec: Math.min(durationSec, toSec + AFTER_SEC) };
    let levels: Levels | null = null;

    try {
        levels = await levelsOf({ ...input, fromSec: within.fromSec, toSec: within.toSec });
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, url: input.url }, "[clips] no sound to place the cut by");
        out.log.warn("The sound around the cut could not be loaded; the words alone decide where it falls");
    }

    return snapCut({ fromSec, toSec, words, levels, within });
}
