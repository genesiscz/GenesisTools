import { constants, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Runs `fn` with the path of a private index file inside a folder created exclusively under `dir`, and removes the
 * folder afterwards. `seed`, when it exists, is copied in first (never through a symlink: the copy is exclusive).
 */
export function withTempIndex<T>(dir: string, fn: (index: string) => T, seed?: string): T {
    const scratch = mkdtempSync(join(dir, "index-"));
    const index = join(scratch, "index");

    try {
        if (seed && existsSync(seed)) {
            copyFileSync(seed, index, constants.COPYFILE_EXCL);
        }

        return fn(index);
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
