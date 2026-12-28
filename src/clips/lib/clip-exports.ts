import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { projectPathFor } from "@genesiscz/utils/recording-editor/project";
import { type Clip, knownClip } from "./clip";
import { faceEditPath } from "./compilation/face-files";
import { compilationOf, hasCompilation, readCompilation } from "./compilation/store";
import { holesPathFor, holesStamp } from "./movie-holes";
import { clipDir } from "./paths";

/** The finished movies of a clip, the newest first. */
export function exportsOf(clipId: string): string[] {
    const dir = join(clipDir(clipId), "exports");

    if (!existsSync(dir)) {
        return [];
    }

    return readdirSync(dir)
        .filter((name) => name.endsWith(".mp4") && !name.startsWith("."))
        .map((name) => join(dir, name))
        .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
}

const changedAt = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;

/**
 * When something last changed that an export shows: the edit, or the movie, which can be loaded again. An export from
 * before anybody knew the holes of the movie has its sound out of step, so finding them is a change too.
 */
export function lastChangeOf({ movie }: Pick<Clip, "movie">): number {
    const found = holesStamp(movie) ? changedAt(holesPathFor(movie)) : 0;
    return Math.max(changedAt(projectPathFor(movie)), changedAt(movie), found, compilationChangedAt(movie));
}

/** A video of many clips changes with its plan and with each clip in it. 0 for every other movie. */
function compilationChangedAt(movie: string): number {
    const id = compilationOf(movie);

    if (!id || !hasCompilation(id)) {
        return 0;
    }

    const { updatedAt, entries, format } = readCompilation(id);
    const clips = new Set(entries.map(({ clipId }) => clipId));
    const changes = [...clips].flatMap((clipId) => {
        const clip = knownClip(clipId);
        return clip ? [lastChangeOf(clip), changedAt(faceEditPath(clipId, format))] : [];
    });
    return Math.max(Date.parse(updatedAt), ...changes);
}

/** The newest finished movie is not older than the clip, so nothing has to be made again. */
export function hasFreshExport(clip: Pick<Clip, "id" | "movie">): boolean {
    const [newest] = exportsOf(clip.id);
    return newest !== undefined && changedAt(newest) >= lastChangeOf(clip);
}
