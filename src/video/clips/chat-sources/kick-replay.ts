import { z } from "zod";
import { getKickJson, kickChannelId, kickTimeSchema, pacedKickRequest, WEB_ROOT } from "../../kick/api";
import type { ChatEmote, ChatMessage, ChatRecording, ChatSource } from "../types";
import { kickOrigin } from "./kick-origin";
import { perRecording } from "./per-recording";

const EMOTE = /\[emote:(\d+):([^\]]*)\]/g;

const messageSchema = z.object({
    id: z.string(),
    content: z.string(),
    type: z.string(),
    sender: z.object({ id: z.number(), username: z.string() }).nullish(),
    created_at: kickTimeSchema,
});
export type KickChatRow = z.infer<typeof messageSchema>;
export const kickMessageSchema = messageSchema;

const historySchema = z.object({
    data: z.object({ messages: z.array(messageSchema), cursor: z.union([z.string(), z.number()]).nullish() }),
});

/** `[emote:37226:KEKW]` as `KEKW`, with the emote named beside the text. */
export function readKickEmotes(content: string): { text: string; emotes: ChatEmote[] } {
    const emotes: ChatEmote[] = [];
    const text = content.replace(EMOTE, (_match, id: string, name: string) => {
        emotes.push({ id, name });
        return name;
    });
    return { text, emotes };
}

export function kickChatMessage(raw: KickChatRow, origin: number): ChatMessage {
    return {
        id: raw.id,
        offsetSec: Math.round(Date.parse(raw.created_at) - origin) / 1000,
        sentAt: raw.created_at,
        type: raw.type,
        user: raw.sender ? { id: String(raw.sender.id), name: raw.sender.username } : null,
        ...readKickEmotes(raw.content),
    };
}

const setup = perRecording(async (recording: ChatRecording, signal) => ({
    channelId: await kickChannelId(recording.vod.channel, signal),
    origin: await kickOrigin(recording.vod, signal),
}));

/**
 * Kick's history route gives the messages before a cursor, which is a time in microseconds: about 25 of them, newest
 * first, and the cursor of the next older page. So a request costs the same for a busy and a quiet stretch, where the
 * 5 s slots of `start_time` cost a request each (measured 2026-12-28: one stretch of a large channel's chat has 3 messages
 * in a slot and 25 in a cursor page). The firewall lets an address send about one request a second.
 */
export const kickReplaySource: ChatSource = {
    id: "kick-replay",
    title: "Kick chat replay",
    kind: "replay",
    version: 1,
    speed: 20,
    stretchSec: 600,
    jobs: 2,
    async can({ vod }) {
        if (vod.provider !== "kick") {
            return { ok: false, why: "It is not a Kick recording" };
        }

        return vod.live
            ? { ok: false, why: "The stream still runs" }
            : { ok: true, why: "Kick keeps the chat of this recording" };
    },
    async read({ recording, fromSec, toSec, signal }) {
        const { channelId, origin } = await setup(recording, signal);
        const from = origin + fromSec * 1000;
        const to = origin + toSec * 1000;
        const messages = new Map<string, ChatMessage>();
        let cursor = Math.ceil(to * 1000);

        for (;;) {
            await pacedKickRequest(signal);
            const { data } = await getKickJson({
                url: `${WEB_ROOT}/chat/${channelId}/history?cursor=${cursor}`,
                schema: historySchema,
                signal,
            });

            for (const raw of data.messages) {
                const at = Date.parse(raw.created_at);

                if (at >= from && at < to) {
                    messages.set(raw.id, kickChatMessage(raw, origin));
                }
            }

            const next = data.cursor === null || data.cursor === undefined ? null : Number(data.cursor);

            if (next === null || !(next < cursor) || next / 1000 < from) {
                break;
            }

            cursor = next;
        }

        return [...messages.values()].sort((a, b) => a.offsetSec - b.offsetSec);
    },
};
