import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import type { DiscoveredHome } from "@genesiscz/utils/ai/providers/account-features";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { atomicWriteFileSync, type Storage } from "@genesiscz/utils/storage/storage";
import { accountIdForFile, resolveDriverRoots } from "./account-roots";
import { type AgentId, type ByAgent, MONITOR_DRIVERS, type MonitorDriver } from "./drivers";
import { findRecentTranscripts, readCompleteLines, readTail } from "./monitor";
import { priceUsage } from "./priced-usage";
import { spendEventUsage, totalTokensOf } from "./reports/cost";
import { parseNativeChunk } from "./reports/native";
import { hasOnlyGrown, isUnchanged, type ReadSpan, stampRead } from "./resume";
import type { PricingTable } from "./types";

/**
 * Incremental event store behind `buildSpendSeries`.
 *
 * `reports/` has no caching at all: every `daily`/`session` run re-reads every
 * transcript in the window. A dashboard polling a series would pay that on each
 * refresh, so this keeps per-file `{ size, mtimeMs, offset, events }` and reads
 * only appended bytes, exactly like `monitor.ts` does for its day sums.
 *
 * What it caches is COMPACTED: timestamp, cost, tokens, model, source. The cost
 * is priced once, at parse time, from the table the caller passed. A user
 * pricing override therefore only affects events parsed after it, which is the
 * same trade the monitor cache already makes.
 */

/** Rolling window the cache keeps. Older events are dropped on every write. */
export const AI_SPEND_SERIES_RETENTION_DAYS = 90;

/**
 * Epoch ms before which an event does not exist, for the READER as much as for
 * the writer.
 *
 * Both sides use this one function on purpose. A cold cache parses a transcript
 * whole, so `entry.events` briefly holds events far older than the window; the
 * write then prunes them but keeps the file's offset, so the next identical
 * query takes the unchanged-file branch and cannot return them again. Filtering
 * the reader by the same cutoff makes the answer depend on the window asked
 * for, never on how warm the cache happened to be.
 */
export function seriesRetentionCutoffMs(now: Date): number {
    return now.getTime() - AI_SPEND_SERIES_RETENTION_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * 2: entries gained `id`, without which cross-file dedup cannot work. 6: grok's recorded cost
 * stopped being its list price and Claude's one-hour cache writes got their own rate, so every
 * cached `costUsd` was computed under the old rules. 7: GPT-6.1 Terra got catalog prices, and a
 * Terra entry cached before them holds a $0 cost. 8: a Claude fast-mode call got its fast-tier rates and Fable 5.2
 * got catalog prices, so a fast entry cached before holds a standard-rate cost and a Fable 5.2 entry a $0 cost.
 * 9: restore missing Astra and Sol prices and apply the dated GPT-5.6 Sol discount.
 */
const CACHE_VERSION = 9;

/** Same bound as the monitor: duplicates of one event sit adjacent in a transcript. */
const RECENT_ID_WINDOW = 50;

export interface CompactEvent {
    /**
     * The event's own id, as `reports/load.ts` knows it. Kept in the cache
     * because dedup happens across FILES, so it has to survive a cache hit.
     */
    id: string;
    /** ISO-8601 instant of the event. */
    t: string;
    costUsd: number;
    tokens: number;
    /** Claude sidechain copy; a non-sidechain copy of the same id wins. */
    sidechain?: boolean;
    /** Stamped fresh on every read from the current root map, never from disk. */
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

interface FileEntry extends ReadSpan {
    events: CompactEvent[];
    recentIds: string[];
    state?: unknown;
}

interface EventsCache {
    version: number;
    files: Record<string, FileEntry>;
}

export interface CollectSeriesEventsOptions {
    storage: Storage;
    pricing: PricingTable;
    /** User home directory the default roots hang off. */
    home: string;
    sources: readonly AgentId[];
    /** Transcripts older than this are never opened (append-only files). */
    minMtimeMs: number;
    accounts?: readonly AccountEntry[];
    discoveredHomes?: Partial<ByAgent<readonly DiscoveredHome[]>>;
    /** Injectable, so a test can assert an unchanged file is never re-read. */
    readTailFn?: typeof readTail;
    /** Driver subset; tests supply fixture drivers that bind roots to accounts. */
    drivers?: readonly MonitorDriver[];
    now?: Date;
    /** Stamp each collected event with its transcript path (`file`). */
    withFile?: boolean;
    /**
     * Read the cache, never write it: a grown transcript is parsed in memory for this answer only. For a diagnostic
     * door (the usage digest, drift, attribution), which may read durable state and nothing else.
     */
    readOnly?: boolean;
}

function cachePath(storage: Storage): string {
    return join(storage.getCacheDir(), "events-cache.json");
}

function freshCache(): EventsCache {
    return { version: CACHE_VERSION, files: {} };
}

function loadCache(storage: Storage): EventsCache {
    const path = cachePath(storage);

    if (!existsSync(path)) {
        return freshCache();
    }

    try {
        const raw = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }) as EventsCache;

        if (raw?.version === CACHE_VERSION && raw.files) {
            return raw;
        }

        logger.debug({ path, version: raw?.version }, "ai-spend series: cache version mismatch, rebuilding");
    } catch (err) {
        logger.debug({ err, path }, "ai-spend series: cache unreadable, rebuilding");
    }

    return freshCache();
}

function freshEntry(): FileEntry {
    return { size: 0, mtimeMs: 0, offset: 0, events: [], recentIds: [] };
}

function compact(
    event: { id: string; model: string; timestamp: string; recordedCostUsd?: number; isSidechain?: boolean },
    options: { costUsd: number; tokens: number; source: AgentId; priced: boolean }
): CompactEvent {
    const compacted: CompactEvent = {
        id: event.id,
        t: event.timestamp,
        costUsd: options.costUsd,
        tokens: options.tokens,
        model: event.model,
        source: options.source,
    };

    if (event.isSidechain) {
        compacted.sidechain = true;
    }

    if (!options.priced && event.recordedCostUsd === undefined) {
        compacted.unpriced = true;
    }

    return compacted;
}

/**
 * Prune to the retention window, then persist.
 *
 * A file whose every event aged out keeps its row: the offset and the driver
 * resume state are what stop the next run from re-reading it from byte zero.
 */
function pruneAndSave(cache: EventsCache, storage: Storage, now: Date, dirty: boolean): void {
    const cutoff = seriesRetentionCutoffMs(now);

    for (const [file, entry] of Object.entries(cache.files)) {
        if (!existsSync(file)) {
            delete cache.files[file];
            dirty = true;
            continue;
        }

        const retained = entry.events.filter((event) => {
            const at = Date.parse(event.t);
            return !Number.isNaN(at) && at >= cutoff;
        });
        if (retained.length !== entry.events.length) {
            entry.events = retained;
            dirty = true;
        }
    }

    if (dirty) {
        atomicWriteFileSync(cachePath(storage), SafeJSON.stringify(cache, { strict: true }));
    }
}

/**
 * Every cached event of every transcript in the window, tagged with the account
 * that owns its root TODAY.
 *
 * Attribution is re-stamped per run rather than read back from the cache: an
 * account bound after the file was first parsed must not leave those events
 * reported as unbound forever.
 */
export function collectSeriesEvents(options: CollectSeriesEventsOptions): CompactEvent[] {
    const now = options.now ?? new Date();
    const tailReader = options.readTailFn ?? readTail;
    const drivers = options.drivers ?? MONITOR_DRIVERS;
    const wanted = new Set(options.sources);
    const cache = loadCache(options.storage);
    let dirty = false;
    const cutoff = seriesRetentionCutoffMs(now);
    // Keyed by `source:id`, the identity `reports/load.ts:dedupEvents` uses.
    // The per-file `recentIds` window catches only adjacent repeats inside one
    // transcript; resuming or forking a session copies earlier turns into a
    // SECOND file, and nothing below the file loop could see that.
    const byId = new Map<string, CompactEvent>();
    let outsideRetention = 0;
    let duplicates = 0;

    for (const driver of drivers) {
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
            let stat: import("node:fs").Stats;

            try {
                stat = statSync(file);
            } catch (err) {
                logger.debug({ err, file }, "ai-spend series: file vanished mid-run");
                dirty = Object.hasOwn(cache.files, file) || dirty;
                delete cache.files[file];
                continue;
            }

            const cached = cache.files[file];
            let entry: FileEntry;

            if (cached && isUnchanged(file, cached, stat)) {
                entry = cached;
                entry.mtimeMs = stat.mtimeMs;
            } else {
                entry = cached && hasOnlyGrown(file, cached, stat) ? cached : freshEntry();
                readAppendedBytes({ driver, entry, file, size: stat.size, tailReader, pricing: options.pricing });
                stampRead(file, entry, stat);
                cache.files[file] = entry;
                dirty = true;
            }

            const accountId = accountIdForFile(file, roots);

            for (const event of entry.events) {
                const at = Date.parse(event.t);

                // The same cutoff `pruneAndSave` applies below, so a cold run
                // and a warm run answer the identical query identically.
                if (Number.isNaN(at) || at < cutoff) {
                    outsideRetention += 1;
                    continue;
                }

                const attributed = options.withFile ? { ...event, accountId, file } : { ...event, accountId };

                const key = `${event.source}:${event.id}`;
                const existing = byId.get(key);

                if (!existing) {
                    byId.set(key, attributed);
                    continue;
                }

                duplicates += 1;

                // Same preference as the report loader: a real turn beats the
                // sidechain copy of itself.
                if (existing.sidechain && !event.sidechain) {
                    byId.set(key, attributed);
                }
            }
        }
    }

    const collected = [...byId.values()];

    if (!options.readOnly) {
        pruneAndSave(cache, options.storage, now, dirty);
    }

    logger.debug(
        {
            events: collected.length,
            outsideRetention,
            duplicates,
            files: Object.keys(cache.files).length,
            sources: [...wanted],
        },
        "ai-spend series: events collected"
    );

    return collected;
}

interface ReadAppendedOptions {
    driver: MonitorDriver;
    entry: FileEntry;
    file: string;
    size: number;
    tailReader: typeof readTail;
    pricing: PricingTable;
}

function readAppendedBytes(options: ReadAppendedOptions): void {
    const { entry, file } = options;
    const seen = new Set(entry.recentIds);
    // A live agent appends to these files, so a stat can land mid-line. Parse
    // only through the last newline and leave the offset there; the fragment is
    // re-read whole once the writer finishes it.
    entry.offset = readCompleteLines({
        file,
        offset: entry.offset,
        size: options.size,
        tailReader: options.tailReader,
        onLines: (chunk) => collectChunk({ ...options, seen, chunk }),
    });

    if (entry.recentIds.length > RECENT_ID_WINDOW) {
        entry.recentIds = entry.recentIds.slice(-RECENT_ID_WINDOW);
    }
}

function collectChunk(options: ReadAppendedOptions & { seen: Set<string>; chunk: string }): void {
    const { driver, entry, file, pricing, seen } = options;
    const parsed = parseNativeChunk({ driver, source: driver.id, file, chunk: options.chunk, state: entry.state });

    for (const event of parsed.events) {
        if (Number.isNaN(Date.parse(event.timestamp))) {
            logger.debug({ agent: driver.id, id: event.id }, "ai-spend series: event has no usable timestamp");
            continue;
        }

        if (seen.has(event.id)) {
            continue;
        }

        seen.add(event.id);
        entry.recentIds.push(event.id);

        const quote = priceUsage(spendEventUsage(event), { table: pricing });
        entry.events.push(
            compact(event, {
                costUsd: quote.costUSD ?? 0,
                tokens: totalTokensOf(event),
                source: driver.id,
                // The catalog knows the model, whatever basis the cost took.
                priced: quote.price !== null,
            })
        );
    }

    entry.state = parsed.state;
}
