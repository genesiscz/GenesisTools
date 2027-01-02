import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { downloadVodPart } from "@app/video/clips/vod";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { readJsonFile, writeJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { readPictures, SIZE } from "../scenes/pictures";
import { vodSourceOf } from "../sites";
import { downloadYoutubeSection } from "../youtube";
import { type Choice, chooseMoments, type RatedMoment } from "./choose";
import type { PreparedSource } from "./state";

/** The seconds around the peak that say how the clip will look. */
const BEFORE_SEC = 15;
const AFTER_SEC = 10;
const CELLS = { across: 16, down: 9 };
/**
 * A part of the picture with less light than this (of 255) shows nothing on a phone. Among 17 real clips, the three in
 * which nobody saw the game had 0.51 and 0.52 of such parts, a night street with lamps 0.35 to 0.37, a day under 0.17.
 */
const BLACK = 16;
/** Up to the first share a night scene is still a picture; at the second one the score is halved. */
const DARK = { fine: 0.35, half: 0.6 };
const WORTH_SAYING = 0.9;

/** The share of the picture that is almost black, on average over the seconds, 0..1; null without a picture. */
export function darkShare(frames: readonly Uint8Array[]): number | null {
    const wide = SIZE.width / CELLS.across;
    const tall = SIZE.height / CELLS.down;
    const shares = frames.map((frame) => {
        const sums = new Float64Array(CELLS.across * CELLS.down);

        for (const [index, value] of frame.entries()) {
            const column = Math.floor((index % SIZE.width) / wide);
            sums[Math.floor(index / SIZE.width / tall) * CELLS.across + column] += value;
        }

        return sums.filter((sum) => sum / (wide * tall) < BLACK).length / sums.length;
    });
    return shares.length > 0 ? shares.reduce((sum, share) => sum + share, 0) / shares.length : null;
}

/** The moment as it counts once its picture was seen: a person sees nothing in a black one. */
export function seenMoment(moment: RatedMoment, dark: number | null): RatedMoment {
    const over = Math.max(0, (dark ?? 0) - DARK.fine) / (DARK.half - DARK.fine);
    const factor = Math.max(0.4, 1 - over / 2);
    const reason = `the picture is dark: ${Math.round((dark ?? 0) * 100)}% of it is almost black, so a viewer sees little`;
    return {
        ...moment,
        score: Math.round(moment.score * factor * 10) / 10,
        reasons: factor < WORTH_SAYING ? [...moment.reasons, reason] : moment.reasons,
    };
}

/**
 * Chooses, looks at what was chosen, and chooses again with what it saw, until every pick was looked at. So only the
 * few moments that can win are loaded, and not the whole recording.
 */
export async function chooseSeen(
    moments: readonly RatedMoment[],
    options: Parameters<typeof chooseMoments>[1],
    look: (moment: RatedMoment) => Promise<number | null>
): Promise<Choice> {
    const seen = new Set<string>();
    let rated = [...moments];

    while (true) {
        const choice = chooseMoments(rated, options);
        const fresh = choice.picks.filter((pick) => !seen.has(pick.momentId));

        if (fresh.length === 0) {
            return choice;
        }

        for (const pick of fresh) {
            seen.add(pick.momentId);
            const dark = await look(pick);
            rated = rated.map((moment) => (moment.momentId === pick.momentId ? seenMoment(moment, dark) : moment));
        }
    }
}

const savedSchema = z.object({ version: z.literal(1), dark: z.record(z.string(), z.number()) });

/** How dark the picture is around a moment, from the file itself or from the smallest picture that the site has. */
export async function lookAtMoment(
    moment: RatedMoment,
    source: PreparedSource,
    signal?: AbortSignal
): Promise<number | null> {
    const range = { fromSec: Math.max(0, moment.peakSec - BEFORE_SEC), toSec: moment.peakSec + AFTER_SEC };

    if (moment.file) {
        const { path, atSec } = moment.file;
        const own = { fromSec: Math.max(0, range.fromSec - atSec), toSec: range.toSec - atSec };
        return darkShare((await readPictures({ movie: path, fps: 1, range: own, signal })).list);
    }

    const dir = clipsDir("vods", source.id);
    const saved = readJsonFile(join(dir, "dark.json"), savedSchema) ?? { version: 1 as const, dark: {} };
    const known = saved.dark[moment.momentId];

    if (known !== undefined) {
        return known;
    }

    const tmp = join(dir, "look");
    mkdirSync(tmp, { recursive: true });

    try {
        const movie = await smallest(source.from, range, tmp, signal);
        const dark = darkShare((await readPictures({ movie, fps: 1, signal })).list);

        if (dark !== null) {
            const next = { version: 1 as const, dark: { ...saved.dark, [moment.momentId]: dark } };
            writeJsonFile(join(dir, "dark.json"), savedSchema, next);
        }

        return dark;
    } catch (error) {
        signal?.throwIfAborted();
        logger.warn({ error, moment: moment.momentId }, "[clips] nobody could look at a moment before it was chosen");
        return null;
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

async function smallest(
    url: string,
    range: { fromSec: number; toSec: number },
    dir: string,
    signal?: AbortSignal
): Promise<string> {
    const source = vodSourceOf(url);

    if (source.site === "youtube") {
        const output = join(dir, "look.mp4");
        await downloadYoutubeSection({ url, ...range, output, maxHeight: 144, signal });
        return output;
    }

    const provider = CLIP_PROVIDERS[source.site];
    const vod = await provider.fetchVod(source.id, signal);
    const playback = await provider.vodPlayback({ vod, quality: "worst", signal });
    const part = await downloadVodPart({
        vod,
        playback,
        fromSec: range.fromSec,
        toSec: Math.min(range.toSec, playback.durationSec),
        outDir: dir,
        force: false,
        fetchPlaylist: provider.fetchPlaylist,
        jobs: 4,
        signal,
    });
    return part.output;
}
