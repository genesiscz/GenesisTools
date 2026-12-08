import { logger } from "@genesiscz/utils/logger";
import type { Api } from "telegram";
import type { EntityLike } from "telegram/define";
import { AttachmentIndexer } from "./AttachmentIndexer";
import { floodWaitSeconds } from "./flood-wait";
import { peerInputFromEntity } from "./peers";
import { SyncRangePlanner } from "./SyncRangePlanner";
import type { PeerInput, TelegramHistoryStore } from "./TelegramHistoryStore";
import type { SerializedMessage } from "./TelegramMessage";
import { TelegramMessage } from "./TelegramMessage";
import type { TGClient } from "./TGClient";
import type { TakeoutHandle } from "./takeout";
import type { SyncSegmentRow } from "./types";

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
    /** Page the history through this takeout session instead of iterMessages. */
    takeout?: TakeoutHandle;
}

/** Where one range fetch stands; it survives a flood-wait retry, so the retry resumes below what is stored. */
interface RangeRun {
    /** Fetch messages older than this (Unix seconds), when belowId is not known. */
    top: number;
    /**
     * Fetch messages with a lower id than this: the lowest message stored at the top of the gap. The second at the top
     * may hold more messages than one fetch took, and a date offset would read the stored ones again (and spend the
     * limit on them), so the fetch goes on below the stored id instead.
     */
    belowId?: number;
    fetched: number;
    synced: number;
    attachmentsIndexed: number;
    segments: number;
    lowestMsgId: number;
    highestMsgId: number;
}

export interface SyncResult {
    synced: number;
    attachmentsIndexed: number;
    segments: number;
}

/** A limit must be a whole number above 0: NaN would fetch nothing and still record the range as synced. */
function assertUsableLimit(limit: number | undefined): void {
    if (limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
        throw new RangeError(`The message limit must be a whole number above 0, got ${limit}`);
    }
}

/**
 * The lowest message id stored at the top second of a gap, from the segments that start right there (a capped or
 * stopped fetch records [oldest second + 1, top] with the lowest id it stored). undefined when no segment starts there.
 */
function continuationBelow(
    segments: Array<Pick<SyncSegmentRow, "from_date_unix" | "from_msg_id">>,
    gapTop: number
): number | undefined {
    const ids = segments
        .filter((segment) => segment.from_date_unix === gapTop && segment.from_msg_id > 0)
        .map((segment) => segment.from_msg_id);

    return ids.length > 0 ? Math.min(...ids) : undefined;
}

export class ConversationSyncService {
    /** The sender entities of the messages fetched since the last stored batch, by peer_key. */
    private pendingPeers = new Map<string, PeerInput>();

    constructor(
        private client: TGClient,
        private store: TelegramHistoryStore
    ) {}

    async syncLatest(chatId: string, options?: SyncOptions): Promise<SyncResult> {
        assertUsableLimit(options?.limit);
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

        for await (const rawMsg of this.client.getMessages(options?.peer ?? chatId, {
            ...iterOptions,
            takeout: options?.takeout,
        })) {
            const msg = new TelegramMessage(rawMsg);
            const serialized = msg.toJSON();
            batch.push(serialized);

            attachmentsIndexed += this.indexAttachments(chatId, rawMsg);
            this.notePeer(rawMsg);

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
        assertUsableLimit(options?.limit);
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
        let fetchedSoFar = 0;

        // Newest gap first: a limited run then spends its limit on the newest messages, which a limited query shows.
        for (const gap of [...gaps].reverse()) {
            // The limit caps the whole range sync, not each gap.
            const left = options?.limit === undefined ? undefined : options.limit - fetchedSoFar;

            if (left !== undefined && left <= 0) {
                break;
            }

            const belowId = continuationBelow(segments, gap.to);
            const result = await this.syncDateRange({
                chatId,
                fromUnix: gap.from,
                toUnix: gap.to,
                belowId,
                options: { ...options, limit: left },
            });
            fetchedSoFar += result.fetched;
            totalSynced += result.synced;
            totalAttachments += result.attachmentsIndexed;
            totalSegments += result.segments;
        }

        return { synced: totalSynced, attachmentsIndexed: totalAttachments, segments: totalSegments };
    }

    /**
     * Fetches one gap of a range sync, newest first. A flood wait that GramJS does not sleep through itself is
     * retried with backoff, and the retry resumes below what is stored already.
     */
    private async syncDateRange({
        chatId,
        fromUnix,
        toUnix,
        belowId,
        options,
    }: {
        chatId: string;
        fromUnix: number;
        toUnix: number;
        belowId: number | undefined;
        options?: SyncOptions;
    }): Promise<SyncResult & { fetched: number }> {
        const run: RangeRun = {
            top: toUnix,
            belowId,
            fetched: 0,
            synced: 0,
            attachmentsIndexed: 0,
            segments: 0,
            lowestMsgId: Number.POSITIVE_INFINITY,
            highestMsgId: 0,
        };

        for (let attempt = 0; ; attempt++) {
            try {
                await this.fetchRangeDown({ chatId, fromUnix, toUnix, run, options });
                return {
                    synced: run.synced,
                    attachmentsIndexed: run.attachmentsIndexed,
                    segments: run.segments,
                    fetched: run.fetched,
                };
            } catch (err: unknown) {
                const waitSeconds = floodWaitSeconds(err);

                if (waitSeconds === null || attempt >= MAX_RETRIES) {
                    throw err;
                }

                const sleepSeconds = waitSeconds * 2 ** attempt;
                logger.warn(
                    `Flood wait: Telegram asks for ${waitSeconds} s; waiting ${sleepSeconds} s before retry ${attempt + 1} of ${MAX_RETRIES}`
                );
                await Bun.sleep(sleepSeconds * 1000);
            }
        }
    }

    /**
     * Fetches messages from run.top down to fromUnix and stores them in batches. After each stored batch it records
     * the segment [oldest date + 1, toUnix] and moves run.top there, so a killed run or a retry resumes below it.
     * The segment starts one second above the oldest message, because messages of that second may span two batches.
     * When the fetch reaches fromUnix (or the first message of the chat) within the limit, [fromUnix, toUnix] is recorded.
     */
    private async fetchRangeDown({
        chatId,
        fromUnix,
        toUnix,
        run,
        options,
    }: {
        chatId: string;
        fromUnix: number;
        toUnix: number;
        run: RangeRun;
        options?: SyncOptions;
    }): Promise<void> {
        const limit = options?.limit;
        const remaining = limit === undefined ? undefined : limit - run.fetched;

        if (remaining !== undefined && remaining <= 0) {
            return;
        }

        const batch: SerializedMessage[] = [];
        const iterOptions =
            run.belowId === undefined
                ? { offsetDate: run.top, limit: remaining, takeout: options?.takeout }
                : { maxId: run.belowId, limit: remaining, takeout: options?.takeout };

        try {
            for await (const rawMsg of this.client.getMessages(options?.peer ?? chatId, iterOptions)) {
                const serialized = new TelegramMessage(rawMsg).toJSON();

                if (serialized.dateUnix < fromUnix) {
                    break;
                }

                batch.push(serialized);
                run.fetched++;
                run.attachmentsIndexed += this.indexAttachments(chatId, rawMsg);
                this.notePeer(rawMsg);
                run.lowestMsgId = Math.min(run.lowestMsgId, rawMsg.id);
                run.highestMsgId = Math.max(run.highestMsgId, rawMsg.id);

                if (batch.length >= BATCH_SIZE) {
                    this.storeRangeBatch({ chatId, batch, toUnix, run, options });
                }
            }
        } catch (err: unknown) {
            this.storeRangeBatch({ chatId, batch, toUnix, run, options });
            throw err;
        }

        this.storeRangeBatch({ chatId, batch, toUnix, run, options });

        if (limit !== undefined && run.fetched >= limit) {
            return;
        }

        this.store.insertSyncSegment(chatId, {
            fromDateUnix: fromUnix,
            toDateUnix: toUnix,
            fromMsgId: Number.isFinite(run.lowestMsgId) ? run.lowestMsgId : 0,
            toMsgId: run.highestMsgId,
        });
        run.segments++;
    }

    private storeRangeBatch({
        chatId,
        batch,
        toUnix,
        run,
        options,
    }: {
        chatId: string;
        batch: SerializedMessage[];
        toUnix: number;
        run: RangeRun;
        options?: SyncOptions;
    }): void {
        if (batch.length === 0) {
            return;
        }

        const coveredFrom = Math.min(...batch.map((msg) => msg.dateUnix)) + 1;
        // The segment is the batch's resume checkpoint: it lands in the same transaction as the messages, before
        // onBatch reports them.
        run.synced += this.storeBatch(chatId, batch, options, () => {
            if (coveredFrom < toUnix) {
                this.store.insertSyncSegment(chatId, {
                    fromDateUnix: coveredFrom,
                    toDateUnix: toUnix,
                    fromMsgId: run.lowestMsgId,
                    toMsgId: run.highestMsgId,
                });
                run.segments++;
            } else {
                // The whole batch sits in the top second, so it covers no second yet. A zero-width segment at toUnix
                // keeps its message-id cursor (continuationBelow), so a capped rerun goes on below it instead of
                // fetching the same messages again. It changes no gap: the planner ignores a segment that covers no
                // second.
                this.store.insertSyncSegment(chatId, {
                    fromDateUnix: toUnix,
                    toDateUnix: toUnix,
                    fromMsgId: run.lowestMsgId,
                    toMsgId: run.highestMsgId,
                });
            }
        });

        run.top = Math.min(run.top, coveredFrom);
        run.belowId = run.lowestMsgId;
    }

    /** Stores the batch and its peers, and runs checkpoint in the same transaction; then onBatch reports it. */
    private storeBatch(
        chatId: string,
        batch: SerializedMessage[],
        options?: SyncOptions,
        checkpoint?: () => void
    ): number {
        if (batch.length === 0) {
            return 0;
        }

        const stored = this.store.transaction(() => {
            const inserted = this.store.insertMessages(chatId, batch);
            this.store.upsertPeers([...this.pendingPeers.values()]);
            checkpoint?.();
            return inserted;
        });
        this.pendingPeers.clear();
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

    /** Keeps the sender entity that GramJS attached to a fetched message, for the next stored batch. */
    private notePeer(rawMsg: Api.Message): void {
        const peer = peerInputFromEntity(rawMsg.sender);

        if (peer) {
            this.pendingPeers.set(peer.peer_key, peer);
        }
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
