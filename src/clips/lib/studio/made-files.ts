import { existsSync, statSync } from "node:fs";
import { sha256File } from "@genesiscz/utils/fs/disk-usage";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { changeJsonFile, readJsonFile } from "../json-file";
import { studioDir, videoIds } from "./store";
import { type UsedVoice, usedVoiceSchema } from "./types";

/**
 * Every movie that was made from a video, by its content: the movie of each build, and each export of it. What is posted is
 * a file, and the last build can be another one. So a file is asked where it comes from, and never the video.
 *
 * File: clips/studio/<id>/made.json
 */
export const partSchema = z.object({ what: z.string(), sha: z.string() });
export type Part = z.infer<typeof partSchema>;

export const madeFileSchema = z.object({
    /** Of its bytes, so a copy under another name is the same file. */
    sha: z.string(),
    is: z.enum(["movie", "export"]),
    /** The key of the build whose movie it is, or that it was exported from. */
    build: z.string(),
    /** The voices that are heard in it. */
    voices: z.array(usedVoiceSchema),
    /** Somebody changed the edit, so it can show and say more than the script that a person said yes to. */
    edited: z.boolean().default(true),
    /** What is in it beside the sentences, each by its content: see extras.ts. */
    parts: z.array(partSchema).default([]),
    at: z.string(),
});
export interface MadeFile extends z.infer<typeof madeFileSchema> {
    /** The id of the video. */
    video: string;
    voices: UsedVoice[];
}

const logSchema = z.object({ version: z.literal(1), files: z.array(madeFileSchema) });
const logPath = (videoId: string) => studioDir(videoId, "made.json");

/** Written before the file gets its name, so that a file under its name is always known. */
export function noteMade({ video, ...file }: Omit<MadeFile, "at">): void {
    const row = { ...file, at: new Date().toISOString() };
    changeJsonFile(logPath(video), logSchema, (now) => ({
        version: 1 as const,
        files: [...(now?.files ?? []).filter(({ sha }) => sha !== file.sha), row],
    }));
}

const known = new Map<string, { stamp: string; sha: string }>();
const MOST_KNOWN = 200;

/** The content of a file by its name. A preview asks on each change of the text, so the same file is read once. */
export function contentOf(path: string): string {
    const { ino, size, mtimeMs, ctimeMs } = statSync(path);
    const stamp = [ino, size, mtimeMs, ctimeMs].join(":");
    const saved = known.get(path);

    if (saved?.stamp === stamp) {
        return saved.sha;
    }

    const sha = sha256File(path);

    if (known.size >= MOST_KNOWN) {
        known.clear();
    }

    known.set(path, { stamp, sha });
    return sha;
}

function rowsOf(video: string): MadeFile[] {
    try {
        return (readJsonFile(logPath(video), logSchema)?.files ?? []).map((file) => ({ ...file, video }));
    } catch (error) {
        logger.warn({ error, video }, "[clips] the list of the files of a video does not open");
        return [];
    }
}

/** What this file was made from. Null: it comes from no video, or nobody wrote down that it does. */
export function madeFile(path: string): MadeFile | null {
    const rows = videoIds().flatMap(rowsOf);

    if (rows.length === 0 || !existsSync(path)) {
        return null;
    }

    const sha = contentOf(path);
    return rows.find((row) => row.sha === sha) ?? null;
}
