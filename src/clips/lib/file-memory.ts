import { statSync } from "node:fs";

/**
 * What was made from a file, until that file changes. For pages that ask again and again; nothing is written. Null: there
 * is no file.
 */
export function fileMemory<T>(most: number): (path: string, make: () => T, also?: readonly string[]) => T | null {
    const known = new Map<string, { stamp: string; value: T }>();
    const stampOf = (path: string) => {
        const file = statSync(path, { throwIfNoEntry: false });
        // A copy can keep the size and the time of the file that it replaces, so the file itself is named too.
        return file ? `${file.ino}:${file.size}:${file.mtimeMs}:${file.ctimeMs}` : null;
    };
    return (path, make, also = []) => {
        const own = stampOf(path);

        if (own === null) {
            return null;
        }

        const stamp = [own, ...also.map(stampOf)].join(" ");
        const saved = known.get(path);

        if (saved?.stamp === stamp) {
            return saved.value;
        }

        const value = make();

        if (known.size >= most) {
            known.clear();
        }

        known.set(path, { stamp, value });
        return value;
    };
}
