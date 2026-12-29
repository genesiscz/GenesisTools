import { z } from "zod";
import type { ChatEmote, ChatMessage, ChatReader } from "../clips/types";
import { getKickJson, kickChannelId, kickTimeSchema, pacedKickRequest, WEB_ROOT } from "./api";

/** Kick answers the chat in fixed slots: any `start_time` in a slot returns the whole slot (measured 2026-12-27). */
const SLOT_MS = 5000;
const EMOTE = /\[emote:(\d+):([^\]]*)\]/g;

const historySchema = z.object({
    data: z.object({
        messages: z.array(
            z.object({
                id: z.string(),
                content: z.string(),
                type: z.string(),
                sender: z.object({ id: z.number(), username: z.string() }).nullish(),
                created_at: kickTimeSchema,
            })
        ),
    }),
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

/**
 * The chat of a finished stream. `startAt` is the stream time of the VOD's first frame, which offsets count from.
 * Kick's own chat page reads the same route by the channel's id; the chat room's id answers nothing.
 */
export async function openKickChat({
    channel,
    startAt,
    signal: openSignal,
}: {
    channel: string;
    startAt: string;
    signal?: AbortSignal;
}): Promise<ChatReader> {
    const channelId = await kickChannelId(channel, openSignal);
    const origin = Date.parse(startAt);
    return {
        // 12 requests, about 3 s of the request limit.
        stretchSec: 60,
        read: async ({ fromSec, toSec, signal }) => {
            const from = origin + fromSec * 1000;
            const to = origin + toSec * 1000;
            const messages = new Map<string, ChatMessage>();

            for (let slot = Math.floor(from / SLOT_MS) * SLOT_MS; slot < to; slot += SLOT_MS) {
                await pacedKickRequest(signal);
                const params = new URLSearchParams({ start_time: new Date(slot).toISOString() });
                const { data } = await getKickJson({
                    url: `${WEB_ROOT}/chat/${channelId}/history?${params}`,
                    schema: historySchema,
                    signal,
                });

                for (const raw of data.messages) {
                    const at = Date.parse(raw.created_at);

                    if (at >= from && at < to) {
                        messages.set(raw.id, {
                            id: raw.id,
                            offsetSec: Math.round(at - origin) / 1000,
                            sentAt: raw.created_at,
                            type: raw.type,
                            user: raw.sender ? { id: String(raw.sender.id), name: raw.sender.username } : null,
                            ...readKickEmotes(raw.content),
                        });
                    }
                }
            }

            return [...messages.values()].sort((a, b) => a.offsetSec - b.offsetSec);
        },
    };
}
