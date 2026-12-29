import { constants, copyFileSync, existsSync, linkSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { logger } from "@genesiscz/utils/logger";
import { clipDir } from "../paths";
import { contentOf } from "../studio/made-files";
import type { Platform } from "./types";

const { log } = logger.scoped("clips-publish");

export interface HeldFile {
    path: string;
    release(): void;
}

/**
 * The movie that goes out, under a name of its own for as long as it is sent. An export that is made meanwhile takes the
 * old name, and an upload in parts would send some of each. Null: it is not the movie that was looked at any more.
 */
export function holdFile({
    movie,
    sha,
    clipId,
    platform,
}: {
    movie: string;
    /** The content of the movie that the person saw. */
    sha: string;
    clipId: string;
    platform: Platform;
}): HeldFile | null {
    const path = join(clipDir(clipId), "posts", `.${platform}${extname(movie)}`);
    const release = () => {
        if (existsSync(path)) {
            unlinkSync(path);
        }
    };
    mkdirSync(dirname(path), { recursive: true });
    release();

    try {
        linkSync(movie, path);
    } catch (error) {
        log.debug({ error, movie }, "a movie cannot have a second name here, so it is copied");
        copyFileSync(movie, path, constants.COPYFILE_FICLONE);
    }

    // Asked of the held file: what goes out is what he saw, whatever has its name now.
    if (contentOf(path) !== sha) {
        release();
        return null;
    }

    return { path, release };
}
