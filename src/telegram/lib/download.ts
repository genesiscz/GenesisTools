import { ui } from "@genesiscz/utils/cli/ui";
import { formatLocalDateTimeStamp } from "@genesiscz/utils/date";
import { formatNumber } from "@genesiscz/utils/format";
import { logger } from "@genesiscz/utils/logger";
import { detectLanguage, embedText } from "@genesiscz/utils/macos/nlp";
import type { EmbedResult } from "@genesiscz/utils/macos/types";
import * as p from "@genesiscz/utils/prompts/p";
import pc from "picocolors";
import type { EntityLike } from "telegram/define";
import { ConversationSyncService, type SyncBatchEvent, type SyncResult } from "./ConversationSyncService";
import type { ChatTarget } from "./dialogs";
import { backfillSenders } from "./peers";
import type { TelegramHistoryStore } from "./TelegramHistoryStore";
import type { TGClient } from "./TGClient";
import type { TakeoutHandle } from "./takeout";
import { EMBEDDING_LANGUAGES } from "./types";

export interface ChatSyncRequest {
    client: TGClient;
    store: TelegramHistoryStore;
    chatId: string;
    title: string;
    /** What GramJS gets; default: the chatId string. */
    peer?: EntityLike;
    takeout?: TakeoutHandle;
    since?: Date;
    until?: Date;
    limit?: number;
}

function localStamp(date: Date | number): string {
    return formatLocalDateTimeStamp(date, { seconds: false });
}

function secondsSince(startedAt: number): string {
    return ((Date.now() - startedAt) / 1000).toFixed(1);
}

/**
 * Syncs one chat and reports while it runs: one stderr line per stored batch, then one done line.
 * The start, the range and the finish also go to the day log at info level.
 * With no since and no until it fetches the newest messages (after the last stored one).
 */
export async function syncChatWithReport(request: ChatSyncRequest): Promise<SyncResult> {
    const { client, store, chatId, title, limit, peer, takeout } = request;
    const isRange = request.since !== undefined || request.until !== undefined;
    const since = isRange ? (request.since ?? new Date(0)) : undefined;
    const until = isRange ? (request.until ?? new Date()) : undefined;
    const startedAt = Date.now();
    let storedSoFar = 0;
    let oldestSoFar = Number.POSITIVE_INFINITY;

    const onBatch = (event: SyncBatchEvent): void => {
        storedSoFar += event.stored;
        oldestSoFar = Math.min(oldestSoFar, event.oldestDateUnix);
        ui.dim(`${title}: ${formatNumber(storedSoFar)} stored, back to ${localStamp(oldestSoFar * 1000)}`);
    };

    const syncService = new ConversationSyncService(client, store);
    let result: SyncResult;

    if (since && until) {
        logger.info(
            `${title}: sync start (chat ${chatId}), range ${localStamp(since)}..${localStamp(until)} (local time)`
        );
        result = await syncService.syncRange(chatId, since, until, { limit, onBatch, peer, takeout });
    } else {
        logger.info(`${title}: sync start (chat ${chatId}), newest messages`);
        result = await syncService.syncLatest(chatId, { limit, onBatch, peer, takeout });
    }

    const total = store.countMessages(chatId, { since, until, includeDeleted: true });
    const first = store.getByDateRange(chatId, since, until, 1)[0];
    const last = store.queryMessages(chatId, { since, until, limit: 1, includeDeleted: true })[0];
    const span =
        first && last
            ? `${localStamp(first.date_unix * 1000)}..${localStamp(last.date_unix * 1000)} (local time)`
            : "no messages in range";
    const attachments =
        result.attachmentsIndexed > 0 ? `, ${formatNumber(result.attachmentsIndexed)} attachments indexed` : "";

    logger.info(
        `${title}: done, ${formatNumber(result.synced)} new, ${formatNumber(total)} in range, ${span}, ${secondsSince(startedAt)} s${attachments}`
    );

    return result;
}

/** Downloads one chat and records its chats row. Returns false when the sync failed; the error is logged. */
export async function downloadChat(
    client: TGClient,
    store: TelegramHistoryStore,
    target: ChatTarget,
    options: { since?: Date; until?: Date; limit?: number; takeout?: TakeoutHandle }
): Promise<boolean> {
    p.log.step(pc.bold(target.title));
    const claimed = store.claimChat({
        chat_id: target.chatId,
        chat_type: target.chatType,
        title: target.title,
        username: target.username,
    });

    if (!claimed) {
        logger.error(
            `${target.title}: not downloaded. Chat id ${target.chatId} is stored already for a chat of another type (${store.getChat(target.chatId)?.chat_type}); history.db keys chats by the bare id, so both would share one history.`
        );
        return false;
    }

    const spinner = p.spinner();
    spinner.start("Counting messages...");

    let totalEstimate: number;

    try {
        totalEstimate = await client.getMessageCount(target.peer);
    } catch (err) {
        logger.debug(`${target.title}: message count failed: ${String(err)}`);
        spinner.stop("Could not count messages");
        totalEstimate = 0;
    }

    const lastSyncedId = store.getLastSyncedId(target.chatId);
    const isIncremental = lastSyncedId !== null && !options.since;

    if (isIncremental) {
        spinner.stop(`Found ${formatNumber(totalEstimate)} total messages (incremental sync from #${lastSyncedId})`);
    } else {
        spinner.stop(`Found ${formatNumber(totalEstimate)} total messages`);
    }

    try {
        await syncChatWithReport({
            client,
            store,
            chatId: target.chatId,
            title: target.title,
            peer: target.peer,
            ...options,
        });
    } catch (err) {
        logger.error(`${target.title}: sync error: ${String(err)}`);
        return false;
    }

    if (target.chatType !== "user") {
        await nameUnknownSenders(client, store, target);
    }

    return true;
}

/** The sender-name backfill after a group or channel download. A failure is logged and does not fail the download. */
async function nameUnknownSenders(client: TGClient, store: TelegramHistoryStore, target: ChatTarget): Promise<void> {
    const startedAt = Date.now();

    try {
        const learned = await backfillSenders(client, store, target);
        logger.info(`${target.title}: ${formatNumber(learned)} sender names learned, ${secondsSince(startedAt)} s`);
    } catch (err) {
        logger.warn(`${target.title}: sender names not learned: ${String(err)}`);
    }
}

export async function embedMessages(
    store: TelegramHistoryStore,
    chatId: string
): Promise<{ embedded: number; skipped: number; unsupportedLangs: Set<string> }> {
    let embedded = 0;
    let skipped = 0;
    const unsupportedLangs = new Set<string>();
    const seenIds = new Set<number>();
    const BATCH_SIZE = 50;

    while (true) {
        const unembedded = store.getUnembeddedMessages(chatId, BATCH_SIZE);

        if (unembedded.length === 0) {
            break;
        }

        const freshMessages = unembedded.filter((msg) => !seenIds.has(msg.id));

        if (freshMessages.length === 0) {
            break;
        }

        for (const msg of freshMessages) {
            seenIds.add(msg.id);

            if (!msg.text || msg.text.trim().length < 3) {
                skipped++;
                continue;
            }

            try {
                const langResult = await detectLanguage(msg.text);

                if (!EMBEDDING_LANGUAGES.has(langResult.language)) {
                    unsupportedLangs.add(langResult.language);
                    skipped++;
                    continue;
                }

                const result: EmbedResult = await embedText(msg.text, langResult.language, "sentence");
                const embedding = new Float32Array(result.vector);
                store.insertEmbedding(chatId, msg.id, embedding);
                embedded++;
            } catch (err) {
                logger.debug(`Embedding failed for message ${msg.id}: ${err}`);
                skipped++;
            }
        }
    }

    return { embedded, skipped, unsupportedLangs };
}
