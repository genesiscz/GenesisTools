import { logger } from "@genesiscz/utils/logger";
import { clipDir } from "../paths";
import { toTrash } from "../trash";
import { clipIdOf } from "./build";
import { partFiles, posterPath } from "./part-files";
import { compilationDir, compilationRows, readCompilation } from "./store";
import { type Compilation, QUALITIES } from "./types";

/** How long what a build made stays on the disk. */

const DAY_MS = 86_400_000;
/** After so long without a build or an export every part goes. A later change renders all of them again. */
export const PARTS_STAY_DAYS = 14;
/** A part that no clip of the video plays any more stays for an Undo of the same day. */
const UNUSED_STAY_DAYS = 1;

/** Deletes a video with its parts, its movies and the clip that it was. The clips in it stay as they are. */
export function forgetCompilation(id: string): void {
    readCompilation(id);
    toTrash([compilationDir(id), clipDir(clipIdOf(id))], "clips-compilation");
}

function oldParts({ id, built }: Compilation, now: number): string[] {
    const played = new Set(QUALITIES.flatMap((quality) => built[quality]?.parts.map(({ key }) => key) ?? []));
    return QUALITIES.flatMap((quality) => {
        const files = partFiles(id, quality);
        const newest = Math.max(0, ...files.map(({ usedAt }) => usedAt));
        const isOver = now - newest > PARTS_STAY_DAYS * DAY_MS;
        return files
            .filter(({ key, usedAt }) => isOver || (!played.has(key) && now - usedAt > UNUSED_STAY_DAYS * DAY_MS))
            .flatMap(({ key, path }) => [path, `${path}.json`, posterPath(id, quality, key)]);
    });
}

/** Takes away the parts whose time is over, of every video. The joined movies, the plan and every edit stay. */
export function clearOldParts(now = Date.now()): void {
    const paths = compilationRows().flatMap((row) => (row.ok ? oldParts(row.value, now) : []));

    try {
        toTrash(paths, "clips-compilation-parts");
    } catch (error) {
        logger.warn({ error, count: paths.length }, "[clips] old parts of a video could not be taken away; they stay");
    }
}
