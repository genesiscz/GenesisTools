import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CHAT_SOURCES } from "@app/video/clips/chat-sources";
import type { Vod } from "@app/video/clips/types";
import { z } from "zod";
import { changeJsonFile, type ReadRow, readEach, readJsonFile } from "./json-file";
import { clipsDir } from "./paths";
import { personOf } from "./same-person";

/** What read one chat file, and which stretch it holds. A file without a row was loaded before this key and counts as version 1. */
export const chatFileSchema = z.object({
    file: z.string(),
    reader: z.string(),
    version: z.number().int(),
    fromSec: z.number(),
    toSec: z.number(),
});

/** vods/<site>-<id>/recording.json: the only header of a recording, also before anything was found in it. */
export const recordingSchema = z.object({
    version: z.literal(1),
    id: z.string(),
    site: z.string(),
    url: z.string(),
    title: z.string(),
    streamer: z.string().nullable(),
    startedAt: z.string().nullable(),
    durationSec: z.number().nullable(),
    live: z.boolean(),
    /** subscribers: it is listed and never loaded. */
    access: z.enum(["open", "subscribers", "unknown"]),
    /** The categories as the site writes them. They choose the game packs. */
    games: z.array(z.string()).default([]),
    /** The same with when each was on. A site that names no times has each of them for the whole recording. */
    chapters: z.array(z.object({ category: z.string(), fromSec: z.number(), toSec: z.number() })).default([]),
    /** One row for each chat file, because a part of an old reader can lie beside a whole chat of the new one. */
    chat: z.array(chatFileSchema).default([]),
    seenAt: z.string(),
    /** When the site takes it away. sure false: a guess from the usual time of that site. */
    goesAt: z.object({ at: z.string(), sure: z.boolean() }).nullable().default(null),
    goneAt: z.string().nullable().default(null),
});
export type Recording = z.infer<typeof recordingSchema>;
export type ChatFile = z.infer<typeof chatFileSchema>;

const recordingPath = (id: string) => join(clipsDir("vods", id), "recording.json");

export function readRecording(id: string): Recording | undefined {
    const saved = readJsonFile(recordingPath(id), recordingSchema);
    return saved && { ...saved, streamer: personOf(saved.streamer) };
}

/** The header of every recording that the app knows, or why one cannot be read. */
export function recordingRows(): ReadRow<Recording>[] {
    const root = clipsDir("vods");
    const paths = existsSync(root) ? readdirSync(root).map(recordingPath) : [];
    return readEach(paths, (path) => readRecording(basename(dirname(path))));
}

/** What a site or a search says about a recording now. A key that is left out stays as it is. */
export type SeenRecording = Pick<Recording, "id" | "site" | "url" | "title"> &
    Partial<Omit<Recording, "version" | "chat">>;

/** A list that does not say who may watch takes nothing back from a look at the recording itself. */
export const accessOf = (
    seen: Partial<Pick<Recording, "access">>,
    saved: Recording | undefined
): Recording["access"] => (seen.access && seen.access !== "unknown" ? seen.access : (saved?.access ?? "unknown"));

/** Writes the header of a recording that was just seen at its site. */
export function noteRecording(seen: SeenRecording, now = new Date()): Recording {
    return changeJsonFile(recordingPath(seen.id), recordingSchema, (saved) => ({
        version: 1 as const,
        streamer: null,
        startedAt: null,
        durationSec: null,
        live: false,
        ...saved,
        ...seen,
        access: accessOf(seen, saved),
        seenAt: now.toISOString(),
        goneAt: seen.goneAt ?? null,
    }));
}

/** What the clip providers of Twitch and Kick say, as a header. */
export function seenVod(vod: Vod, { id, url, streamer }: Pick<Recording, "id" | "url" | "streamer">): SeenRecording {
    const access = /sub/i.test(vod.access) ? "subscribers" : vod.access === "public" ? "open" : "unknown";
    return {
        id,
        url,
        streamer,
        site: vod.provider,
        title: vod.title,
        startedAt: vod.startedAt || null,
        durationSec: vod.durationSec,
        live: vod.live,
        access,
        ...(vod.expiresAt ? { goesAt: { at: vod.expiresAt, sure: true } } : {}),
    };
}

/** Keeps what a site says about the categories, so that nobody asks it again to name the game of a clip. */
export function noteChapters(id: string, chapters: Recording["chapters"]): void {
    if (readRecording(id)) {
        const games = [...new Set(chapters.map(({ category }) => category))];
        changeJsonFile(recordingPath(id), recordingSchema, (now) => ({ ...(now as Recording), chapters, games }));
    }
}

/** Notes which reader saved a chat file. The header has to be there: the caller has just seen the recording. */
export function noteChatFile(id: string, row: ChatFile): void {
    changeJsonFile(recordingPath(id), recordingSchema, (now) => {
        if (!now) {
            throw new Error(`Nobody has seen the recording ${id} yet`);
        }

        // The half loaded file became this one, so its row goes too.
        const others = now.chat.filter(({ file }) => file !== row.file && file !== `${row.file}.part`);
        return { ...now, chat: [...others, row] };
    });
}

/** What a list or a curve keeps about the chat that it was made from. Absent: version 1 of the replay of its site. */
export const madeFromChat = {
    chatReader: z.string().optional(),
    chatVersion: z.number().int().optional(),
    /** What a person had chosen for moments then (moment-taste.ts). Absent: nobody could choose yet. */
    tasteStamp: z.string().optional(),
};
export interface MadeFromChat {
    chatReader?: string;
    chatVersion?: number;
    tasteStamp?: string;
}

const versionNow = (reader: string): number =>
    Object.values(CHAT_SOURCES).find((source) => source.id === reader)?.version ?? 1;

/** An older version of its reader saved this chat, so it can have holes. */
export function isOldReader(site: string, { chatReader = `${site}-replay`, chatVersion = 1 }: MadeFromChat): boolean {
    return site !== "youtube" && chatVersion < versionNow(chatReader);
}

const readerOf = (id: string, path: string): MadeFromChat => {
    const row = readRecording(id)?.chat.find((item) => item.file === basename(path));
    return row ? { chatReader: row.reader, chatVersion: row.version } : {};
};

/** True for a chat with holes that can still be read again. One of a recording that is gone is all there is. */
export function isStaleChat({ id, site }: { id: string; site: string }, path: string): boolean {
    return existsSync(path) && !readRecording(id)?.goneAt && isOldReader(site, readerOf(id, path));
}

/** The chat that moments and curves are made from now, with what read it; null without one that is good. */
export function goodChat(vod: {
    id: string;
    site: string;
    chat: string | null;
}): ({ path: string } & MadeFromChat) | null {
    const { id, site, chat } = vod;

    if (!chat || !existsSync(chat) || isStaleChat({ id, site }, chat)) {
        return null;
    }

    return { path: chat, chatReader: `${site}-replay`, chatVersion: 1, ...readerOf(id, chat) };
}
