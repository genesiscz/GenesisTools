import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { fetchKickVod, kickChatroomId, kickPusherUrl } from "../../kick/api";
import { kickOrigin } from "./kick-origin";
import { kickChatMessage, kickMessageSchema, kickReplaySource } from "./kick-replay";
import { liveChatSource } from "./live";
import { openSocket } from "./socket";

const eventSchema = z.object({ event: z.string(), data: z.string().or(z.record(z.string(), z.unknown())).nullish() });

export const kickLiveSource = liveChatSource({
    id: "kick-live",
    title: "Kick live chat",
    provider: "kick",
    fill: kickReplaySource,
    originOf: ({ vod }, signal) => kickOrigin(vod, signal),
    isLive: async ({ vod }, signal) => (await fetchKickVod(vod.id, signal)).vod.live,
    connect: async ({ recording, originMs, onMessage, signal }) => {
        const room = await kickChatroomId(recording.vod.channel, signal);
        return openSocket({
            url: await kickPusherUrl(signal),
            onText: (text, send, joined) => {
                const parsed = eventSchema.safeParse(SafeJSON.parse(text, { strict: true }));

                if (!parsed.success) {
                    return;
                }

                const { event, data } = parsed.data;

                if (event === "pusher:connection_established") {
                    const channel = `chatrooms.${room}.v2`;
                    send(SafeJSON.stringify({ event: "pusher:subscribe", data: { auth: "", channel } }));
                } else if (event === "pusher_internal:subscription_succeeded") {
                    joined();
                } else if (event === "pusher:error") {
                    logger.warn({ data }, "[video] Kick's chat server refused");
                } else if (event === "pusher:ping") {
                    send(SafeJSON.stringify({ event: "pusher:pong", data: {} }));
                } else if (event === "App\\Events\\ChatMessageEvent" && typeof data === "string") {
                    const row = kickMessageSchema.safeParse(SafeJSON.parse(data, { strict: true }));

                    if (row.success) {
                        onMessage(kickChatMessage(row.data, originMs));
                    } else {
                        logger.debug({ issues: row.error.issues.slice(0, 3) }, "[video] a live Kick message not read");
                    }
                }
            },
        });
    },
});
