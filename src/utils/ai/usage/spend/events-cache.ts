import { statSync } from "node:fs";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import type { DiscoveredHome } from "@genesiscz/utils/ai/providers/account-features";
import { logger } from "@genesiscz/utils/logger";
import type { Storage } from "@genesiscz/utils/storage/storage";
import type { TokenSplit } from "../tokens";
import { accountIdForFile, resolveDriverRoots } from "./account-roots";
import { type AgentId, type ByAgent, MONITOR_DRIVERS, type MonitorDriver } from "./drivers";
import {
    DAY_MS,
    SPEND_RETENTION_DAYS,
    type SpendEventStore,
    TranscriptTakenError,
    withSpendStore,
} from "./event-store";
import { findRecentTranscripts, readTail } from "./monitor";
import { readIntoStore } from "./resume";
import type { PricingTable } from "./types";

/**
 * The events behind `buildSpendSeries`, `pivot`, `waste` and the attribution doors: every event of every transcript in a
 * window, from the event store (`event-store.ts`) that the monitor fills too.
 *
 * `reports/` has no caching at all: every `daily`/`session` run re-reads every transcript in the window.
 */

/** Rolling window the store keeps. */
export const AI_SPEND_SERIES_RETENTION_DAYS = SPEND_RETENTION_DAYS;

/**
 * Epoch ms before which an event does not exist, for the reader as much as for the store: the store drops older events
 * once a day, and without one cutoff an answer would depend on whether that already happened.
 */
export function seriesRetentionCutoffMs(now: Date): number {
    return now.getTime() - AI_SPEND_SERIES_RETENTION_DAYS * DAY_MS;
}

export interface CompactEvent {
    /** Names the event across transcripts, for the dedup: the store's own key, not the id in the transcript. */
    id: string;
    /** ISO-8601 instant of the event. */
    t: string;
    costUsd: number;
    tokens: number;
    /** The same tokens by kind, set only when the caller asked `withSplit`. */
    split?: TokenSplit;
    /** Claude sidechain copy; a non-sidechain copy of the same id wins. */
    sidechain?: boolean;
    /** Stamped fresh on every read from the current root map, never from the store. */
    accountId?: string;
    /**
     * The transcript the event came from, set only when the caller asked `withFile`; never stored. A Claude or Grok
     * file names its session, so attribution reads the session from here with no cache version bump.
     */
    file?: string;
    model?: string;
    source: AgentId;
    /**
     * No rate was known, so `costUsd` is 0 by absence rather than by price.
     * Surfaced as `unpriced` on the series so a total can say how much of
     * itself is missing.
     */
    unpriced?: boolean;
}

export interface CollectSeriesEventsOptions {
    storage: Storage;
    pricing: PricingTable;
    /** User home directory the default roots hang off. */
    home: string;
    sources: readonly AgentId[];
    /** Transcripts older than this are never opened (append-only files), and older events are left out. */
    minMtimeMs: number;
    /** Events from this time on are left out. */
    maxTimeMs?: number;
    accounts?: readonly AccountEntry[];
    discoveredHomes?: Partial<ByAgent<readonly DiscoveredHome[]>>;
    /** Injectable, so a test can assert an unchanged file is never re-read. */
    readTailFn?: typeof readTail;
    /** Driver subset; tests supply fixture drivers that bind roots to accounts. */
    drivers?: readonly MonitorDriver[];
    now?: Date;
    /** Stamp each collected event with its transcript path (`file`). */
    withFile?: boolean;
    /** Say each event's tokens by kind (`split`). */
    withSplit?: boolean;
    /** Only the transcripts of these lead sessions. No other file is opened. */
    sessions?: ReadonlySet<string>;
    /**
     * Read the store, never write it: a grown transcript is parsed in memory for this answer only. For a diagnostic
     * door (the usage digest, drift, attribution), which may read durable state and nothing else.
     */
    readOnly?: boolean;
}

/**
 * Every event of every transcript in the window, tagged with the account that owns its root TODAY.
 *
 * Attribution is stamped per run rather than kept in the store: an account bound after the file was first parsed must
 * not leave those events reported as unbound forever.
 */
export function collectSeriesEvents(options: CollectSeriesEventsOptions): CompactEvent[] {
    return withSpendStore({ storage: options.storage, readOnly: options.readOnly }, (store) =>
        collectFrom(store, options)
    );
}

function collectFrom(store: SpendEventStore, options: CollectSeriesEventsOptions): CompactEvent[] {
    const now = options.now ?? new Date();
    const wanted = new Set(options.sources);
    const from = Math.max(options.minMtimeMs, seriesRetentionCutoffMs(now));
    // Keyed by agent and event, the identity `reports/load.ts:dedupEvents` uses. Resuming or forking a session copies
    // earlier turns into a SECOND file, and nothing below the file loop could see that.
    const byId = new Map<string, CompactEvent>();
    let duplicates = 0;
    let parsedFiles = 0;

    store.setPrices(options.pricing);

    for (const driver of options.drivers ?? MONITOR_DRIVERS) {
        if (!wanted.has(driver.id)) {
            continue;
        }

        const roots = resolveDriverRoots({
            driver,
            userHome: options.home,
            accounts: options.accounts,
            discoveredHomes: options.discoveredHomes?.[driver.id],
        });
        const files = findRecentTranscripts(
            roots.map((root) => root.path),
            options.minMtimeMs,
            driver
        );

        for (const file of files) {
            if (options.sessions && !options.sessions.has(driver.transcriptOwner(file).leadSessionId)) {
                continue;
            }

            const number = bringUpToDate(store, { driver, file, tailReader: options.readTailFn ?? readTail });

            if (!number) {
                continue;
            }

            parsedFiles += number.parsed ? 1 : 0;
            const accountId = accountIdForFile(file, roots);

            for (const event of store.events(number.file, from, options.maxTimeMs)) {
                const existing = byId.get(event.id);

                if (existing) {
                    duplicates += 1;

                    // Same preference as the report loader: a real turn beats the
                    // sidechain copy of itself.
                    if (!existing.sidechain || event.sidechain) {
                        continue;
                    }
                }

                byId.set(event.id, {
                    id: event.id,
                    t: new Date(event.t).toISOString(),
                    costUsd: event.cost ?? 0,
                    tokens: event.tokens,
                    ...(options.withSplit ? { split: event.split } : {}),
                    model: event.model,
                    source: driver.id,
                    accountId,
                    ...(options.withFile ? { file } : {}),
                    ...(event.sidechain ? { sidechain: true } : {}),
                    ...(event.cost === null ? { unpriced: true } : {}),
                });
            }
        }
    }

    if (!options.readOnly) {
        store.prune(now);
    }

    logger.debug(
        { events: byId.size, duplicates, parsedFiles, sources: [...wanted] },
        "ai-spend series: events collected"
    );

    return [...byId.values()];
}

/** The store's number of a transcript, once the store knows all of it; null when it vanished or another process reads it. */
function bringUpToDate(
    store: SpendEventStore,
    input: { driver: MonitorDriver; file: string; tailReader: typeof readTail }
): { file: number; parsed: boolean } | null {
    store.commitWhenDue();
    const known = store.transcript(input.file);

    try {
        const { transcript, parsed } = readIntoStore({ ...input, store, stat: statSync(input.file), known });
        return { file: transcript.file, parsed };
    } catch (err) {
        if (err instanceof TranscriptTakenError) {
            logger.debug({ err }, "ai-spend series: a transcript is left to the other reader");
            return known ? { file: known.file, parsed: false } : null;
        }

        if (err instanceof Error && "code" in err && err.code === "ENOENT") {
            logger.debug({ err, file: input.file }, "ai-spend series: file vanished mid-run");
            store.forget(known ? [known.file] : []);
            return null;
        }

        throw err;
    }
}
