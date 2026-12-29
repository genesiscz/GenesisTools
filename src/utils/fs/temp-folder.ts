import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Follows the links of the part of the path that exists, so `/tmp/x` and `/private/tmp/x` are one place. */
function canonical(path: string): string {
    const missing: string[] = [];
    let current = resolve(path);

    for (;;) {
        try {
            return join(realpathSync(current), ...missing);
        } catch {
            const parent = dirname(current);

            if (parent === current) {
                return resolve(path);
            }

            missing.unshift(basename(current));
            current = parent;
        }
    }
}

/**
 * Whether `path` lies in a folder for temporary files: this process's own (`TMPDIR`), `/tmp`, or the per-user folder of
 * macOS. A tool home there is a sandbox that somebody deletes soon, so nothing that outlives the caller belongs into it.
 */
export function isInTemporaryFolder(path: string): boolean {
    const target = canonical(path);

    return [tmpdir(), "/tmp", "/var/folders"].some((folder) => {
        const inside = relative(canonical(folder), target);
        return inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
    });
}
