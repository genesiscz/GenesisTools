import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import type { Sheet } from "./sheet";

const WIDTH = 640;

/** One picture of the middle of each moment, beside the file. A judge that can see gets the face that belongs to the words. */
export async function withPictures(sheet: Sheet, movie: string, folder: string, signal?: AbortSignal): Promise<Sheet> {
    mkdirSync(join(folder, "pictures"), { recursive: true });
    const moments: Sheet["moments"] = [];

    for (const moment of sheet.moments) {
        const at = (moment.fromSec + moment.toSec) / 2;
        const picture = `pictures/${at.toFixed(2)}.jpg`;
        await runVideoCommand({
            command: [
                "ffmpeg",
                "-v",
                "error",
                "-y",
                "-ss",
                at.toFixed(3),
                "-i",
                movie,
                "-frames:v",
                "1",
                "-vf",
                `scale=${WIDTH}:-2`,
                "-q:v",
                "4",
                join(folder, picture),
            ],
            signal,
            timeoutMs: 30_000,
        });
        moments.push({ ...moment, picture });
    }

    return { ...sheet, moments };
}
