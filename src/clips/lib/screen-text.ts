import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recognizeText } from "@genesiscz/utils/macos/ocr";
import { readMediaFacts } from "@genesiscz/utils/video/media-facts";
import { runVideoCommand } from "@genesiscz/utils/video/process";

const FRAMES = 12;

/** The text of up to 12 frames spread over the movie, one string per frame. */
export async function readScreenTexts(movie: string, signal?: AbortSignal): Promise<string[]> {
    const { durationSec } = await readMediaFacts({ input: movie, signal });
    const every = Math.max(0.5, (durationSec ?? FRAMES) / FRAMES);
    const dir = mkdtempSync(join(tmpdir(), "gt-clips-frames-"));

    try {
        await runVideoCommand({
            command: [
                "ffmpeg",
                "-v",
                "error",
                "-nostdin",
                "-i",
                movie,
                "-vf",
                `fps=1/${every}`,
                "-frames:v",
                String(FRAMES),
                join(dir, "f%03d.png"),
            ],
            signal,
        });
        const texts: string[] = [];

        for (const name of readdirSync(dir).sort()) {
            signal?.throwIfAborted();
            const result = await recognizeText(join(dir, name), { languages: ["cs-CZ", "en-US"], timeoutMs: 120_000 });
            texts.push(result.text);
        }

        return texts;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
