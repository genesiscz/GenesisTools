import type { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import { AttachmentIndexer } from "./AttachmentIndexer";
import { SyncRangePlanner } from "./SyncRangePlanner";
import type { TelegramHistoryStore } from "./TelegramHistoryStore";
import type { SerializedMessage } from "./TelegramMessage";
import { TelegramMessage } from "./TelegramMessage";
import type { TGClient } from "./TGClient";

const BATCH_SIZE = 100;
const INITIAL_SYNC_LIMIT = 100;
const MAX_RETRIES = 5;

/** One stored batch: stored counts the rows this batch added (a message already stored is not counted); the dates span the batch. */
export interface SyncBatchEvent {
    chatId: string;
    stored: number;
    oldestDateUnix: number;
    newestDateUnix: number;
}

interface SyncOptions {
    limit?: number;
    onProgress?: (synced: number, total: number | null) => void;
    /** Called after each stored batch. */
    onBatch?: (event: SyncBatchEvent) => void;
    /** What GramJS gets; default: the chatId string, as today. */
    peer?: EntityLike;
}

export interface SyncResult {
    synced: number;
    attachmentsIndexed: number;
    segments: number;
}

export class ConversationSyncService {
    constructor(
        private client: TGClient,
        private store: TelegramHistoryStore
    ) {}

    async syncLatest(chatId: string, options?: SyncOptions): Promise<SyncResult> {
        const lastSyncedId = this.store.getLastSyncedId(chatId);
        let synced = 0;
        let attachmentsIndexed = 0;
        let highestId = lastSyncedId ?? 0;
        let lowestDateUnix = Infinity;
        let highestDateUnix = 0;
        let lowestMsgId = Infinity;

        const iterOptions: { minId?: number; limit?: number } = {};

        if (lastSyncedId) {
            iterOptions.minId = lastSyncedId;
        } else {
            // First sync — only fetch the most recent messages, not the entire history.
            // Use syncRange() to backfill older messages on demand.
            iterOptions.limit = options?.limit ?? INITIAL_SYNC_LIMIT;
        }

        if (options?.limit) {
            iterOptions.limit = options.limit;
        }

        const batch: SerializedMessage[] = [];

        for await (const rawMsg of this.client.getMessages(options?.peer ?? chatId, iterOptions)) {
            const msg = new TelegramMessage(rawMsg);
            const serialized = msg.toJSON();
            batch.push(serialized);

            attachmentsIndexed += this.indexAttachments(chatId, rawMsg);

            if (rawMsg.id > highestId) {
                highestId = rawMsg.id;
            }

            if (rawMsg.id < lowestMsgId) {
                lowestMsgId = rawMsg.id;
            }

            if (serialized.dateUnix < lowestDateUnix) {
                lowestDateUnix = serialized.dateUnix;
            }

            if (serialized.dateUnix > highestDateUnix) {
                highestDateUnix = serialized.dateUnix;
            }

            if (batch.length >= BATCH_SIZE) {
                synced += this.storeBatch(chatId, batch, options);
                options?.onProgress?.(synced, null);
            }
        }

        synced += this.storeBatch(chatId, batch, options);

        if (highestId > 0) {
            this.store.setLastSyncedId(chatId, highestId);
        }

        let segmentsRecorded = 0;

        if (synced > 0 && lowestDateUnix < Infinity) {
            this.store.insertSyncSegment(chatId, {
                fromDateUnix: lowestDateUnix,
                toDateUnix: highestDateUnix,
                fromMsgId: lowestMsgId,
                toMsgId: highestId,
            });
            segmentsRecorded = 1;
        }

        return { synced, attachmentsIndexed, segments: segmentsRecorded };
    }

    async syncRange(chatId: string, since: Date, until: Date, options?: SyncOptions): Promise<SyncResult> {
        const sinceUnix = Math.floor(since.getTime() / 1000);
        const untilUnix = Math.floor(until.getTime() / 1000);

        const segments = this.store.getSyncSegments(chatId);
        const gaps = SyncRangePlanner.plan(
            segments.map((s) => ({ from_date_unix: s.from_date_unix, to_date_unix: s.to_date_unix })),
            sinceUnix,
            untilUnix
        );

        if (gaps.length === 0) {
            return { synced: 0, attachmentsIndexed: 0, segments: 0 };
        }

        let totalSynced = 0;
        let totalAttachments = 0;
        let totalSegments = 0;

        for (const gap of gaps) {
            const result = await this.syncDateRange(chatId, gap.from, gap.to, options);
            totalSynced += result.synced;
            totalAttachments += result.attachmentsIndexed;
            totalSegments += result.segments;
        }

        return { synced: totalSynced, attachmentsIndexed: totalAttachments, segments: totalSegments };
    }

    private async syncDateRange(
        chatId: string,
        fromUnix: number,
        toUnix: number,
        options?: SyncOptions,
        retryAttempt = 0
    ): Promise<SyncResult> {
        let synced = 0;
        let attachmentsIndexed = 0;
        let highestId = 0;
        let lowestMsgId = Infinity;

        const batch: SerializedMessage[] = [];

        const iterOptions: { offsetDate?: number; limit?: number } = {
            offsetDate: toUnix,
        };

        if (options?.limit) {
            iterOptions.limit = options.limit;
        }

        try {
            for await (const rawMsg of this.client.getMessages(options?.peer ?? chatId, iterOptions)) {
                const msg = new TelegramMessage(rawMsg);
                const dateUnix = Math.floor(msg.date.getTime() / 1000);

                if (dateUnix < fromUnix) {
                    break;
                }

                const serialized = msg.toJSON();
                batch.push(serialized);

                attachmentsIndexed += this.indexAttachments(chatId, rawMsg);

                if (rawMsg.id > highestId) {
                    highestId = rawMsg.id;
                }

                if (rawMsg.id < lowestMsgId) {
                    lowestMsgId = rawMsg.id;
                }

                if (batch.length >= BATCH_SIZE) {
                    synced += this.storeBatch(chatId, batch, options);
                }
            }
        } catch (err: unknown) {
            if (err instanceof Error && err.message.includes("FLOOD_WAIT")) {
                const match = err.message.match(/FLOOD_WAIT_(\d+)/);
                const waitSeconds = match ? Number.parseInt(match[1], 10) : 30;

                if (retryAttempt < MAX_RETRIES) {
                    await Bun.sleep(waitSeconds * 1000 * 2 ** retryAttempt);
                    return this.syncDateRange(chatId, fromUnix, toUnix, options, retryAttempt + 1);
                }
            }

            throw err;
        }

        synced += this.storeBatch(chatId, batch, options);

        const isLimitedRangeFetch = typeof iterOptions.limit === "number";

        if (synced > 0 && !isLimitedRangeFetch) {
            this.store.insertSyncSegment(chatId, {
                fromDateUnix: fromUnix,
                toDateUnix: toUnix,
                fromMsgId: lowestMsgId,
                toMsgId: highestId,
            });
        }

        return { synced, attachmentsIndexed, segments: synced > 0 && !isLimitedRangeFetch ? 1 : 0 };
    }

    private storeBatch(chatId: string, batch: SerializedMessage[], options?: SyncOptions): number {
        if (batch.length === 0) {
            return 0;
        }

        const stored = this.store.insertMessages(chatId, batch);
        let oldestDateUnix = Number.POSITIVE_INFINITY;
        let newestDateUnix = 0;

        for (const msg of batch) {
            oldestDateUnix = Math.min(oldestDateUnix, msg.dateUnix);
            newestDateUnix = Math.max(newestDateUnix, msg.dateUnix);
        }

        batch.length = 0;
        options?.onBatch?.({ chatId, stored, oldestDateUnix, newestDateUnix });
        return stored;
    }

    private indexAttachments(chatId: string, rawMsg: Api.Message): number {
        const atts = AttachmentIndexer.extract(chatId, rawMsg);
        let count = 0;

        for (const att of atts) {
            this.store.upsertAttachment(att);
            count++;
        }

        return count;
    }
}
