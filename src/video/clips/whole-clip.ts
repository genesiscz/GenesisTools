import { logger } from "@genesiscz/utils/logger";
import { holesOf, sayHoles } from "@genesiscz/utils/video/holes";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { copyToMp4Command, requireProviderMediaUrl } from "./files";
import type { ClipProvider } from "./types";
import { downloadVodParts, readPartsPlaylist } from "./vod-parts";

/** A clip is at most a few minutes long; a remux that runs past this has stalled on the CDN. */
const REMUX_TIMEOUT_MS = 10 * 60_000;
const PARTS_AT_ONCE = 4;
/** A hole that comes back in the second load is not the network. */
const LOADS = 2;

/** One load of the clip into `output`; returns how long the site's playlist says it is, when there is one. */
async function copyClip({
    provider,
    url,
    output,
    partsDir,
    signal,
}: {
    provider: ClipProvider;
    url: string;
    output: string;
    partsDir: string;
    signal?: AbortSignal;
}): Promise<number | undefined> {
    const input = requireProviderMediaUrl(url, provider.id);
    const isPlaylist = new URL(input).pathname.endsWith(".m3u8");
    const playlist = isPlaylist
        ? await readPartsPlaylist({ url: input, fetchPlaylist: provider.fetchPlaylist, signal })
        : null;
    const lengthSec = playlist?.segments.reduce((sum, segment) => sum + segment.durationSec, 0);
    const local = playlist
        ? await downloadVodParts({
              playlist,
              provider: provider.id,
              fromSec: 0,
              toSec: Number.POSITIVE_INFINITY,
              partsDir,
              jobs: PARTS_AT_ONCE,
              keepsParts: false,
              signal,
          })
        : null;
    await runVideoCommand({
        command: copyToMp4Command({ input: local?.playlistPath ?? input, output, local: local !== null }),
        signal,
        timeoutMs: REMUX_TIMEOUT_MS,
    });
    return lengthSec;
}

/**
 * Loads a clip into `output` and reads the file afterwards: a clip with a hole is loaded once more, and then it is an
 * error, because ffmpeg says nothing about a part it left out. The parts lie beside `output`, in the private folder that
 * the caller removes. `lengthSec` is how long the site says the clip is; the playlist's own length counts instead, when
 * there is a playlist. Without either, a copy that stopped early looks whole. Returns the length that counted.
 */
export async function writeWholeClip({
    provider,
    url,
    output,
    lengthSec,
    signal,
}: {
    provider: ClipProvider;
    url: string;
    output: string;
    lengthSec?: number;
    signal?: AbortSignal;
}): Promise<number | undefined> {
    for (let load = 1; ; load++) {
        const partsDir = `${output}.load-${load}`;
        const playlistSec = await copyClip({ provider, url, output, partsDir, signal });
        const expectedSec = playlistSec ?? lengthSec;
        const holes = await holesOf(output, { lengthSec: expectedSec, signal });

        if (holes.length === 0) {
            return expectedSec;
        }

        logger.warn({ provider: provider.id, load, holes, lengthSec: expectedSec }, "A loaded clip has holes");

        if (load === LOADS) {
            throw new Error(`The clip came with holes ${LOADS} times: ${sayHoles(holes)}`);
        }
    }
}
