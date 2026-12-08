import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Command } from "commander";
import pc from "picocolors";
import { typedPeerOfContact } from "../lib/dialogs";
import { registerHandler } from "../lib/handler";
import { TelegramHistoryStore } from "../lib/TelegramHistoryStore";
import { TelegramMessage } from "../lib/TelegramMessage";
import { TelegramToolConfig } from "../lib/TelegramToolConfig";
import { TGClient } from "../lib/TGClient";
import type { TelegramContactV2 } from "../lib/types";
import { DEFAULTS } from "../lib/types";

async function syncAndLoadHistory(
    client: TGClient,
    store: TelegramHistoryStore,
    contacts: TelegramContactV2[],
    myName: string
): Promise<Map<string, string[]>> {
    const historyMap = new Map<string, string[]>();

    for (const contact of contacts) {
        try {
            // Fetch recent messages from Telegram API and persist to DB
            const fetched = [];

            const peer = await typedPeerOfContact(client, store, contact);

            if (!peer) {
                throw new Error(
                    `the dialog list has no ${contact.chatType} with id ${contact.userId}, so there is no typed peer`
                );
            }

            for await (const rawMsg of client.getMessages(peer, { limit: DEFAULTS.historyFetchLimit })) {
                fetched.push(new TelegramMessage(rawMsg));
            }

            if (fetched.length > 0) {
                const serialized = fetched.map((m) => m.toJSON());
                const inserted = store.insertMessages(store.chatIdOfContact(contact), serialized);

                if (inserted > 0) {
                    logger.info(`  ${pc.cyan(contact.displayName)}: ${inserted} new messages stored`);
                }
            }

            // Read back from DB for context (chronological order, last N)
            const messages = store.queryMessages(store.chatIdOfContact(contact), {
                limit: DEFAULTS.historyFetchLimit,
                includeDeleted: true,
            });
            const lines: string[] = [];

            for (const msg of messages) {
                const content = msg.text || msg.media_desc;

                if (!content) {
                    continue;
                }

                const name = msg.is_outgoing ? myName : contact.displayName;
                lines.push(`${name}: ${content}`);
            }

            historyMap.set(contact.userId, lines);
            logger.info(`  ${pc.cyan(contact.displayName)}: ${lines.length} messages loaded for context`);
        } catch (err) {
            logger.warn(`  ${pc.cyan(contact.displayName)}: failed to sync history: ${err}`);
            historyMap.set(contact.userId, []);
        }
    }

    return historyMap;
}

export function registerListenCommand(program: Command): void {
    program
        .command("listen")
        .description("Start listening for messages from configured contacts")
        .action(async () => {
            const config = new TelegramToolConfig();
            const data = await config.load();

            if (!data?.session) {
                p.log.error(`Not configured. Run: ${toolCommand("telegram configure")}`);
                process.exit(1);
            }

            if (data.contacts.length === 0) {
                p.log.warn(`No contacts configured. Run: ${toolCommand("telegram configure")}`);
                process.exit(1);
            }

            const spinner = p.spinner();
            spinner.start("Connecting to Telegram...");

            const client = TGClient.fromConfig(config);
            const authorized = await client.connect();

            if (!authorized) {
                spinner.stop("Session expired");
                p.log.error(`Session expired. Run: ${toolCommand("telegram configure")}`);
                process.exit(1);
            }

            const me = await client.getMe();
            const myName = me.firstName || "Me";

            // Fetch dialogs to populate gramjs entity cache — required for
            // resolving userIds when sending messages / fetching history.
            try {
                await client.getDialogs(100);
            } catch (err) {
                logger.warn(`Failed to prefetch dialogs (entity cache may be incomplete): ${err}`);
            }

            spinner.stop(`Connected as ${myName}`);

            const store = new TelegramHistoryStore();
            store.open();

            const historySpinner = p.spinner();
            historySpinner.start("Syncing conversation history...");

            const initialHistory = await syncAndLoadHistory(client, store, data.contacts, myName);

            historySpinner.stop("Conversation history synced");

            for (const c of data.contacts) {
                logger.info(`Watching: ${pc.cyan(c.displayName)} → [${c.actions.map((a) => pc.yellow(a)).join(", ")}]`);
            }

            registerHandler(client, {
                contacts: data.contacts,
                myName,
                initialHistory,
                store,
            });
            logger.info(`Press ${pc.dim("Ctrl+C")} to stop.`);

            const shutdown = async () => {
                logger.info("Shutting down...");
                store.close();

                try {
                    await client.disconnect();
                } catch {
                    // ignore disconnect errors
                }

                process.exit(0);
            };

            process.on("SIGINT", shutdown);
            process.on("SIGTERM", shutdown);

            await new Promise(() => {});
        });
}
