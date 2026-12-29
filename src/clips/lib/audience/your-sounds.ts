import { copyFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { clipsDir } from "../paths";

/** The sounds that a person chose for hidden words. Each one is copied, so a clip still has it when his file is gone. */
const FOLDER = "yours";
const MOST_LETTERS = 80;

export const yourSoundPath = (name: string): string => join(clipsDir("sounds"), FOLDER, name);

/** Keeps a sound and answers its name here. The same name again is the new sound. */
export function keepYourSound(path: string): string {
    if (dirname(path) === dirname(yourSoundPath("any"))) {
        return basename(path);
    }

    if (!existsSync(path)) {
        throw new Error("This sound is not on this Mac any more");
    }

    const ending = extname(path).toLowerCase();
    const name = basename(path, extname(path))
        .replace(/[^\p{L}\p{N}_ -]+/gu, "")
        .trim()
        .slice(0, MOST_LETTERS);
    const kept = `${name || "sound"}${ending}`;
    mkdirSync(dirname(yourSoundPath(kept)), { recursive: true });
    copyFileSync(path, yourSoundPath(kept));
    // A copy can carry the time of the original, and what was cut from the sound before has to count as older.
    const now = new Date();
    utimesSync(yourSoundPath(kept), now, now);
    return kept;
}
