import { z } from "zod";
import { fetchSourceJson, readSource, SourceError } from "./source";
import type { ChatCommand, FailedSource } from "./types";

type BotReader = (name: string, signal?: AbortSignal) => Promise<Array<Omit<ChatCommand, "bot">>>;

const time = z.string().nullish();

/** The chat bots with a public command list. Each finds a channel by its name, a Kick channel by the same name too. */
const CHAT_BOTS: Record<string, BotReader> = {
    StreamElements: async (name, signal) => {
        const { _id: id } = await fetchSourceJson({
            url: `https://api.streamelements.com/kappa/v2/channels/${encodeURIComponent(name)}`,
            schema: z.object({ _id: z.string() }),
            signal,
        });
        const url = `https://api.streamelements.com/kappa/v2/bot/commands/${encodeURIComponent(id)}/public`;
        const rows = await fetchSourceJson({
            url,
            schema: z.array(
                z.object({
                    command: z.string(),
                    reply: z.string().nullish(),
                    enabled: z.boolean().nullish(),
                    updatedAt: time,
                })
            ),
            signal,
        });
        return rows
            .filter((row) => row.enabled !== false)
            .map((row) => ({
                command: `!${row.command}`,
                reply: row.reply ?? "",
                url,
                updatedAt: row.updatedAt ?? null,
            }));
    },
    Nightbot: async (name, signal) => {
        const { channel } = await fetchSourceJson({
            url: `https://api.nightbot.tv/1/channels/t/${encodeURIComponent(name)}`,
            schema: z.object({ channel: z.object({ _id: z.string() }) }),
            signal,
        });
        const { commands } = await fetchSourceJson({
            url: "https://api.nightbot.tv/1/commands",
            headers: { "nightbot-channel": channel._id },
            schema: z.object({
                commands: z.array(z.object({ name: z.string(), message: z.string().nullish(), updatedAt: time })),
            }),
            signal,
        });
        return commands.map((row) => ({
            command: row.name,
            reply: row.message ?? "",
            url: `https://nightbot.tv/t/${encodeURIComponent(name)}/commands`,
            updatedAt: row.updatedAt ?? null,
        }));
    },
    Fossabot: async (name, signal) => {
        const root = "https://fossabot.com/api/v2/cached/channels";
        const found = await fetchSourceJson({
            url: `${root}/by-slug/${encodeURIComponent(name)}`,
            schema: z.union([
                z.object({ channel: z.object({ id: z.string() }) }).transform(({ channel }) => channel.id),
                z.object({ id: z.string() }).transform(({ id }) => id),
            ]),
            signal,
        });
        const url = `${root}/${encodeURIComponent(found)}/commands`;
        const { commands } = await fetchSourceJson({
            url,
            schema: z.object({
                commands: z.array(
                    z.object({
                        name: z.string(),
                        response: z.string().nullish(),
                        enabled: z.boolean().nullish(),
                        updated_at: time,
                    })
                ),
            }),
            signal,
        });
        return commands
            .filter((row) => row.enabled !== false)
            .map((row) => ({
                command: row.name,
                reply: row.response ?? "",
                url,
                updatedAt: row.updated_at ?? null,
            }));
    },
};

/** Every bot's public commands for the channel. A bot that does not know the name answers 404 and adds nothing. */
export async function readChatCommands({
    name,
    failed,
    signal,
}: {
    name: string;
    failed: FailedSource[];
    signal?: AbortSignal;
}): Promise<ChatCommand[]> {
    const lists = await Promise.all(
        Object.entries(CHAT_BOTS).map(([bot, read]) =>
            readSource({
                failed,
                source: `${bot} commands`,
                fallback: [],
                signal,
                read: async () => {
                    try {
                        return (await read(name, signal)).map((row) => ({ bot, ...row }));
                    } catch (error) {
                        if (error instanceof SourceError && error.status === 404) {
                            return [];
                        }

                        throw error;
                    }
                },
            })
        )
    );
    return lists.flat();
}
