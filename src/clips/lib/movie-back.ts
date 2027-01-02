import { randomUUID } from "node:crypto";
import { constants, copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { copyToMp4Command } from "@app/video/clips/files";
import { CLIP_PROVIDERS } from "@app/video/clips/providers";
import { logger } from "@genesiscz/utils/logger";
import { holePlaces, holesOf, type MediaHole, missingSec } from "@genesiscz/utils/video/holes";
import { probeVideo } from "@genesiscz/utils/video/probe";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { type Clip, movieGone, readClip } from "./clip";
import type { MovieLost, MovieMissing } from "./clip-card";
import { onClip } from "./clip-line";
import { readSavedFacts, saveFacts } from "./facts";
import { loadSource, placeOf, readAhead, SPARE_SEC, saysGone, viewersClip } from "./longer-movie";
import { knownHoles, lostParts, movieHoles, sayLost, WITH_HOLES } from "./movie-holes";
import { clipMark, MovieChangedError, SAME_LENGTH_SEC } from "./movie-mark";
import { clipDir } from "./paths";
import { DRAFT_QUALITY } from "./prepare/cut-moment";
import { downloadOwnPart, fitEdit } from "./prepare/full-quality";
import { readDraft } from "./prepare/state";
import { type Recording, readRecording } from "./recording";
import { isYoutubeUrl, providerOfUrl, vodKey, vodSourceOf, youtubeVideoId } from "./sites";
import { levelsOf } from "./trim-levels";
import { askYoutubeVideo, downloadYoutubeSection } from "./youtube";

/** The clip of a viewer that an address names, or null when it is a recording. */
function viewersClipOf(url: string) {
    const site = providerOfUrl(url);
    const target = site ? CLIP_PROVIDERS[site].parseTarget(url) : null;
    return site && target?.kind === "clip" ? { provider: CLIP_PROVIDERS[site], id: target.id } : null;
}

const isShort = (url: string) => isYoutubeUrl(url) && !youtubeVideoId(url);

/** Why the app cannot load the movie of a clip again, or null. No site is asked: the try says the rest. */
function whyNotLoad(clip: Clip): string | null {
    const { url, site } = clip.source;

    if (clip.origin?.kind === "studio") {
        return "It was made in the Studio. Build the video there again.";
    }

    if (clip.pieces.length > 1) {
        return "It was put together from several moments. Cut it again from its recording.";
    }

    if (!url || site === "file") {
        return "It came from a file on this Mac, so no site has it.";
    }

    let recording: Recording | undefined;

    try {
        if (viewersClipOf(url) || isShort(url)) {
            return null;
        }

        recording = readRecording(vodKey(vodSourceOf(url)));
    } catch (error) {
        logger.debug({ error, clip: clip.id }, "[clips] the address of a clip is none that can be loaded");
        return "The app does not know the page that it came from.";
    }

    if (recording?.goneAt || readAhead(clip)?.state === "gone") {
        return "The site has its recording no more.";
    }

    return recording?.access === "subscribers" ? "Only subscribers may watch its recording." : null;
}

/** So long a site has to keep the recording after the movie went, so that a change of mind still finds it. */
const STAYS_MS = 14 * 86_400_000;

/** "Load it again" works now and for two more weeks: the app knows the page, and the site keeps the recording so long. */
export function canLoadLater(clip: Clip, now: Date): boolean {
    if (whyNotLoad(clip) !== null) {
        return false;
    }

    const { url } = clip.source;

    if (!url || viewersClipOf(url) || isShort(url)) {
        return true;
    }

    const source = vodSourceOf(url);
    const goesAt = readRecording(vodKey(source))?.goesAt?.at;
    // Twitch and Kick remove a recording after some weeks, and do not always say when. An unknown end is no promise.
    return goesAt ? Date.parse(goesAt) > now.getTime() + STAYS_MS : source.site === "youtube";
}

/**
 * The site answers now that it still has what "Load it again" would load. The clean-up asks before it removes a movie,
 * because what is saved about a recording can be weeks old. No answer is no yes, so an offline Mac keeps every movie.
 */
export async function siteStillHas(
    clip: Clip,
    { now, signal, youtube = askYoutubeVideo }: { now: Date; signal?: AbortSignal; youtube?: typeof askYoutubeVideo }
): Promise<boolean> {
    const { url } = clip.source;

    if (!url || !canLoadLater(clip, now)) {
        return false;
    }

    try {
        if (isYoutubeUrl(url)) {
            await youtube(url, signal);
            return true;
        }

        const viewers = viewersClipOf(url);

        if (viewers) {
            await viewers.provider.fetchClip(viewers.id, signal);
            return true;
        }

        const site = providerOfUrl(url);

        if (!site) {
            return false;
        }

        const provider = CLIP_PROVIDERS[site];
        const vod = await provider.fetchVod(vodSourceOf(url).id, signal);

        if (vod.expiresAt && Date.parse(vod.expiresAt) <= now.getTime() + STAYS_MS) {
            return false;
        }

        return (await provider.refusal(vod, signal)) === null;
    } catch (error) {
        signal?.throwIfAborted();
        logger.debug(
            { error, clip: clip.id },
            "[clips] the site did not say that it still has the recording of a clip"
        );
        return false;
    }
}

/** What the window says and offers about a clip whose movie is not where it was; null when it is there. */
export function movieMissing(clip: Clip): MovieMissing | null {
    if (!movieGone(clip)) {
        return null;
    }

    const whyNot = whyNotLoad(clip);
    return { state: "movie-gone", path: clip.movie, canLoad: whyNot === null, whyNot };
}

const lostOf = ({ source, durationSec }: Clip, holes: readonly MediaHole[]) =>
    lostParts(holes, { site: source.site, lengthSec: durationSec });

/** What the window says and offers about a clip whose movie lost parts; null when it is whole or nobody read it yet. */
export function movieLost(clip: Clip): MovieLost | null {
    const lost = lostOf(clip, knownHoles(clip.movie) ?? []);

    if (lost.length === 0) {
        return null;
    }

    const whyNot = whyNotLoad(clip);
    return {
        say: `${sayLost(lost)} ${whyNot ?? "Load it again."}`,
        what: sayLost(lost),
        holes: holePlaces(lost).length,
        missingSec: missingSec(lost),
        atSec: holePlaces(lost)[0].fromSec,
        canLoad: whyNot === null,
        whyNot,
    };
}

/** The same, and the movie is read first when nobody did. */
export async function readLost(clip: Clip, signal?: AbortSignal): Promise<MovieLost | null> {
    await movieHoles(clip.movie, signal);
    return movieLost(clip);
}

/**
 * Puts a movie where the clip expects its own, so that the edit, the words and every file beside it fit again. `mark` is
 * the clip as it was when this began: what he changed since then stays.
 */
async function putBack(
    clip: Clip,
    path: string,
    { mark, signal }: { mark: string; signal?: AbortSignal }
): Promise<void> {
    const info = await probeVideo({ input: path, hdr: "allow", signal });
    const lengthSec = info.durationUs / 1e6;

    if (Math.abs(lengthSec - clip.durationSec) > SAME_LENGTH_SEC) {
        throw new Error(
            `This movie is ${lengthSec.toFixed(1)} s long and the clip ${clip.durationSec.toFixed(1)} s, so it is another one.`
        );
    }

    signal?.throwIfAborted();
    const dir = dirname(clip.movie);
    mkdirSync(dir, { recursive: true });
    const part = join(dir, `.back-${randomUUID().slice(0, 8)}${extname(clip.movie)}`);
    copyFileSync(path, part, constants.COPYFILE_FICLONE);
    // What was read from the movie names it by its size and its time, and all of that still counts.
    const { atime, mtime } = statSync(path);
    utimesSync(part, atime, mtime);

    try {
        await onClip(clip.movie, async () => {
            if (clipMark(readClip(clip.id)) !== mark) {
                throw new MovieChangedError(
                    "You changed this clip while its movie was loaded, so your newer movie stays. If parts are still missing, load it again."
                );
            }

            renameSync(part, clip.movie);
            fitEdit(clip.movie, info);
        });
    } finally {
        rmSync(part, { force: true });
    }
}

/** "Find it…": a copy of the file that a person named takes the place of the movie. His file stays where it is. */
export async function findMovie(clipId: string, path: string, signal?: AbortSignal): Promise<Clip> {
    const clip = readClip(clipId);
    const mark = clipMark(clip);

    if (!movieGone(clip)) {
        return clip;
    }

    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) {
        throw new Error("There is no such file. Choose the movie itself.");
    }

    if (extname(path).toLowerCase() !== extname(clip.movie).toLowerCase()) {
        throw new Error(
            `The movie of this clip was called "${basename(clip.movie)}". Choose a movie of the same kind.`
        );
    }

    await putBack(clip, path, { mark, signal });
    return clip;
}

export type FetchMovie = (clip: Clip, options: { dir: string; signal?: AbortSignal }) => Promise<string>;

async function cutPart(input: string, cut: { fromSec: number; lengthSec: number }, dir: string, signal?: AbortSignal) {
    const output = join(dir, "part.mp4");
    await runVideoCommand({ command: copyToMp4Command({ input, output, cut, local: true }), signal });
    return output;
}

/** Two files that begin this near to each other show the same frame. */
const SAME_START_SEC = 0.02;

/**
 * The same seconds once more for a movie that lost parts. The edit, the words and the cut-out belong to the frames of the
 * old one, and the clock of a site is up to a second off, so the new one is cut where the old one is heard in it.
 */
async function fetchInPlace(
    clip: Clip,
    viewers: ReturnType<typeof viewersClipOf>,
    { dir, quality, signal }: { dir: string; quality?: string; signal?: AbortSignal }
): Promise<string> {
    const { fromSec, toSec } = clip.source;
    const range = { fromSec: Math.max(0, fromSec - SPARE_SEC), toSec: toSec + SPARE_SEC };
    const source = viewers
        ? await viewersClip(clip, viewers.id, { provider: viewers.provider, dir, signal })
        : await loadSource(clip, range, { dir, quality, signal });
    const place = await placeOf(clip, source, signal);

    if (!place?.sure || place.offsetSec < -SAME_START_SEC) {
        throw new Error("The place of this clip in the movie of the site was not found, so the old file stays.");
    }

    const { durationUs } = await probeVideo({ input: source.path, hdr: "allow", signal });
    const isSame = place.offsetSec < SAME_START_SEC && Math.abs(durationUs / 1e6 - clip.durationSec) <= SAME_LENGTH_SEC;
    const cut = { fromSec: Math.max(0, place.offsetSec), lengthSec: clip.durationSec };
    return isSame ? source.path : cutPart(source.path, cut, dir, signal);
}

/** The movie from where the clip came from: the same seconds of the recording, or the clip of the viewer. */
export const fetchMovie: FetchMovie = async (clip, { dir, signal }) => {
    const { url, fromSec } = clip.source;
    const viewers = url ? viewersClipOf(url) : null;

    if (url && isShort(url)) {
        const output = join(dir, "movie.mp4");
        await downloadYoutubeSection({ url, fromSec: 0, toSec: 0, output, signal });
        return output;
    }

    const quality = readDraft(clip.id)?.quality === "low" ? DRAFT_QUALITY : undefined;

    if (!movieGone(clip)) {
        return fetchInPlace(clip, viewers, { dir, quality, signal });
    }

    if (!viewers) {
        return downloadOwnPart(clip, { dir, quality, signal });
    }

    const whole = await viewersClip(clip, viewers.id, { provider: viewers.provider, dir, signal });
    const { durationUs } = await probeVideo({ input: whole.path, hdr: "allow", signal });

    if (Math.abs(durationUs / 1e6 - clip.durationSec) <= SAME_LENGTH_SEC) {
        return whole.path;
    }

    const cut = { fromSec: Math.max(0, fromSec - whole.fromSec), lengthSec: clip.durationSec };
    return cutPart(whole.path, cut, dir, signal);
};

/** A movie that lacks as much as the one that is there is no better one. */
async function refuseSameHoles(
    clip: Clip,
    path: string,
    { missed, signal }: { missed: number; signal?: AbortSignal }
): Promise<void> {
    if (missingSec(lostOf(clip, await holesOf(path, { signal }))) >= missed) {
        throw new Error("The movie of the site lacks as much as this one, so the old file stays.");
    }
}

/**
 * The new movie has a picture and sound where the old one had holes. The next scan looks at all of it, and until then the
 * clip keeps what was found in the old one. The hill of its sound is heard at once.
 */
async function forgetHoles({ id, movie }: Clip, signal?: AbortSignal): Promise<void> {
    const facts = readSavedFacts(movie);
    await movieHoles(movie, signal);

    if (facts) {
        saveFacts({ ...facts, sensors: facts.sensors.map((done) => ({ ...done, input: WITH_HOLES })) });
    }

    try {
        await levelsOf(movie, signal);
    } catch (error) {
        signal?.throwIfAborted();
        logger.debug({ error, clip: id }, "[clips] a movie that was loaded again has no sound to draw");
    }
}

/** "Load it again": the site gives a movie that is gone, or one that lost parts, a second time. */
export async function loadMovieAgain(
    clipId: string,
    { fetch = fetchMovie, signal }: { fetch?: FetchMovie; signal?: AbortSignal } = {}
): Promise<Clip> {
    const clip = readClip(clipId);
    const mark = clipMark(clip);
    const lost = movieGone(clip) ? null : await readLost(clip, signal);
    const wrong = movieMissing(clip) ?? lost;

    if (!wrong) {
        return clip;
    }

    if (wrong.whyNot) {
        throw new Error(wrong.whyNot);
    }

    mkdirSync(clipDir(clip.id), { recursive: true });
    const dir = mkdtempSync(join(clipDir(clip.id), ".again-"));

    try {
        const path = await fetch(clip, { dir, signal });

        if (lost) {
            await refuseSameHoles(clip, path, { missed: lost.missingSec, signal });
        }

        await putBack(clip, path, { mark, signal });

        if (lost) {
            await forgetHoles(clip, signal);
        }

        return clip;
    } catch (error) {
        signal?.throwIfAborted();
        throw saysGone(error)
            ? new Error("The site has it no more, so it cannot be loaded again.", { cause: error })
            : error;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
