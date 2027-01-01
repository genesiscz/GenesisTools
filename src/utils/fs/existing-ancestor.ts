import { dirname, resolve } from "node:path";
import { isMissingFileError } from "@genesiscz/utils/storage/atomic-file";

/** Retry a filesystem read at the nearest existing ancestor, propagating every error except ENOENT. */
export function readExistingAncestorSync<T>(
    path: string,
    read: (ancestor: string) => T
): { ancestor: string; value: T } {
    let ancestor = resolve(path);

    for (;;) {
        try {
            return { ancestor, value: read(ancestor) };
        } catch (error) {
            const parent = dirname(ancestor);

            if (!isMissingFileError(error) || parent === ancestor) {
                throw error;
            }

            ancestor = parent;
        }
    }
}
