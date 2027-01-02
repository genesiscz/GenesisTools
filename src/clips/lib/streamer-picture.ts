import { existsSync, mkdirSync, statSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { clipsDir } from "./paths";

/** A side list shows it at 32 points and the page of a streamer at 64. */
const SIDE_PX = 160;
const FRESH_MS = 30 * 24 * 3600_000;

const pathOf = (slug: string) => clipsDir("streamers", `${slug}.jpg`);

/** The picture of a streamer, when one was loaded. */
export const streamerPicture = (slug: string): string | null => (existsSync(pathOf(slug)) ? pathOf(slug) : null);

/** Makes a picture small and saves it. ffmpeg reads every kind that the sites serve. */
const shrink = async (url: string, path: string, signal?: AbortSignal) => {
    const scale = `scale=${SIDE_PX}:${SIDE_PX}:force_original_aspect_ratio=increase,crop=${SIDE_PX}:${SIDE_PX}`;
    await runVideoCommand({
        command: ["ffmpeg", "-v", "error", "-y", "-i", url, "-frames:v", "1", "-vf", scale, "-q:v", "3", path],
        signal,
        timeoutMs: 30_000,
    });
};

/** Loads the picture that a site named beside the recordings. A fresh one stays, and one that does not load is no loss. */
export async function keepPicture(
    slug: string,
    url: string | null,
    { load = shrink, signal, now = Date.now() }: { load?: typeof shrink; signal?: AbortSignal; now?: number } = {}
): Promise<void> {
    const path = pathOf(slug);
    const saved = statSync(path, { throwIfNoEntry: false });

    if (!url?.startsWith("https://") || (saved && now - saved.mtimeMs < FRESH_MS)) {
        return;
    }

    try {
        mkdirSync(clipsDir("streamers"), { recursive: true });
        await load(url, path, signal);
    } catch (error) {
        signal?.throwIfAborted();
        logger.debug({ error, slug }, "[clips] the picture of a streamer did not load");
    }
}
