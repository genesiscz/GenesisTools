/**
 * Personal Telegram: what somebody asks the owner in a chat that he named, and what he promises there. It reads the local
 * history of `tools telegram` and brings only the named chats up to date, and only for a run in which a model reads.
 * Personal: no quote of a message stands in an item. Nothing is sent, and there is no link to a chat, because an item takes
 * a web address only.
 */
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { errorMessage } from "@genesiscz/utils/error-message";
import { logger } from "@genesiscz/utils/logger";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { type ChatReader, chatFindings, chatIds, chatPage, PRIVATE_CHAT_TASK, scopedChats } from "../chats";

const SIGN_IN = toolCommand("telegram", "login");
/** A run reads several pages, and one sync of a chat serves them all. */
const SYNC_KEPT_MS = 5 * 60_000;

export interface TelegramDeps {
    /** False: the tool has no saved session. */
    signedIn(): Promise<boolean>;
    open(): Promise<ChatReader | "none" | "old">;
    /** Downloads what is missing of these chats from the day on. */
    sync(chatIds: readonly string[], from: Date): Promise<"synced" | "signed-out">;
}

/** The Telegram library loads on the first read only: every `tools work` command imports this file. */
const live: TelegramDeps = {
    async signedIn() {
        const { TelegramToolConfig } = await import("@app/telegram/lib/TelegramToolConfig");
        return !!(await new TelegramToolConfig().load())?.session;
    },
    async open() {
        const [{ openTelegram }, { TelegramToolConfig }] = await Promise.all([
            import("./reader"),
            import("@app/telegram/lib/TelegramToolConfig"),
        ]);
        const me = (await new TelegramToolConfig().load())?.me;
        return openTelegram(me ? { me } : {});
    },
    sync: async (chatIds, from) => (await import("./reader")).syncTelegram(chatIds, from),
};

const signedOut: Blocked = {
    kind: "blocked",
    code: "grant-missing",
    reason: "Telegram is not signed in on this Mac.",
    fix: { command: SIGN_IN, sentence: "Sign in, in a terminal." },
};

export function telegramIntegration(deps: Partial<TelegramDeps> = {}): Integration<"telegram"> {
    const { signedIn, open, sync } = { ...live, ...deps };
    const synced = new Map<string, number>();

    const opened = async (): Promise<ChatReader | Blocked> => {
        if (!(await signedIn())) {
            return signedOut;
        }

        const chats = await open();
        return typeof chats === "string"
            ? {
                  kind: "blocked",
                  code: "nothing-to-read",
                  reason:
                      chats === "none"
                          ? "This Mac holds no Telegram history."
                          : "The Telegram history was made by an older build.",
                  fix: {
                      command: toolCommand("telegram", "history", "download"),
                      sentence: "Download the chats that you want read.",
                  },
              }
            : chats;
    };

    /** Syncs the named chats that the history holds; what stops the read, or null. */
    const refresh = async (
        chats: ChatReader,
        { from, ...names }: Parameters<typeof scopedChats>[1] & { from: Date }
    ): Promise<Blocked | null> => {
        const now = Date.now();
        const ids = scopedChats(chats, names)
            .answers.filter(({ id }) => now - (synced.get(id) ?? 0) >= SYNC_KEPT_MS)
            .map(({ id }) => id);

        if (ids.length === 0) {
            return null;
        }

        try {
            if ((await sync(ids, from)) === "signed-out") {
                return signedOut;
            }
        } catch (error) {
            logger.warn({ error }, "[work] Telegram: the named chats were not brought up to date");
            return {
                kind: "blocked",
                code: "no-answer",
                reason: `Telegram did not answer: ${errorMessage(error).slice(0, 200)}`,
                fix: { command: SIGN_IN, sentence: "Check the network; sign in again when it repeats." },
            };
        }

        for (const id of ids) {
            synced.set(id, now);
        }

        return null;
    };

    return defineIntegration({
        id: "telegram",
        label: "Telegram",
        glyph: "chat",
        privacy: "personal",
        settings: z.strictObject({}),
        reads: {
            everyMinutes: 60,
            scopes: "named",
            // The row, and the message that stood there: a restored history gives rows to others.
            cursor: z.strictObject({ row: z.number().int().nonnegative(), mark: z.string().optional() }),
            ai: {
                by: "account",
                does: "reads the chats that you named and writes a title for each task in words of its own",
                task: PRIVATE_CHAT_TASK,
            },
            idsOf: async (ask) => chatIds(await opened(), ask),
            async read({ cursor, from, named, bound, limit, model }) {
                const first = await opened();

                if ("kind" in first) {
                    return first;
                }

                let chats = first;

                try {
                    // A run that only looks, and one with no model, must not go to Telegram.
                    if (model === "reads") {
                        const blocked = await refresh(chats, { named, bound, from });

                        if (blocked !== null) {
                            return blocked;
                        }

                        // The number of rows is taken when the history opens, so the read after a sync opens it again.
                        chats.close();
                        const again = await open();

                        if (typeof again === "string") {
                            throw new Error("The Telegram history went away during the read.");
                        }

                        chats = again;
                    }

                    return chatPage(chats, { cursor, from, named, bound, limit, personal: true, model });
                } finally {
                    chats.close();
                }
            },
            find: (raw) => chatFindings(raw, { quotes: false, link: () => null }),
        },
    });
}
