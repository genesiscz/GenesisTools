import { randomInt } from "node:crypto";
import { fetchTwitchVod } from "../../twitch/api";
import { parseIrcLine, twitchTagMessage } from "./irc";
import { liveChatSource } from "./live";
import { openSocket } from "./socket";
import { twitchReplaySource } from "./twitch-replay";

const IRC_URL = "wss://irc-ws.chat.twitch.tv:443";

/**
 * Reading Twitch chat needs no account: `justinfan<number>` with any password may join and listen. Time-outs, bans and
 * the server's own lines name no message and are passed over.
 */
export const twitchLiveSource = liveChatSource({
    id: "twitch-live",
    title: "Twitch live chat",
    provider: "twitch",
    fill: twitchReplaySource,
    originOf: async ({ vod }) => Date.parse(vod.startedAt),
    isLive: async ({ vod }, signal) => (await fetchTwitchVod(vod.id, signal)).live,
    connect: ({ recording, originMs, onMessage }) =>
        openSocket({
            url: IRC_URL,
            onOpen: (send) => {
                send("CAP REQ :twitch.tv/tags twitch.tv/commands");
                send("PASS SCHMOOPIIE");
                send(`NICK justinfan${randomInt(10_000, 99_999)}`);
                send(`JOIN #${recording.vod.channel.toLowerCase()}`);
            },
            onText: (text, send, joined) => {
                for (const raw of text.split("\r\n").filter(Boolean)) {
                    const line = parseIrcLine(raw);

                    // 366 ends the list of names that follows a JOIN.
                    if (line.command === "366") {
                        joined();
                    } else if (line.command === "PING") {
                        send(`PONG :${line.trailing ?? "tmi.twitch.tv"}`);
                    } else if (line.command === "PRIVMSG" || line.command === "USERNOTICE") {
                        const sentAtMs = Number(line.tags["tmi-sent-ts"]) || Date.now();
                        const message = twitchTagMessage({
                            tags: line.tags,
                            text: line.trailing ?? "",
                            sentAtMs,
                            originMs,
                        });

                        if (message) {
                            onMessage(message);
                        }
                    }
                }
            },
        }),
});
