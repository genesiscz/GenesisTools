import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { EditProject } from "@genesiscz/utils/recording-editor/project";
import { z } from "zod";
import { ownSwears } from "./audience/own-swears";
import { type Clip, listClips, movieGone } from "./clip";
import { clipFormat } from "./clip-format";
import type { ProposeInput } from "./director";
import { editMusic } from "./edit-music";
import { readOwnStyles } from "./own-styles";
import { readPair } from "./pair";
import { readProfile } from "./profiles";
import { readTold } from "./reader/told";
import { cleanChat, profilesDir } from "./settings";
import { readStreamerMemory } from "./streamer-memory";
import { foldChat } from "./words";

export { CLIP_FORMAT, clipFormat } from "./clip-format";

/** `tools video … download-chat` saves the author with an id; the name alone is what a hand-made file has. */
const chatLineSchema = z.object({
    user: z.union([z.string(), z.object({ name: z.string() }).transform((user) => user.name)]),
});

/** The movie of a clip id or of a path. */
export function movieOf(value: string): string {
    const clip = listClips().find((item) => item.id === value);
    const movie = clip ? clip.movie : resolve(value);

    if (!existsSync(movie)) {
        const gone = clip && movieGone(clip);
        throw new Error(gone ? `${gone} It was at ${clip.movie}` : `No clip or movie ${value}`);
    }

    return movie;
}

/** Everybody who wrote in the chat of the recording, folded the way a message is compared. */
export function viewersOf(chat: string | null): Set<string> {
    const viewers = new Set<string>();

    if (!chat || !existsSync(chat)) {
        return viewers;
    }

    for (const line of readFileSync(chat, "utf8").split("\n")) {
        if (!line.trim()) {
            continue;
        }

        try {
            const row = chatLineSchema.safeParse(SafeJSON.parse(line, { strict: true }));

            if (row.success) {
                viewers.add(foldChat(row.data.user));
            }
        } catch (error) {
            logger.debug({ error, chat }, "[clips] a chat line is not JSON");
        }
    }

    return viewers;
}

/** A clip without captions does not know what is spoken in it. His other clips do. */
function languageOf(streamer: string | null): string | null {
    const known = streamer ? listClips().filter((clip) => clip.streamer === streamer && clip.language) : [];
    return known[0]?.language ?? null;
}

/** The name of the streamer's programme for clips. It is the only yes that the tool can read by itself. */
async function permissionOf(clip: Clip | null): Promise<string | null> {
    const dir = clip?.streamer ? await profilesDir() : null;

    try {
        return dir && clip?.streamer ? (readProfile(dir, clip.streamer)?.program ?? null) : null;
    } catch (error) {
        logger.warn(
            { error, streamer: clip?.streamer },
            "[clips] the streamer's profile cannot be read, so nothing is allowed"
        );
        return null;
    }
}

/** What an effect may know about a clip beside the facts of its scan. */
export async function contextOf(movie: string, clip: Clip | null, edit: EditProject): Promise<ProposeInput["context"]> {
    return {
        clip,
        streamer: clip?.streamer ? readStreamerMemory(clip.streamer) : null,
        language: clip ? (clip.language ?? languageOf(clip.streamer)) : null,
        source: { width: edit.source.width, height: edit.source.height },
        canvas: clipFormat(edit).full,
        format: clipFormat(edit).id,
        kept: edit.clips
            // A replay plays a part once more. It cuts nothing.
            .filter(
                (part, index, all) =>
                    !all.slice(0, index).some((early) => early.fromUs <= part.fromUs && early.toUs >= part.toUs)
            )
            .map((part) => ({ fromSec: part.fromUs / 1e6, toSec: part.toUs / 1e6 })),
        editorCaptions: edit.captions?.show ?? false,
        viewers: viewersOf(clip?.source.chat ?? null),
        told: readTold(movie),
        pair: readPair(movie),
        music: editMusic(movie, edit),
        muted: (edit.audio.lanes ?? [])
            .filter((lane) => lane.source === "movie")
            .flatMap((lane) => (lane.mutedRanges ?? []).map((part) => ({ ...part, id: `${lane.id}/${part.id}` })))
            .map((part) => ({ id: part.id, fromSec: part.startUs / 1e6, toSec: part.endUs / 1e6 })),
        swears: ownSwears(clip?.streamer ?? null),
        permission: await permissionOf(clip),
        cleanChat: await cleanChat(),
        ownStyles: readOwnStyles(),
        risks: await risksOf(clip?.streamer ?? null),
    };
}

async function risksOf(streamer: string | null): Promise<string[]> {
    const dir = streamer ? await profilesDir() : null;

    if (!dir || !streamer) {
        return [];
    }

    try {
        return readProfile(dir, streamer)?.risks ?? [];
    } catch (error) {
        logger.warn({ error, streamer }, "[clips] the streamer profile could not be read; its risks are unknown");
        return [];
    }
}
