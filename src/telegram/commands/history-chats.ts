import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatNumber } from "@genesiscz/utils/format";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import { formatTable } from "@genesiscz/utils/table";
import type { Command } from "commander";
import { ALL_DIALOG_KINDS, type DialogKind, listChatTargets, parseDialogKinds } from "../lib/dialogs";
import { TelegramHistoryStore } from "../lib/TelegramHistoryStore";
import { TelegramToolConfig } from "../lib/TelegramToolConfig";
import type { ChatType } from "../lib/types";
import { connectOrFail, fail } from "./history-shared";

interface ChatListRow {
    chatId: string;
    /** The marked id (user id, -chat id, -100channel id); --chat accepts it when two chats share chatId. */
    peerKey: string;
    kind: DialogKind;
    chatType: ChatType;
    title: string;
    username: string | null;
    stored: number;
}

export function registerChatsCommand(history: Command): void {
    history
        .command("chats")
        .description("List chats from Telegram: kind, id, title, @username and the stored message count")
        .option("--dialogs <kinds>", `all, or a comma list of ${ALL_DIALOG_KINDS.join(", ")}`, "all")
        .option("--json", "Print a JSON array instead of a table")
        .action(async (opts: { dialogs: string; json?: boolean }) => {
            let kinds: Set<DialogKind>;

            try {
                kinds = parseDialogKinds(opts.dialogs);
            } catch (err) {
                fail(err instanceof Error ? err.message : String(err));
                return;
            }

            const config = new TelegramToolConfig();

            if (!(await config.load())) {
                fail(`Not configured. Run: ${toolCommand("telegram configure")}`);
                return;
            }

            const client = await connectOrFail(config);

            if (!client) {
                return;
            }

            const store = new TelegramHistoryStore();

            try {
                store.open();
                const targets = await listChatTargets(client, kinds, store);
                const storedCounts = new Map(store.getStats().map((stats) => [stats.chatId, stats.totalMessages]));
                const rows: ChatListRow[] = [];

                for (const target of targets) {
                    // A chat whose bare id is stored for another type keeps that row, so the stored count is not its.
                    const claimed = store.claimChat({
                        chat_id: target.chatId,
                        chat_type: target.chatType,
                        title: target.title,
                        username: target.username,
                    });
                    rows.push({
                        chatId: target.chatId,
                        peerKey: target.peerKey ?? target.chatId,
                        kind: target.kind,
                        chatType: target.chatType,
                        title: target.title,
                        username: target.username,
                        stored: claimed ? (storedCounts.get(target.chatId) ?? 0) : 0,
                    });
                }

                if (opts.json) {
                    out.result(rows);
                    return;
                }

                out.println(
                    formatTable(
                        rows.map((row) => [
                            row.kind,
                            row.peerKey,
                            row.title,
                            row.username ? `@${row.username}` : "",
                            formatNumber(row.stored),
                        ]),
                        ["Kind", "Id", "Title", "Username", "Stored"],
                        { alignRight: [4] }
                    )
                );
                p.log.info(`${rows.length} chat(s)`);
            } finally {
                store.close();
                await client.disconnect();
            }
        });
}
