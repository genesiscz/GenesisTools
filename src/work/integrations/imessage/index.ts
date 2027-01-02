/**
 * iMessage and SMS: what somebody asks the owner in a chat that he named, and what he promises there. Personal: only the
 * named chats are opened, only while a model reads, and no quote of a message stands in an item. Nothing is written to
 * Messages, and there is no link to a chat, because an item takes a web address only.
 */
import { macosPermissionsCommand } from "@genesiscz/utils/genesis-tools/tools/system";
import { MacDatabaseError } from "@genesiscz/utils/macos/MacDatabase";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { type ChatReader, chatFindings, chatIds, chatPage, PRIVATE_CHAT_TASK } from "../chats";

/** The Messages database loads on the first read only: every `tools work` command imports this file. */
const openHere = async () => {
    refuseHostEffectInTest("the owner's own messages", "Give imessageIntegration an open of your own in tests.");
    return (await import("./reader")).openImessage();
};

export function imessageIntegration(open: () => Promise<ChatReader> = openHere): Integration<"imessage"> {
    const opened = async (): Promise<ChatReader | Blocked> => {
        try {
            return await open();
        } catch (error) {
            if (!(error instanceof MacDatabaseError)) {
                throw error;
            }

            // macOS answers "there is no such file" to a process without the grant too.
            return {
                kind: "blocked",
                code: "grant-missing",
                reason:
                    error.code === "no-access"
                        ? "macOS does not let this process read Messages."
                        : "Messages has no database on this Mac, or this process may not see it.",
                fix: { command: macosPermissionsCommand(), sentence: "Give GenesisTools Full Disk Access." },
            };
        }
    };

    return defineIntegration({
        id: "imessage",
        label: "iMessage",
        glyph: "chat",
        privacy: "personal",
        settings: z.strictObject({}),
        reads: {
            everyMinutes: 60,
            scopes: "named",
            // The row, and the message that stood there: a Mac that got another database back gives rows to others.
            cursor: z.strictObject({ row: z.number().int().nonnegative(), mark: z.string().optional() }),
            ai: {
                by: "account",
                does: "reads the chats that you named and writes a title for each task in words of its own",
                task: PRIVATE_CHAT_TASK,
            },
            idsOf: async (ask) => chatIds(await opened(), ask),
            async read({ cursor, from, named, bound, limit, model }) {
                const messages = await opened();

                if ("kind" in messages) {
                    return messages;
                }

                try {
                    return chatPage(messages, { cursor, from, named, bound, limit, personal: true, model });
                } finally {
                    messages.close();
                }
            },
            find: (raw) => chatFindings(raw, { quotes: false, link: () => null, idOf: ({ id }) => id }),
        },
    });
}
