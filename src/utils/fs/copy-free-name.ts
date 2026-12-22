import { constants, copyFileSync } from "node:fs";
import { extname } from "node:path";

/**
 * Copies `source` to `wanted`, or to the first free `<name>-N<ext>` when that name is taken, and returns the path
 * written. The copy refuses a taken name (COPYFILE_EXCL), so an existing file is never replaced, and it works across
 * volumes, where a hard link or a rename would not.
 */
export function copyToFreeName(source: string, wanted: string): string {
    const extension = extname(wanted);
    const stem = wanted.slice(0, wanted.length - extension.length);

    for (let index = 1; index < 100; index++) {
        const target = index === 1 ? wanted : `${stem}-${index}${extension}`;

        try {
            copyFileSync(source, target, constants.COPYFILE_EXCL);
            return target;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                throw error;
            }
        }
    }

    throw new Error(`${wanted} and 98 numbered names after it are all taken`);
}
