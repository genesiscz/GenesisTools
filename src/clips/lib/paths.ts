import { join } from "node:path";
import { transcriptCachePath } from "@genesiscz/utils/recording-editor/project";
import { assertTestSafePath } from "@genesiscz/utils/storage/real-home-guard";
import { inThisHome, toolDataDir } from "@genesiscz/utils/storage/root";
import { isTestProcess } from "@genesiscz/utils/test-process";

/**
 * Everything the tool saves is below `~/.genesis-tools/clips/`. The tool also makes folders and movies there itself, past
 * the shared function that writes a file and its guard, so in a test the folder itself refuses to be the real one.
 */
export function clipsDir(...parts: string[]): string {
    const path = toolDataDir("clips", ...parts);

    if (isTestProcess()) {
        assertTestSafePath(path, "work in");
    }

    return path;
}

/** A path below the clips folder is saved as "~clips/clips/<id>/movie.mp4", so a copied or moved home still opens. */
const HOME_MARK = "~clips/";

export function savedPath(path: string): string {
    const root = path.startsWith("/") ? `${clipsDir()}/` : null;
    return root && path.startsWith(root) ? HOME_MARK + path.slice(root.length) : path;
}

/** Reads the new form and the absolute one of older files. */
export function openPath(saved: string): string {
    return saved.startsWith(HOME_MARK) ? clipsDir(saved.slice(HOME_MARK.length)) : inThisHome(saved);
}

/** The same text for one file in every home, for a mark that has to outlive a move. */
export const withoutHome = (path: string): string => savedPath(openPath(path));

export function clipDir(clipId: string): string {
    return clipsDir("clips", clipId);
}

/**
 * The edit of a clip in another shape than its own. Its list and its steps stand beside it, so this path is what a clip's
 * movie is for the clip: the name of everything that belongs to the shape.
 */
export const faceEditPath = (clipId: string, format: string): string =>
    join(clipDir(clipId), "faces", format, "edit.json");

/** Which clip and which shape a path of `faceEditPath` names, or null for a movie. */
export function faceOfPath(path: string): { clipId: string; format: string } | null {
    const [file, format, faces, clipId] = path.split("/").reverse();
    const isFace = file === "edit.json" && faces === "faces" && clipId && format;
    return isFace && faceEditPath(clipId, format) === path ? { clipId, format } : null;
}
export function candidatesPath(vodId: string): string {
    return join(clipsDir("vods", vodId), "candidates.json");
}

/** The facts stand beside the movie, like its transcript. */
export function factsPathFor(movie: string): string {
    return `${movie}.facts.json`;
}

export function proposalsPathFor(movie: string): string {
    return `${movie}.proposals.json`;
}

/** Each step that the tool made in the edit, with its name (clip-state.ts). */
export function stepsPathFor(movie: string): string {
    return `${movie}.steps.json`;
}

export function pairPathFor(movie: string): string {
    return `${movie}.pair.json`;
}

/** Where the recording editor looks for the words of a movie. */
export function transcriptPathFor(movie: string): string {
    return transcriptCachePath(movie);
}

export function streamerPath(slug: string): string {
    return join(clipsDir("streamers"), `${slug}.json`);
}
