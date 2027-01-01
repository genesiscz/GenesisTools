import { logger } from "@genesiscz/utils/logger";
import type { ChatRecording, ChatSource, ChatSourceId } from "../types";
import { chatterinoSource } from "./chatterino";
import { fileChatSource } from "./file";
import { kickLiveSource } from "./kick-live";
import { kickReplaySource } from "./kick-replay";
import { twitchLiveSource } from "./twitch-live";
import { twitchLogSource } from "./twitch-log";
import { twitchReplaySource } from "./twitch-replay";

/** Every way to get a recording's chat. Adding one is a file beside this one, its id in `types.ts` and a row here. */
export const CHAT_SOURCES: Record<ChatSourceId, ChatSource> = {
    file: fileChatSource,
    chatterino: chatterinoSource(),
    "twitch-log": twitchLogSource,
    "twitch-replay": twitchReplaySource,
    "kick-replay": kickReplaySource,
    "twitch-live": twitchLiveSource,
    "kick-live": kickLiveSource,
};

export interface PickedChatSource {
    source: ChatSource;
    /** Why it was taken. */
    why: string;
    /** The faster ones that were asked first, and why each cannot. */
    refused: Array<{ id: ChatSourceId; why: string }>;
}

/**
 * The fastest source that can give this chat, or the one a person named. A source whose own check fails counts as
 * unable, so the next one is asked.
 */
export async function pickChatSource(
    recording: ChatRecording,
    {
        prefer,
        signal,
        sources = Object.values(CHAT_SOURCES),
    }: {
        prefer?: ChatSourceId;
        signal?: AbortSignal;
        sources?: readonly ChatSource[];
    } = {}
): Promise<PickedChatSource> {
    const asked = prefer
        ? sources.filter((source) => source.id === prefer)
        : [...sources].sort((a, b) => b.speed - a.speed);
    const refused: PickedChatSource["refused"] = [];

    for (const source of asked) {
        let ability: { ok: boolean; why: string };

        try {
            ability = await source.can(recording, signal);
        } catch (error) {
            signal?.throwIfAborted();
            logger.warn({ error, source: source.id }, "[video] a chat source cannot be asked");
            ability = { ok: false, why: error instanceof Error ? error.message : String(error) };
        }

        if (ability.ok) {
            logger.info({ vod: recording.vod.id, source: source.id, why: ability.why, refused }, "[video] chat source");
            return { source, why: ability.why, refused };
        }

        refused.push({ id: source.id, why: ability.why });
    }

    const reasons = refused.map(({ id, why }) => `${id}: ${why}`).join("; ");
    throw new Error(
        prefer ? `Chat source ${prefer} cannot read this recording: ${reasons}` : `No source has this chat. ${reasons}`
    );
}
