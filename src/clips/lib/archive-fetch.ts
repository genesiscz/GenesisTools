import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { dayOf, saveEntry } from "./archive";
import { parseJson3 } from "./captions";
import { clipsDir } from "./paths";

/** YouTube stopped answering: stop the whole run, what was saved stays. */
export class ArchiveRefused extends Error {}

const REFUSAL = /confirm you.?re not a (ro)?bot|HTTP Error 429|Too Many Requests|Sign in to confirm(?! your age)/i;

const metaSchema = z.object({
    id: z.string(),
    title: z.string().nullish(),
    upload_date: z.string().nullish(),
});

/** Turns yt-dlp's refusal into one clear error; any other failure stays as it was. */
export function refusalOf(error: unknown): ArchiveRefused | null {
    const message = error instanceof Error ? error.message : String(error);

    if (!REFUSAL.test(message)) {
        return null;
    }

    return new ArchiveRefused(
        "YouTube asks for a sign-in or slows us down. The run stops here; wait a few hours and run it again. No account and no cookies are used."
    );
}

async function ytdlp(dir: string, url: string, flags: string[], signal?: AbortSignal): Promise<string> {
    try {
        return await runVideoCommand({
            command: [
                "yt-dlp",
                "--no-warnings",
                "--no-playlist",
                "--skip-download",
                "--no-simulate",
                "--ignore-no-formats-error",
                "--sub-format",
                "json3",
                "-o",
                join(dir, "captions"),
                "--print",
                "%(.{id,title,upload_date})j",
                ...flags,
                url,
            ],
            signal,
        });
    } catch (error) {
        throw refusalOf(error) ?? error;
    }
}

const trackIn = (dir: string) => readdirSync(dir).find((name) => name.endsWith(".json3"));

/**
 * The captions and the upload day of one video, saved in the archive. False when it has no captions. One request for
 * the automatic track; the uploader's own subtitles only when there is none, so no translated track is taken.
 */
export async function archiveVideo({
    streamer,
    url,
    signal,
}: {
    streamer: string;
    url: string;
    signal?: AbortSignal;
}): Promise<boolean> {
    const dir = clipsDir("archive", ".work", String(process.pid));
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });

    try {
        let stdout = await ytdlp(dir, url, ["--write-auto-subs", "--sub-langs", ".*-orig"], signal);

        if (!trackIn(dir)) {
            stdout = await ytdlp(dir, url, ["--write-subs", "--sub-langs", "cs,sk,en"], signal);
        }

        const track = trackIn(dir);

        if (!track) {
            return false;
        }

        const meta = metaSchema.parse(SafeJSON.parse(stdout.trim().split("\n")[0], { strict: true }));
        const lines = parseJson3(readFileSync(join(dir, track), "utf8"));
        const day = /^(\d{4})(\d{2})(\d{2})$/.exec(meta.upload_date ?? "");
        saveEntry({
            version: 1,
            id: `youtube-${meta.id}`,
            streamer: streamer.toLowerCase(),
            url: `https://www.youtube.com/watch?v=${meta.id}`,
            title: meta.title ?? null,
            date: day ? dayOf(new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]))) : null,
            dateOf: day ? "upload" : null,
            language: track.split(".").at(-2)?.replace("-orig", "") ?? null,
            segments: lines.map((line) => ({ start: line.startSec, end: line.endSec, text: line.text })),
        });
        return true;
    } finally {
        if (existsSync(dir)) {
            rmSync(dir, { recursive: true, force: true });
        }
    }
}
