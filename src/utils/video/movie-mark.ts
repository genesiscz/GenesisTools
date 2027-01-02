import { statSync } from "node:fs";

/** Names the file that lies there now. Null: none. */
export function movieMark(movie: string): string | null {
    const file = statSync(movie, { throwIfNoEntry: false });
    return file ? `${file.size}:${Math.round(file.mtimeMs)}` : null;
}
