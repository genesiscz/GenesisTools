import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { type Auto, changeAuto, readAuto } from "./auto";
import { type Clip, listClips, readClip } from "./clip";
import { decisionOf } from "./clip-decision";
import { compilationRows } from "./compilation/store";
import { stageOf } from "./decision";
import { canLoadLater, siteStillHas } from "./movie-back";
import { clipDir } from "./paths";
import { type PostRecord, postRows } from "./publishers/post-record";
import { toTrash } from "./trash";

const DAY_MS = 86_400_000;
/** The clean-up looks once a day; the clock and the service both ask. */
const EVERY_MS = DAY_MS - 60 * 60_000;

export interface OldMovie {
    clipId: string;
    path: string;
    bytes: number;
    /** "dropped" or "out". */
    stage: "dropped" | "out";
}

/** The clips that a full video plays, or null when one video cannot be read: then nothing is known to be free. */
function usedByVideos(): Set<string> | null {
    const used = new Set<string>();

    for (const row of compilationRows()) {
        if (!row.ok) {
            logger.warn({ path: row.path, why: row.why }, "[clips] a video cannot be read, so no old movie is removed");
            return null;
        }

        for (const entry of row.value.entries) {
            used.add(entry.clipId);
        }
    }

    return used;
}

/** Since when the clip is done with its movie: dropped, or out, with no post that still needs it. */
function doneSince(clip: Clip, posts: readonly PostRecord[]): { stage: OldMovie["stage"]; at: number } | null {
    if (posts.some((post) => post.state !== "published" && post.state !== "failed")) {
        return null;
    }

    const decision = decisionOf(clip);
    const stage = stageOf(decision, posts);

    if (stage === "dropped" && decision) {
        return { stage, at: Date.parse(decision.at) };
    }

    if (stage === "out") {
        const times = posts.flatMap((post) =>
            post.state === "published" ? [Date.parse(post.out?.at ?? post.updatedAt)] : []
        );
        return { stage, at: Math.max(...times) };
    }

    return null;
}

/** The movie of the clip when it is a file in the clip's own folder; a file that a person keeps elsewhere is his. */
function ownMovie(clip: Clip): number | null {
    if (resolve(dirname(clip.movie)) !== resolve(clipDir(clip.id))) {
        return null;
    }

    const stats = lstatSync(clip.movie, { throwIfNoEntry: false });
    return stats?.isFile() ? stats.size : null;
}

/** What the clean-up would remove now, whether it is switched on or not. It reads only. */
export function oldMovies({ dropDays, outDays }: Pick<Auto, "dropDays" | "outDays">, now = new Date()): OldMovie[] {
    const used = usedByVideos();

    if (used === null) {
        return [];
    }

    const posts = Map.groupBy(postRows(), (row) => (row.ok ? row.value.clipId : dirname(dirname(row.path))));

    return listClips().flatMap((clip) => {
        const rows = posts.get(clip.id) ?? [];

        if (
            used.has(clip.id) ||
            clip.origin?.kind === "compilation" ||
            // A post that cannot be read may wait for this movie.
            posts.has(clipDir(clip.id))
        ) {
            return [];
        }

        const done = doneSince(
            clip,
            rows.flatMap((row) => (row.ok ? [row.value] : []))
        );
        const days = done?.stage === "out" ? outDays : dropDays;

        if (!done || !(now.getTime() - done.at >= days * DAY_MS)) {
            return [];
        }

        const bytes = ownMovie(clip);

        if (bytes === null || !canLoadLater(clip, now)) {
            return [];
        }

        return [{ clipId: clip.id, path: clip.movie, bytes, stage: done.stage }];
    });
}

/**
 * Removes the old movies when the person switched that on, once a day, and not while "Stop all" holds the work. A movie
 * goes only after its site said now that it still has the recording. The edit, the words, the card and the finished
 * export of each clip stay. Answers the clips whose movie went.
 */
export async function removeOldMovies({
    now = new Date(),
    trash = toTrash,
    ask = siteStillHas,
    signal,
}: {
    now?: Date;
    trash?: (paths: readonly string[], rule: string) => unknown;
    ask?: typeof siteStillHas;
    signal?: AbortSignal;
} = {}): Promise<string[]> {
    const before = await readAuto();

    if (!before.cleanMovies || before.paused) {
        return [];
    }

    let isDue = false;
    // One locked step, so that the clock and the service never both take the same day.
    const auto = await changeAuto((saved) => {
        isDue =
            saved.cleanMovies &&
            !saved.paused &&
            (!saved.cleanedAt || now.getTime() - Date.parse(saved.cleanedAt) >= EVERY_MS);
        return isDue ? { cleanedAt: now.toISOString() } : {};
    });

    if (!isDue) {
        return [];
    }

    const gone: string[] = [];

    for (const movie of oldMovies(auto, now)) {
        if (!(await ask(readClip(movie.clipId), { now, signal }))) {
            logger.info(
                { clip: movie.clipId },
                "[clips] an old movie stays: its site did not say that it has it still"
            );
            continue;
        }

        // The answer takes a while, and he can switch it off, keep the clip or plan a post meanwhile.
        const latest = await readAuto();

        if (!latest.cleanMovies || latest.paused) {
            break;
        }

        if (!oldMovies(latest, now).some(({ clipId }) => clipId === movie.clipId)) {
            continue;
        }

        try {
            trash([movie.path], "clips-old-movie");
        } catch (error) {
            logger.warn({ error, clip: movie.clipId }, "[clips] an old movie could not be removed; it stays");
            continue;
        }

        gone.push(movie.clipId);
        logger.info(
            { clip: movie.clipId, stage: movie.stage, bytes: movie.bytes, path: movie.path },
            "[clips] removed an old movie; it can be loaded again"
        );
    }

    return gone;
}
